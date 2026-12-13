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
 * 4. JOB_MANUALLY_REMOVED: any blocked task, of any type and any wait, of a job whose state is MANUALLY_REMOVED. DELETE /api/v2/jobs/:id
 *    closes a job's open tasks itself with this reason (src/app/jobRemoval/); this group closes the ones counted for jobs removed
 *    before that. `JOB_MANUALLY_REMOVED`. Unlike the three codes above it is NOT reopenable (a removal is the owner's decision).
 *
 * Selection reads the rows of the check itself (`listBlockedTasksOnDecidedJobs`), so plan and check cannot drift; the AI score
 * cut-off wait is left out exactly as the check leaves it out. A row the check counts that fits no group is reported as
 * unclassified and never closed. Closing keeps the row, its blocked_on, last_error and attempt history, sets COMPLETED with the
 * reason as repair_action, and records who closed it, why and when in blocked_reason (ending with the reason it had). The first three
 * codes are REOPENABLE like SUPERSEDED_BY_GATE_OUTCOME (`pipelineTasks.ts`): `enqueuePipelineTask` and the seeds reopen the row
 * when the same task key is needed again (a replaced version that becomes latest again, content evidence arriving on the same
 * version), so a closure never suppresses future needed work. A reopened task that blocks again is counted by the check again.
 *
 * Nothing here makes a request or changes a job: only `pipeline_tasks` rows are written, through the orchestration repository.
 */
import type pg from "pg";

import { closeBlockedPipelineTasks, lockBlockedPipelineTasks } from "../platform/orchestration/index.js";
import { seedRecoverablePipelineTasks, type PipelineStageTaskType } from "./stageTaskWorker.js";
import { reportRankingIntegrity } from "../pipeline/rankingIntegrity.js";
import { isLinkedInHostname } from "../platform/security/index.js";
import {
  CONTENT_WAIT_ON_DECIDED_JOB,
  FETCH_NOT_NEEDED_JOB_DECIDED,
  JOB_MANUALLY_REMOVED,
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

export const CLOSURE_GROUPS = ["REPLACED_VERSION", "FETCH_NOT_NEEDED", "CONTENT_WAIT_ON_DECIDED_JOB", "JOB_MANUALLY_REMOVED"] as const;
export type ClosureGroup = (typeof CLOSURE_GROUPS)[number];

export const CLOSURE_REPAIR_ACTION: Readonly<Record<ClosureGroup, string>> = {
  REPLACED_VERSION: SUPERSEDED_BY_REPLACED_VERSION,
  FETCH_NOT_NEEDED: FETCH_NOT_NEEDED_JOB_DECIDED,
  CONTENT_WAIT_ON_DECIDED_JOB,
  JOB_MANUALLY_REMOVED,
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
  /** What the task waits on (blocked_on), for the report. */
  readonly waitsOn: string;
  /** The job version in the task's payload (stage tasks); null for a fetch task. */
  readonly jobVersionId: string | null;
  /** FETCH_JOB_CONTENT tasks only: the host of the observation's source URL. */
  readonly host?: HostInfo;
}

export interface UnclassifiedTask {
  readonly taskId: string;
  readonly taskType: string;
  readonly canonicalJobId: string | null;
  readonly waitsOn: string;
  readonly reason: string;
  /** Why, in a few words: the checks a closure would raise, or the seeds that would select the task's version again. */
  readonly detail?: string;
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
  // The owner removed the job: whatever the task is and whatever it waits on, it will never be needed. Checked before the stage rules.
  if (first.processingState === "MANUALLY_REMOVED") return { group: "JOB_MANUALLY_REMOVED" };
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

/**
 * Reads the stored source URL of each observation (null when it has none). The reader belongs to the owner of
 * `raw_job_observations` (`src/platform/persistence/sourcing/`), which only `src/app/` may reach, so the caller passes it in.
 */
export type ReadObservationSourceUrls = (
  db: ClosureDb,
  workspaceId: string,
  observationIds: readonly string[],
) => Promise<Map<string, string | null>>;

/** What every entry point needs: the cap, and the reader of the source URLs (of which only the host is kept and printed). */
export interface ClosureOptions {
  readonly maxTasks?: number;
  readonly readSourceUrls: ReadObservationSourceUrls;
  /** Tests only: a lower row limit for the select-only seed reads, to reach the "limit hit" path. */
  readonly seedReadLimit?: number;
}

/** The host of each observation's source URL. The URL is read here and dropped; only the host leaves. */
async function hostsOfObservations(
  db: ClosureDb,
  workspaceId: string,
  observationIds: readonly string[],
  readSourceUrls: ReadObservationSourceUrls,
): Promise<Map<string, HostInfo>> {
  const urls = await readSourceUrls(db, workspaceId, observationIds);
  return new Map([...urls].map(([id, url]) => [id, classifyHost(url)]));
}

/** Read only. Plans the closure of exactly the tasks the check counts; anything that fits no group is only reported. */
export async function planBlockedTaskClosure(
  db: ClosureDb,
  workspaceId: string,
  options: ClosureOptions,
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
        waitsOn: first.waitsOn,
        jobVersionId: first.taskJobVersionId,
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
    options.readSourceUrls,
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

/** A closure that would make another zero check worse, or that a seed would undo, is refused, so the caller's transaction rolls back. */
export class ClosureRegressionError extends Error {
  constructor(readonly checks: readonly string[]) {
    super(`Refusing: closing these tasks would raise another zero check or be undone by a seed (${checks.join(", ")}); nothing was written.`);
    this.name = "ClosureRegressionError";
  }
}

/** Why a task the plan found closable is left out of the run. */
export const CLOSURE_WOULD_RAISE_CHECK = "CLOSURE_WOULD_RAISE_CHECK";
export const SEED_WOULD_REOPEN = "SEED_WOULD_REOPEN";

export interface ExcludedTask {
  readonly task: ClosableTask;
  readonly reason: typeof CLOSURE_WOULD_RAISE_CHECK | typeof SEED_WOULD_REOPEN;
  /** The checks closing this task alone would raise (CLOSURE_WOULD_RAISE_CHECK). */
  readonly checks: readonly string[];
  /** The task types of the seeds that would select this task's version again (SEED_WOULD_REOPEN). */
  readonly seeds: readonly string[];
}

export interface GroupEffect {
  /** Tasks of this group in this run. */
  readonly wouldClose: number;
  /** The checks that rise when ONLY this group's tasks are closed, on top of the state before the run. */
  readonly risen: readonly string[];
}

export interface ClosureResult {
  /** The classification; `selected` is what this run closes (after the exclusions and the cap), `unclassified` includes the exclusions. */
  readonly plan: ClosurePlan;
  readonly closedTaskIds: readonly string[];
  /** Planned tasks that were not closed because they were no longer blocked or no longer classified as planned. */
  readonly skippedTaskIds: readonly string[];
  /** Closable tasks left out because closing them raises a check, or because a seed would select their version again. */
  readonly excluded: readonly ExcludedTask[];
  readonly groupEffects: Readonly<Record<ClosureGroup, GroupEffect>>;
  /** After the final closure: the checks that rose (empty for a run that may be committed), the ranking report included. */
  readonly risenChecks: readonly string[];
  /** After the final closure: the closed tasks whose versions a seed would still select (empty for a run that may be committed). */
  readonly reselectedTaskIds: readonly string[];
  /** Seed types whose select-only read hit its row limit (SELECT_ONLY_READ_LIMIT): a candidate beyond it could have been missed. */
  readonly seedLimitHits: readonly string[];
  /** Wall time of the run in milliseconds. */
  readonly durationMs: number;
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
const ALL_TASKS = 1_000_000;
/** Set LOCAL in the run's own transaction (dry run and apply alike). */
export const LOCK_TIMEOUT = "5s";
export const STATEMENT_TIMEOUT = "120s";

type CheckReading = ReadonlyArray<{ name: string; total: number; sample: readonly string[] }>;
interface Reading {
  readonly checks: CheckReading;
  readonly ranking: string;
}

async function measure(db: ClosureDb, workspaceId: string): Promise<Reading> {
  const checks = await runZeroChecks(asQueryable(db), workspaceId, { phase: "post" });
  const ranking = JSON.stringify(await reportRankingIntegrity(asQueryable(db), workspaceId));
  return { checks, ranking };
}

/** Every check other than the one being repaired, each on its own: a total that rose, or a new id where the whole list was visible. */
function risenChecks(before: Reading, after: Reading): string[] {
  const risen: string[] = [];
  for (const check of after.checks) {
    if (check.name === TARGET_CHECK) continue;
    const earlier = before.checks.find((candidate) => candidate.name === check.name);
    const earlierTotal = earlier?.total ?? 0;
    const earlierIds = new Set(earlier?.sample ?? []);
    const newId = earlierTotal <= SAMPLE_SIZE && check.sample.some((id) => !earlierIds.has(id));
    if (check.total > earlierTotal || newId) risen.push(check.name);
  }
  if (before.ranking !== after.ranking) risen.push("ranking_integrity");
  return risen.sort();
}

/** A statement that would end, start or reconfigure the transaction a dry run is simulating in. */
export class DryRunWriteEscapeError extends Error {
  constructor(statement: string) {
    super(`Refusing: the dry run tried to issue "${statement.trim().split(/\s+/).slice(0, 3).join(" ")}", which could commit or leave its transaction; the run was aborted and rolled back.`);
    this.name = "DryRunWriteEscapeError";
  }
}

/** The only statements a dry run may issue: reads, writes (rolled back), savepoints and SET LOCAL. Everything else is refused. */
const ALLOWED_FIRST_WORDS = /^\(*\s*(SELECT|WITH|INSERT|UPDATE|DELETE|VALUES|TABLE|LOCK|SAVEPOINT|RELEASE)\b|^ROLLBACK\s+TO\b|^SET\s+LOCAL\b/i;
/** Postgres treats every byte of 0x80 and above as an identifier character; so does this, and visibleText refuses such a character outright. */
const IDENTIFIER_CHARACTER = /[A-Za-z0-9_\u0080-\uffff]/;

/**
 * The statement's own text with comments, plain string literals and `$$` bodies replaced by blanks, or null when the text holds
 * anything this small scanner could read differently from Postgres. It does not emulate the lexer, it FAILS CLOSED: an E'..'
 * string (backslash escapes), a double-quoted identifier outside a comment or string (it may hold a quote or a semicolon), a
 * tagged dollar quote, a `$` glued to an identifier character (`a$$` is part of the name), an unterminated comment or string.
 * Everything it hides is hidden by Postgres too: a line comment ends at the first CR or LF, a block comment at the first star-slash (a
 * nested comment makes Postgres hide MORE, never less), a string at the first lone quote (standard_conforming_strings is on and
 * the guard refuses SET), a `$$` body at the next `$$`. Parameters (`$1`) pass.
 */
function visibleText(text: string): string | null {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    const pair = text.slice(i, i + 2);
    if (pair === "--") {
      const end = text.slice(i).search(/[\r\n]/);
      if (end < 0) return out + " ";
      out += " ";
      i += end + 1;
    } else if (pair === "/*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) return null;
      out += " ";
      i = end + 2;
    } else if (c === "'") {
      // E'..' (and e'..'): the previous character is E and the one before it does not continue an identifier.
      if (/[eE]/.test(text[i - 1] ?? "") && !IDENTIFIER_CHARACTER.test(text[i - 2] ?? "") && text[i - 2] !== "$") return null;
      let end = i;
      for (;;) {
        end = text.indexOf("'", end + 1);
        if (end < 0) return null;
        if (text[end + 1] !== "'") break;
        end += 1;
      }
      out += "''";
      i = end + 1;
    } else if (c === '"') {
      return null;
    } else if (c === "$") {
      if (IDENTIFIER_CHARACTER.test(text[i - 1] ?? "")) return null;
      if (text[i + 1] === "$") {
        const end = text.indexOf("$$", i + 2);
        if (end < 0) return null;
        out += " ";
        i = end + 2;
      } else if (/[A-Za-z_]/.test(text[i + 1] ?? "")) {
        return null; // a tagged dollar quote
      } else {
        out += c;
        i += 1;
      }
    } else {
      if (c.charCodeAt(0) >= 0x80) return null; // a visible non-ASCII character: it may continue an identifier (`a$$` rule)
      out += c;
      i += 1;
    }
  }
  return out;
}

/** True when `text` is one statement of the allowed kinds (see `visibleText` for what is read, and refused, before that). */
export function isAllowedInDryRun(text: string): boolean {
  const visible = visibleText(text);
  if (visible === null) return false;
  const bare = visible.trim().replace(/;+\s*$/, "").trim();
  if (bare.includes(";")) return false; // a second statement, whatever it is
  return ALLOWED_FIRST_WORDS.test(bare);
}

/**
 * Wraps the connection a DRY RUN hands to everything inside its simulated transaction. An ALLOW-LIST: after comments and string
 * literals are stripped, a statement must be a single statement (no `;` before its end) starting with SELECT, WITH, INSERT,
 * UPDATE, DELETE, VALUES, TABLE, LOCK, SAVEPOINT, RELEASE, ROLLBACK TO or SET LOCAL. Anything else (BEGIN, START, COMMIT, END,
 * ABORT, a plain ROLLBACK, PREPARE, SET without LOCAL, RESET, DISCARD, DO, CALL, COPY, CREATE, ALTER, DROP, GRANT, VACUUM,
 * LISTEN, NOTIFY, a hidden second statement) or a second connection (`connect`) throws DryRunWriteEscapeError, so that nothing
 * run inside (a seed, a lane-registry upsert with its own BEGIN / COMMIT) can commit the simulation. The caller's own final
 * ROLLBACK is issued on the raw connection, not through this wrapper. `log` receives every statement text.
 */
export function guardDryRun(db: ClosureDb, log?: (statement: string) => void): ClosureDb {
  return {
    query: async (sql: string | { text: string }, params?: unknown[]) => {
      const text = typeof sql === "string" ? sql : String((sql as { text: string }).text);
      log?.(text);
      if (!isAllowedInDryRun(text)) throw new DryRunWriteEscapeError(text);
      return (db.query as (...a: unknown[]) => Promise<{ rows: any[] }>)(sql, params);
    },
    // A second connection would not be inside the simulated transaction.
    connect: () => {
      throw new DryRunWriteEscapeError("connect");
    },
  } as unknown as ClosureDb;
}

let savepointCounter = 0;
/** Runs `work` and then undoes everything it wrote (a savepoint that is always rolled back to). */
async function undone<T>(db: ClosureDb, work: () => Promise<T>): Promise<T> {
  const name = `blocked_closure_trial_${++savepointCounter}`;
  await db.query(`SAVEPOINT ${name}`);
  try {
    return await work();
  } finally {
    await db.query(`ROLLBACK TO SAVEPOINT ${name}`);
    await db.query(`RELEASE SAVEPOINT ${name}`);
  }
}

const closeTasks = (db: ClosureDb, workspaceId: string, tasks: readonly ClosableTask[]): Promise<string[]> =>
  closeBlockedPipelineTasks(
    db,
    workspaceId,
    tasks.map((task) => ({ taskId: task.taskId, repairAction: task.repairAction })),
    CLOSURE_ACTOR,
  );

/** The seeds take a pool or a pool client; a bare connection is lent to them as a client that is never released (`release` marks it as one). */
const seedClient = (db: ClosureDb): pg.PoolClient =>
  ({ query: (...args: unknown[]) => (db.query as (...a: unknown[]) => Promise<unknown>)(...args), release: () => undefined }) as unknown as pg.PoolClient;

/**
 * The closed tasks whose job version one of the stage seeds would select again, read with the seeds' own queries and
 * `includeRoutingDeferred` as the workflow worker runs them (scripts/process_pipeline_tasks.ts), WITHOUT enqueuing anything
 * (`seedRecoverablePipelineTasks` with `selectOnly`; the seed run is undone, so even the lane-registry read it shares with a real
 * run writes nothing). Call it with the tasks already closed in this transaction: while a task is blocked the seeds skip its
 * version (`notBlockedOnJobContentSql`), and closing it removes that exemption. Returns task id -> seed task types.
 */
async function reselectedBySeeds(
  db: ClosureDb,
  workspaceId: string,
  closed: readonly ClosableTask[],
  limitHits: Set<string>,
  readLimit?: number,
): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>();
  const stageTasks = closed.filter((task) => task.jobVersionId);
  if (stageTasks.length === 0) return result;
  const summary = await undone(db, () =>
    seedRecoverablePipelineTasks(seedClient(db), {
      selectOnly: true,
      ...(readLimit ? { selectOnlyReadLimit: readLimit } : {}),
      includeRoutingDeferred: true,
      taskTypes: [...CLOSURE_STAGE_TASK_TYPES] as PipelineStageTaskType[],
    }),
  );
  for (const type of summary.selectLimitHits ?? []) limitHits.add(type);
  const selected = new Set<string>();
  for (const candidate of summary.selectedCandidates ?? []) {
    const version = typeof candidate.payload.job_version_id === "string" ? candidate.payload.job_version_id : candidate.id;
    selected.add(`${candidate.taskType}|${version}`);
  }
  for (const task of stageTasks) {
    if (selected.has(`${task.taskType}|${task.jobVersionId}`)) result.set(task.taskId, [task.taskType]);
  }
  return result;
}

/**
 * Plans, simulates and closes, in the caller's transaction. NOTHING is committed here: the caller commits (apply, only when
 * `risenChecks` and `reselectedTaskIds` are empty, see `applyBlockedTaskClosure`) or always rolls back (the dry run, which is
 * this same run read out, so what it reports is what an apply would do).
 *
 * 0. `SET LOCAL lock_timeout` and `statement_timeout` bound the run (a lock held by a worker fails the run, it does not queue
 *    behind it). Run with the workers stopped.
 * 1. (after 2 and 3) The first `maxTasks` of the tasks that are NOT left out are the batch: only they are locked (FOR UPDATE) and
 *    the plan is made again; a task no longer blocked, or no longer in the group it was planned in, is skipped and reported.
 * 2. Trial (undone): all of them are closed, every zero check and the ranking integrity are measured, and the seeds are read
 *    (select only). A task whose version a seed would select again is excluded (SEED_WOULD_REOPEN): the closure would not last.
 * 3. If a check rose in the trial, each task is closed ALONE (undone) and measured; one that raises a check by itself is excluded
 *    (CLOSURE_WOULD_RAISE_CHECK). This is a measurement, not a copy of a rule, so it follows the checks as they change.
 * 4. The batch is locked, each of its groups is closed alone (undone) to say which checks it would raise, and the batch is closed
 *    for real. Tasks left out do not use up the cap. Checks and seeds are read once more: a residual rise is reported (and refused by apply).
 */
export async function runBlockedTaskClosure(
  db: ClosureDb,
  workspaceId: string,
  options: ClosureOptions,
): Promise<ClosureResult> {
  const maxTasks = options.maxTasks ?? DEFAULT_MAX_CLOSURES;
  if (!Number.isInteger(maxTasks) || maxTasks < 1) throw new Error("maxTasks must be a positive integer.");
  const startedAt = Date.now();
  // Inside the caller's transaction only: a worker holding a row fails this run quickly instead of making it wait.
  await db.query(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
  await db.query(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`);
  const before = await measure(db, workspaceId);
  const everything = await planBlockedTaskClosure(db, workspaceId, { maxTasks: ALL_TASKS, readSourceUrls: options.readSourceUrls });
  const limitHits = new Set<string>();
  // Trials run over everything closable (each one undone at once, so no row stays locked by them), so that the tasks that are
  // left out do not use up the cap: the batch is taken from what is left.
  const trialTasks = everything.selected;

  const excluded = new Map<string, ExcludedTask>();
  // Trial 1: everything at once.
  const trial = await undone(db, async () => {
    await closeTasks(db, workspaceId, trialTasks);
    const after = await measure(db, workspaceId);
    return { risen: risenChecks(before, after), reselected: await reselectedBySeeds(db, workspaceId, trialTasks, limitHits, options.seedReadLimit) };
  });
  // Trial 2 (only when something rose): each task alone, to name the ones that raise a check by themselves.
  if (trial.risen.length > 0) {
    for (const task of trialTasks) {
      const alone = await undone(db, async () => {
        await closeTasks(db, workspaceId, [task]);
        return risenChecks(before, await measure(db, workspaceId));
      });
      if (alone.length > 0) excluded.set(task.taskId, { task, reason: CLOSURE_WOULD_RAISE_CHECK, checks: alone, seeds: [] });
    }
  }
  for (const task of trialTasks) {
    const seeds = trial.reselected.get(task.taskId);
    if (seeds && !excluded.has(task.taskId)) excluded.set(task.taskId, { task, reason: SEED_WOULD_REOPEN, checks: [], seeds });
  }

  const keep = trialTasks.filter((task) => !excluded.has(task.taskId));
  const batch = keep.slice(0, maxTasks);
  // Only the batch is locked (FOR UPDATE), and the selection is made again now that its rows cannot change: a task still in the
  // group it was planned in is closed, any other is skipped and reported.
  const locked = new Set(await lockBlockedPipelineTasks(db, workspaceId, batch.map((task) => task.taskId)));
  const fresh = await planBlockedTaskClosure(db, workspaceId, { maxTasks: ALL_TASKS, readSourceUrls: options.readSourceUrls });
  const groupNow = new Map(fresh.selected.map((task) => [task.taskId, task.group]));
  const final = batch.filter((task) => locked.has(task.taskId) && groupNow.get(task.taskId) === task.group);
  const finalIds = new Set(final.map((task) => task.taskId));
  const skippedTaskIds = batch.map((task) => task.taskId).filter((id) => !finalIds.has(id));
  const groupEffects = {} as Record<ClosureGroup, GroupEffect>;
  for (const group of CLOSURE_GROUPS) {
    const ofGroup = final.filter((task) => task.group === group);
    const risen = ofGroup.length === 0
      ? []
      : await undone(db, async () => {
        await closeTasks(db, workspaceId, ofGroup);
        return risenChecks(before, await measure(db, workspaceId));
      });
    groupEffects[group] = { wouldClose: ofGroup.length, risen };
  }

  const closedTaskIds = await closeTasks(db, workspaceId, final);
  const closed = new Set(closedTaskIds);
  const after = await measure(db, workspaceId);
  const residualReselected = await reselectedBySeeds(db, workspaceId, final.filter((task) => closed.has(task.taskId)), limitHits, options.seedReadLimit);
  const totalsBefore = totalsOf(before.checks);
  const totalsAfter = totalsOf(after.checks);

  const closableByGroup = Object.fromEntries(CLOSURE_GROUPS.map((group) => [group, 0])) as Record<ClosureGroup, number>;
  // Everything still closable: the batch minus what was left out, and what the cap kept out of the batch.
  for (const task of everything.selected) if (!excluded.has(task.taskId)) closableByGroup[task.group] += 1;
  const excludedAsUnclassified: UnclassifiedTask[] = [...excluded.values()].map(({ task, reason, checks, seeds }) => ({
    taskId: task.taskId,
    taskType: task.taskType,
    canonicalJobId: task.canonicalJobId,
    waitsOn: task.waitsOn,
    reason,
    detail: reason === CLOSURE_WOULD_RAISE_CHECK ? `would raise ${checks.join(", ")}` : `seeds ${seeds.join(", ")} would select its version again`,
  }));
  const plan: ClosurePlan = {
    ...everything,
    closableByGroup,
    selected: final,
    truncated: keep.length - batch.length,
    maxTasks,
    unclassified: [...everything.unclassified, ...excludedAsUnclassified].sort((a, b) => (a.taskId < b.taskId ? -1 : 1)),
  };
  return {
    plan,
    closedTaskIds,
    skippedTaskIds,
    excluded: [...excluded.values()],
    groupEffects,
    risenChecks: risenChecks(before, after),
    reselectedTaskIds: [...residualReselected.keys()],
    seedLimitHits: [...limitHits].sort(),
    durationMs: Date.now() - startedAt,
    checkCountBefore: totalsBefore[TARGET_CHECK] ?? 0,
    checkCountAfter: totalsAfter[TARGET_CHECK] ?? 0,
    totalsBefore,
    totalsAfter,
  };
}

/**
 * Closes for real: `runBlockedTaskClosure`, then a refusal when anything is left over after the closure (a check that rose, or
 * a closed task whose version a seed would still select). Call it inside ONE transaction that is committed only when it
 * returns; a refusal throws, so the caller's transaction rolls back and nothing is written. A task that would raise a check
 * ALONE, or that a seed would reopen, has already been left out, so a refusal means an interaction between tasks or a change
 * since the simulation.
 */
export async function applyBlockedTaskClosure(
  db: ClosureDb,
  workspaceId: string,
  options: ClosureOptions,
): Promise<ClosureResult> {
  const result = await runBlockedTaskClosure(db, workspaceId, options);
  const refusals = [
    ...result.risenChecks,
    ...(result.reselectedTaskIds.length > 0 ? ["seed_would_reopen_closed_task"] : []),
    // A seed read that hit its row limit may have missed a candidate: a closure that cannot be shown to last is not committed.
    ...(result.seedLimitHits.length > 0 ? [`seed_read_limit_reached:${result.seedLimitHits.join("+")}`] : []),
  ];
  if (refusals.length > 0) throw new ClosureRegressionError(refusals);
  return result;
}

/**
 * The dry run: the same run as `applyBlockedTaskClosure` (lock, plan again, close, measure, read the seeds), meant for a
 * transaction that is ALWAYS rolled back by its caller (`withTransactionSession(..., commit = false)`). It never refuses on a
 * residual rise: it returns it, so the report can say what would happen.
 */
export const simulateBlockedTaskClosure = runBlockedTaskClosure;
