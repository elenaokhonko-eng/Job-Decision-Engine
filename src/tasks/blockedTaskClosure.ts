/**
 * Recorded closure of the blocked tasks the post-drain check `blocked_task_on_decided_job` counts and nothing else closes.
 *
 * The check is right to fail: a task that waits on a job that already has a current decision "waits for its own repair or for
 * an operator" (docs/architecture.md, section 10). The seeds skip a version blocked on JOB_CONTENT and the reopen pass wakes
 * only DECIDE tasks, so three kinds of row stay for ever. The owner decided to close them, each with its own recorded reason:
 *
 * 1. REPLACED_VERSION: a stage task blocked on JOB_CONTENT for a job version the job has since replaced. It can never run.
 *    `SUPERSEDED_BY_REPLACED_VERSION`.
 * 2. FETCH_NOT_NEEDED: a FETCH_JOB_CONTENT task with no named wait, owned through its observation, on a job that has a current
 *    decision: the job was decided from other content. Closing requests nothing. `FETCH_NOT_NEEDED_JOB_DECIDED`.
 * 3. CONTENT_WAIT_ON_DECIDED_JOB: a stage task blocked on JOB_CONTENT for the job's CURRENT version, where the job's current
 *    decision needs no match. Content that arrives later normalises into a new job version with new task keys, so nothing is
 *    lost. `CONTENT_WAIT_ON_DECIDED_JOB`.
 *
 * Selection reads the rows of the check itself (`listBlockedTasksOnDecidedJobs`), so plan and check cannot drift; the AI score
 * cut-off wait is left out exactly as the check leaves it out. A row the check counts that fits no group is reported as
 * unclassified and never closed. Closing keeps the row, its blocked_on, blocked_reason, last_error and attempt history, and sets
 * COMPLETED with the reason as repair_action (the shape of the other recorded no-ops, src/tasks/designedNoOps.ts). No enqueue or
 * seed reopens these reasons: `enqueuePipelineTask` reopens only BLOCKED_DEPENDENCY rows and COMPLETED rows whose repair_action is
 * one of SUPERSEDED_BY_GATE_OUTCOME, SKIPPED_JOB_IS_LEAD and SKIPPED_CLOSING_DATE_PASSED. For group 1 the version is gone; for
 * group 2 the job is decided; for group 3 a new content version has a new task key.
 *
 * Nothing here makes a request or changes a job: only `pipeline_tasks` rows are written, through the orchestration repository.
 */
import type pg from "pg";

import { closeBlockedPipelineTasks } from "../platform/orchestration/index.js";
import { isLinkedInHostname } from "../platform/security/index.js";
import {
  CONTENT_WAIT_ON_DECIDED_JOB,
  FETCH_NOT_NEEDED_JOB_DECIDED,
  SUPERSEDED_BY_REPLACED_VERSION,
} from "./designedNoOps.js";
import {
  blockedTasksOnDecidedJobs,
  listBlockedTasksOnDecidedJobs,
  runZeroChecks,
  type BlockedTaskOnDecidedJobRow,
} from "./integrityZeroChecks.js";

/** A connection or transaction. */
export interface ClosureDb {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>;
}
type Queryable = Pick<pg.PoolClient, "query">;
const asQueryable = (db: ClosureDb): Queryable => db as unknown as Queryable;

export const CLOSURE_GROUPS = ["REPLACED_VERSION", "FETCH_NOT_NEEDED", "CONTENT_WAIT_ON_DECIDED_JOB"] as const;
export type ClosureGroup = (typeof CLOSURE_GROUPS)[number];

export const CLOSURE_REPAIR_ACTION: Readonly<Record<ClosureGroup, string>> = {
  REPLACED_VERSION: SUPERSEDED_BY_REPLACED_VERSION,
  FETCH_NOT_NEEDED: FETCH_NOT_NEEDED_JOB_DECIDED,
  CONTENT_WAIT_ON_DECIDED_JOB,
};

/** The stage tasks groups 1 and 3 cover. Any other type the check counts is reported as unclassified. */
export const CLOSURE_STAGE_TASK_TYPES: readonly string[] = [
  "ROUTE_LANE",
  "EXTRACT_QUOTED_REQUIREMENTS",
  "PUBLISH_EMBEDDING",
  "MATCH_PROFILE_EVIDENCE",
  "DECIDE_RECOMMENDATION",
];

export const DEFAULT_MAX_CLOSURES = 100;

export interface HostInfo {
  /** Lower-case host without a trailing dot, or null when the stored value has no usable host. Never a path or query. */
  readonly host: string | null;
  readonly linkedIn: boolean;
}

/** Host of a stored link and whether it is a LinkedIn host (linkedin.com and its subdomains, lnkd.in, and the other LinkedIn domains). */
export function classifyHost(url: string | null | undefined): HostInfo {
  const text = (url ?? "").trim();
  if (!text) return { host: null, linkedIn: false };
  try {
    const host = new URL(text).hostname.toLowerCase().replace(/\.+$/, "");
    if (!host) return { host: null, linkedIn: false };
    return { host, linkedIn: isLinkedInHostname(host) };
  } catch {
    return { host: null, linkedIn: false };
  }
}

export interface ClosableTask {
  readonly taskId: string;
  readonly taskType: string;
  readonly canonicalJobId: string;
  readonly group: ClosureGroup;
  readonly repairAction: string;
  /** FETCH_JOB_CONTENT tasks only: the host of the observation's source URL. */
  readonly host?: HostInfo;
}

export interface UnclassifiedTask {
  readonly taskId: string;
  readonly taskType: string;
  readonly canonicalJobId: string | null;
  readonly waitsOn: string;
  readonly reason: string;
}

export interface ClosurePlan {
  /** What the check reports now. */
  readonly checkCount: number;
  /** Every task the plan would close, by group, before the cap. */
  readonly closableByGroup: Readonly<Record<ClosureGroup, number>>;
  /** The tasks this run closes: the cap applied, in group, task type and id order. */
  readonly selected: readonly ClosableTask[];
  readonly truncated: number;
  readonly maxTasks: number;
  readonly unclassified: readonly UnclassifiedTask[];
  /** The AI score cut-off waits the check reports but does not count. Never closed. */
  readonly cutoffWaits: number;
}

type Classification = { group: ClosureGroup } | { unclassified: string };

/** Pure: which group (if any) a task falls in, from the rows the check returns for it. */
export function classifyBlockedTask(rows: readonly BlockedTaskOnDecidedJobRow[]): Classification {
  const first = rows[0];
  if (!first) return { unclassified: "NO_ROW" };
  if (new Set(rows.map((row) => row.canonicalJobId)).size !== 1) return { unclassified: "BELONGS_TO_MORE_THAN_ONE_JOB" };
  if (first.taskType === "FETCH_JOB_CONTENT") {
    if (first.blockedOnEmpty && first.observationId && rows.some((row) => row.ownership === "OBSERVATION")) {
      return { group: "FETCH_NOT_NEEDED" };
    }
    return { unclassified: "FETCH_TASK_WITH_A_NAMED_WAIT_OR_NO_OBSERVATION" };
  }
  if (!CLOSURE_STAGE_TASK_TYPES.includes(first.taskType)) return { unclassified: "TASK_TYPE_NOT_COVERED" };
  if (first.waitsOn !== "JOB_CONTENT") return { unclassified: "NOT_WAITING_FOR_JOB_CONTENT" };
  if (!first.taskJobVersionId) return { unclassified: "NO_JOB_VERSION_IN_PAYLOAD" };
  if (first.taskJobVersionId !== first.latestJobVersionId) {
    // A version of this job (ownership VERSION proves the row exists and belongs to the job) that the job replaced.
    return rows.some((row) => row.ownership === "VERSION")
      ? { group: "REPLACED_VERSION" }
      : { unclassified: "VERSION_NOT_A_VERSION_OF_THE_JOB" };
  }
  if (first.decisionNeedsMatch) return { unclassified: "CURRENT_VERSION_AND_DECISION_NEEDS_A_MATCH" };
  return { group: "CONTENT_WAIT_ON_DECIDED_JOB" };
}

/** The host of each observation's source URL. The URL is read here and dropped; only the host leaves. */
async function hostsOfObservations(
  db: ClosureDb,
  workspaceId: string,
  observationIds: readonly string[],
): Promise<Map<string, HostInfo>> {
  const hosts = new Map<string, HostInfo>();
  if (observationIds.length === 0) return hosts;
  const { rows } = await db.query(
    `SELECT id::text AS id, source_url FROM raw_job_observations WHERE workspace_id = $1::uuid AND id = ANY($2::uuid[])`,
    [workspaceId, [...observationIds]],
  );
  for (const row of rows) hosts.set(row.id as string, classifyHost(row.source_url as string | null));
  return hosts;
}

/** Read only. Plans the closure of exactly the tasks the check counts; anything that fits no group is only reported. */
export async function planBlockedTaskClosure(
  db: ClosureDb,
  workspaceId: string,
  options: { maxTasks?: number } = {},
): Promise<ClosurePlan> {
  const maxTasks = options.maxTasks ?? DEFAULT_MAX_CLOSURES;
  if (!Number.isInteger(maxTasks) || maxTasks < 1) throw new Error("maxTasks must be a positive integer.");
  const rows = await listBlockedTasksOnDecidedJobs(asQueryable(db), workspaceId);
  const byTask = new Map<string, BlockedTaskOnDecidedJobRow[]>();
  for (const row of rows) byTask.set(row.taskId, [...(byTask.get(row.taskId) ?? []), row]);

  const closable: Array<ClosableTask & { observationId: string | null }> = [];
  const unclassified: UnclassifiedTask[] = [];
  let cutoffWaits = 0;
  for (const [taskId, taskRows] of byTask) {
    const first = taskRows[0]!;
    if (first.cutoffWait) {
      cutoffWaits += 1;
      continue;
    }
    const verdict = classifyBlockedTask(taskRows);
    if ("group" in verdict) {
      closable.push({
        taskId,
        taskType: first.taskType,
        canonicalJobId: first.canonicalJobId,
        group: verdict.group,
        repairAction: CLOSURE_REPAIR_ACTION[verdict.group],
        observationId: verdict.group === "FETCH_NOT_NEEDED" ? first.observationId : null,
      });
    } else {
      unclassified.push({
        taskId,
        taskType: first.taskType,
        canonicalJobId: new Set(taskRows.map((row) => row.canonicalJobId)).size === 1 ? first.canonicalJobId : null,
        waitsOn: first.waitsOn,
        reason: verdict.unclassified,
      });
    }
  }
  const order = (task: ClosableTask) => `${CLOSURE_GROUPS.indexOf(task.group)}|${task.taskType}|${task.taskId}`;
  closable.sort((a, b) => (order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0));
  unclassified.sort((a, b) => (a.taskId < b.taskId ? -1 : 1));

  const closableByGroup = Object.fromEntries(CLOSURE_GROUPS.map((group) => [group, 0])) as Record<ClosureGroup, number>;
  for (const task of closable) closableByGroup[task.group] += 1;

  const chosen = closable.slice(0, maxTasks);
  const hosts = await hostsOfObservations(
    db,
    workspaceId,
    chosen.flatMap((task) => (task.observationId ? [task.observationId] : [])),
  );
  const selected: ClosableTask[] = chosen.map(({ observationId, ...task }) =>
    observationId ? { ...task, host: hosts.get(observationId) ?? { host: null, linkedIn: false } } : task,
  );
  const check = await blockedTasksOnDecidedJobs(asQueryable(db), workspaceId);
  return {
    checkCount: check.total,
    closableByGroup,
    selected,
    truncated: closable.length - selected.length,
    maxTasks,
    unclassified,
    cutoffWaits,
  };
}

/** A closure that would make another zero check worse is refused, so the caller's transaction rolls back. */
export class ClosureRegressionError extends Error {
  constructor(readonly checks: readonly string[]) {
    super(`Refusing: closing these tasks would raise another zero check (${checks.join(", ")}); nothing was written.`);
    this.name = "ClosureRegressionError";
  }
}

export interface ClosureResult {
  readonly plan: ClosurePlan;
  readonly closedTaskIds: readonly string[];
  /** The check's count and every zero check's total before and after the closure, in this transaction. */
  readonly checkCountBefore: number;
  readonly checkCountAfter: number;
  readonly totalsBefore: Readonly<Record<string, number>>;
  readonly totalsAfter: Readonly<Record<string, number>>;
}

const totalsOf = (checks: ReadonlyArray<{ name: string; total: number }>): Record<string, number> =>
  Object.fromEntries(checks.map((check) => [check.name, check.total]));

/**
 * Closes the planned tasks. Call it inside ONE transaction that is committed only when it returns: it reads every zero check
 * before and after, and throws ClosureRegressionError when any check other than the one being repaired went up. A task that is
 * no longer blocked when the statement runs is left alone. Running it again closes nothing more.
 */
export async function applyBlockedTaskClosure(
  db: ClosureDb,
  workspaceId: string,
  options: { maxTasks?: number } = {},
): Promise<ClosureResult> {
  const before = await runZeroChecks(asQueryable(db), workspaceId, { phase: "post" });
  const plan = await planBlockedTaskClosure(db, workspaceId, options);
  const closedTaskIds = await closeBlockedPipelineTasks(
    db,
    workspaceId,
    plan.selected.map((task) => ({ taskId: task.taskId, repairAction: task.repairAction })),
  );
  const after = await runZeroChecks(asQueryable(db), workspaceId, { phase: "post" });
  const totalsBefore = totalsOf(before);
  const totalsAfter = totalsOf(after);
  const worse = Object.keys(totalsAfter)
    .filter((name) => name !== "blocked_task_on_decided_job" && totalsAfter[name]! > (totalsBefore[name] ?? 0))
    .sort();
  if (worse.length > 0) throw new ClosureRegressionError(worse);
  return {
    plan,
    closedTaskIds,
    checkCountBefore: totalsBefore.blocked_task_on_decided_job ?? 0,
    checkCountAfter: totalsAfter.blocked_task_on_decided_job ?? 0,
    totalsBefore,
    totalsAfter,
  };
}
