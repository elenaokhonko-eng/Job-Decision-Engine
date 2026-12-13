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
 *    decision AND complete content for its latest version (`decidableJobVersionSql`: description COMPLETE plus source content
 *    evidence). Closing requests nothing. A fetch task on a job without complete content is NOT closed: its failure keeps the
 *    job out of snippet-expiry archiving (src/ingestion/snippetExpiry.ts `fetch_infra_failure`, invariant 1).
 *    `FETCH_NOT_NEEDED_JOB_DECIDED`.
 * 3. CONTENT_WAIT_ON_DECIDED_JOB: a stage task blocked on JOB_CONTENT for the job's CURRENT version, where the job is UNMATCHED
 *    and its decision needs no match. Any other state is unclassified. `CONTENT_WAIT_ON_DECIDED_JOB`.
 *
 * Selection reads the rows of the check itself (`listBlockedTasksOnDecidedJobs`), so plan and check cannot drift; the AI score
 * cut-off wait is left out exactly as the check leaves it out. A row the check counts that fits no group is reported as
 * unclassified and never closed. Closing keeps the row, its blocked_on, last_error and attempt history, sets COMPLETED with the
 * reason as repair_action, and records who closed it, why and when in blocked_reason (ending with the reason it had). The three
 * codes are REOPENABLE like SUPERSEDED_BY_GATE_OUTCOME (`pipelineTasks.ts`): `enqueuePipelineTask` and the seeds reopen the row
 * when the same task key is needed again (a replaced version that becomes latest again, content evidence arriving on the same
 * version), so a closure never suppresses future needed work. A reopened task that blocks again is counted by the check again.
 *
 * Nothing here makes a request or changes a job: only `pipeline_tasks` rows are written, through the orchestration repository.
 */
import type pg from "pg";

import { readObservationSourceUrls } from "../modules/catalog/index.js";
import { closeBlockedPipelineTasks, lockBlockedPipelineTasks } from "../platform/orchestration/index.js";
import { reportRankingIntegrity } from "../pipeline/rankingIntegrity.js";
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
      // Without complete content the task's failure is what keeps snippet expiry from archiving the job: leave it blocked.
      return first.contentComplete ? { group: "FETCH_NOT_NEEDED" } : { unclassified: "JOB_CONTENT_NOT_COMPLETE" };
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
  // Only UNMATCHED is final for the stages named. PREQUALIFIED, ROUTING_DEFERRED and routable verification are what the route
  // and embedding seeds exist for.
  if (first.processingState !== "UNMATCHED") return { unclassified: "CURRENT_VERSION_STATE_NOT_UNMATCHED" };
  return { group: "CONTENT_WAIT_ON_DECIDED_JOB" };
}

/** The host of each observation's source URL. The URL is read here and dropped; only the host leaves. */
async function hostsOfObservations(
  db: ClosureDb,
  workspaceId: string,
  observationIds: readonly string[],
): Promise<Map<string, HostInfo>> {
  const urls = await readObservationSourceUrls(db, workspaceId, observationIds);
  return new Map([...urls].map(([id, url]) => [id, classifyHost(url)]));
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
  /** Planned tasks that were not closed because they were no longer blocked or no longer classified as planned. */
  readonly skippedTaskIds: readonly string[];
  /** The check's count and every zero check's total before and after the closure, in this transaction. */
  readonly checkCountBefore: number;
  readonly checkCountAfter: number;
  readonly totalsBefore: Readonly<Record<string, number>>;
  readonly totalsAfter: Readonly<Record<string, number>>;
}

const totalsOf = (checks: ReadonlyArray<{ name: string; total: number }>): Record<string, number> =>
  Object.fromEntries(checks.map((check) => [check.name, check.total]));

/** The recorded actor of a closure, in blocked_reason. */
export const CLOSURE_ACTOR = "script:close_stale_blocked_tasks";
const SAMPLE_SIZE = 10;
const TARGET_CHECK = "blocked_task_on_decided_job";

type CheckReading = ReadonlyArray<{ name: string; total: number; sample: readonly string[] }>;

/** Every check other than the one being repaired, each on its own: a total that rose, or a new id where the whole list was visible. */
function risenChecks(before: CheckReading, after: CheckReading, rankingBefore: string, rankingAfter: string): string[] {
  const risen: string[] = [];
  for (const check of after) {
    if (check.name === TARGET_CHECK) continue;
    const earlier = before.find((candidate) => candidate.name === check.name);
    const earlierTotal = earlier?.total ?? 0;
    const earlierIds = new Set(earlier?.sample ?? []);
    const newId = earlierTotal <= SAMPLE_SIZE && check.sample.some((id) => !earlierIds.has(id));
    if (check.total > earlierTotal || newId) risen.push(check.name);
  }
  if (rankingBefore !== rankingAfter) risen.push("ranking_integrity");
  return risen.sort();
}

/**
 * Closes the planned tasks. Call it inside ONE transaction that is committed only when it returns. The selected rows are locked
 * (FOR UPDATE) and the whole plan is made again in the same transaction; a task that is no longer blocked, or is no longer in the
 * group it was planned in, is skipped and reported, not closed. Every zero check and the ranking integrity report are read before
 * and after, and ClosureRegressionError is thrown when any check other than the one being repaired rose.
 */
export async function applyBlockedTaskClosure(
  db: ClosureDb,
  workspaceId: string,
  options: { maxTasks?: number } = {},
): Promise<ClosureResult> {
  const before = await runZeroChecks(asQueryable(db), workspaceId, { phase: "post" });
  const rankingBefore = JSON.stringify(await reportRankingIntegrity(asQueryable(db), workspaceId));
  const plan = await planBlockedTaskClosure(db, workspaceId, options);
  const locked = new Set(await lockBlockedPipelineTasks(db, workspaceId, plan.selected.map((task) => task.taskId)));
  // The selection again, now that the rows cannot change: only a task still in the group it was planned in is closed.
  const fresh = await planBlockedTaskClosure(db, workspaceId, { maxTasks: 1_000_000 });
  const groupNow = new Map(fresh.selected.map((task) => [task.taskId, task.group]));
  const toClose = plan.selected.filter((task) => locked.has(task.taskId) && groupNow.get(task.taskId) === task.group);
  const closedTaskIds = await closeBlockedPipelineTasks(
    db,
    workspaceId,
    toClose.map((task) => ({ taskId: task.taskId, repairAction: task.repairAction })),
    CLOSURE_ACTOR,
  );
  const closed = new Set(closedTaskIds);
  const skippedTaskIds = plan.selected.map((task) => task.taskId).filter((id) => !closed.has(id));
  const after = await runZeroChecks(asQueryable(db), workspaceId, { phase: "post" });
  const rankingAfter = JSON.stringify(await reportRankingIntegrity(asQueryable(db), workspaceId));
  const totalsBefore = totalsOf(before);
  const totalsAfter = totalsOf(after);
  const worse = risenChecks(before, after, rankingBefore, rankingAfter);
  if (worse.length > 0) throw new ClosureRegressionError(worse);
  return {
    plan,
    closedTaskIds,
    skippedTaskIds,
    checkCountBefore: totalsBefore.blocked_task_on_decided_job ?? 0,
    checkCountAfter: totalsAfter.blocked_task_on_decided_job ?? 0,
    totalsBefore,
    totalsAfter,
  };
}
