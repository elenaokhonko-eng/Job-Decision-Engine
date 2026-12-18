/**
 * Operator re-extraction of NAMED job versions whose active requirement set an older deterministic extractor version made
 * (`scripts/reextract_stale_requirements.ts`, wiring in `src/app/staleRequirementReextraction/`).
 *
 * Why it exists: the automatic EXTRACT seed selects such a version, but its task key
 * (`EXTRACT_DETERMINISTIC_REQUIREMENTS:<version id>:<extractor version>:repair`) can already exist as a COMPLETED no-op task, so
 * the enqueue is deduplicated for good. This queues, per version, ONE forced task keyed by the stale set
 * (`...:reextract-<set id>`, the variant the MATCH guard uses) through the worker's own task builder. It writes only that task
 * row (through the same enqueue the worker uses) and never touches a job, a requirement set or a decision. The worker does the
 * extraction; the post-complete hook queues the re-match.
 *
 * A version is REFUSED (reported, never queued) when it is not the job's latest, has no active set, its set is already made by
 * the current extractor version, its job is HARD_REJECTED / MANUALLY_REMOVED / UNMATCHED with POLICY_NO_MATCH (the worker's
 * designed no-op states), its content is incomplete (the task would block on JOB_CONTENT), or another open EXTRACT task exists.
 * An open task already keyed `reextract-<this set id>` is reported as ALREADY_QUEUED (nothing is queued, not a refusal).
 */
import { classifyDescriptionQuality, sourceContentEvidencePredicate } from "../pipeline/descriptionQuality.js";
import { DETERMINISTIC_EXTRACTOR_VERSION } from "../requirements/deterministicExtractors.js";
import type { WorkspaceContext } from "../workspace/context.js";
import { runZeroChecks } from "./integrityZeroChecks.js";
import { enqueueStaleRequirementReextraction } from "./stageTaskWorker.js";

/** A connection or transaction. */
export interface ReextractDb {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

export const REEXTRACT_ACTOR = "script:reextract_stale_requirements";
export const MAX_JOB_VERSIONS = 10;
export const LOCK_TIMEOUT = "5s";
export const STATEMENT_TIMEOUT = "120s";
const OPEN_STATUSES = ["PENDING", "RUNNING", "RETRY_WAIT", "BLOCKED_DEPENDENCY"];

export const REFUSALS = [
  "VERSION_NOT_FOUND",
  "NOT_LATEST_VERSION",
  "NO_ACTIVE_REQUIREMENT_SET",
  "ACTIVE_SET_ALREADY_CURRENT",
  "JOB_HARD_REJECTED",
  "JOB_MANUALLY_REMOVED",
  "JOB_POLICY_NO_MATCH",
  "CONTENT_INCOMPLETE",
  "OTHER_OPEN_EXTRACT_TASK",
  "ENQUEUE_SKIPPED",
] as const;
export type Refusal = (typeof REFUSALS)[number];

export interface VersionOutcome {
  readonly jobVersionId: string;
  readonly canonicalJobId: string | null;
  readonly processingState: string | null;
  readonly routingDisposition: string | null;
  readonly activeSetId: string | null;
  readonly activeExtractorVersion: string | null;
  readonly status: "QUEUED" | "ALREADY_QUEUED" | "REFUSED";
  readonly refusal: Refusal | null;
  readonly detail: string | null;
  readonly taskId: string | null;
  readonly taskKey: string | null;
  readonly taskStatus: string | null;
}

export interface VersionRow {
  canonical_job_id: string;
  latest_job_version_id: string | null;
  processing_state: string | null;
  routing_disposition: string | null;
  active_set_id: string | null;
  active_extractor_version: string | null;
  description_text: string | null;
  has_source_content_evidence: boolean;
}

export interface ZeroCheckDelta {
  readonly before: Readonly<Record<string, number>>;
  readonly after: Readonly<Record<string, number>>;
  /** Checks whose total went up (or that appeared above zero), sorted. */
  readonly risen: readonly string[];
}

export interface ReextractResult {
  readonly outcomes: readonly VersionOutcome[];
  readonly zeroChecks: ZeroCheckDelta;
  readonly extractorVersion: string;
  readonly durationMs: number;
}

const totalsOf = (checks: ReadonlyArray<{ name: string; total: number }>): Record<string, number> =>
  Object.fromEntries(checks.map((check) => [check.name, check.total]));

/** The enqueue treats an object with `connect` and without `release` as a pool; a guarded transaction is a client. */
const asClient = (db: ReextractDb): never =>
  ({ query: db.query.bind(db), release: () => undefined }) as never;

async function readVersion(db: ReextractDb, workspaceId: string, jobVersionId: string): Promise<VersionRow | null> {
  const { rows } = await db.query(
    `SELECT jv.canonical_job_id::text AS canonical_job_id,
            c.latest_job_version_id::text AS latest_job_version_id,
            COALESCE(c.processing_state, c.processing_status) AS processing_state,
            c.routing_disposition,
            jv.active_requirement_set_id::text AS active_set_id,
            (SELECT identity.deterministic_extractor_version
               FROM requirement_sets active_set
               JOIN requirement_set_identities identity
                 ON identity.workspace_id = active_set.workspace_id AND identity.id = active_set.requirement_identity_id
              WHERE active_set.workspace_id = jv.workspace_id AND active_set.id = jv.active_requirement_set_id) AS active_extractor_version,
            jv.description_text,
            ${sourceContentEvidencePredicate("jv.workspace_id", "jv.id")} AS has_source_content_evidence
       FROM job_versions jv
       JOIN canonical_jobs c ON c.workspace_id = jv.workspace_id AND c.id = jv.canonical_job_id
      WHERE jv.workspace_id = $1 AND jv.id = $2::uuid
      LIMIT 1`,
    [workspaceId, jobVersionId],
  );
  return (rows[0] as VersionRow | undefined) ?? null;
}

async function openExtractTasks(db: ReextractDb, workspaceId: string, jobVersionId: string) {
  const { rows } = await db.query(
    `SELECT id::text AS id, task_key, status, payload->>'stale_requirement_set_id' AS stale_set_id
       FROM pipeline_tasks
      WHERE workspace_id = $1
        AND task_type = 'EXTRACT_DETERMINISTIC_REQUIREMENTS'
        AND payload->>'job_version_id' = $2
        AND status = ANY($3::text[])
      ORDER BY created_at`,
    [workspaceId, jobVersionId, OPEN_STATUSES],
  );
  return rows as Array<{ id: string; task_key: string; status: string; stale_set_id: string | null }>;
}

/** Refusal for a version, or null when it may be queued. Pure given the row read. */
export function refusalFor(row: VersionRow | null, jobVersionId: string): { refusal: Refusal; detail: string } | null {
  if (!row) return { refusal: "VERSION_NOT_FOUND", detail: "no such job version in this workspace" };
  if (row.latest_job_version_id !== jobVersionId) {
    return { refusal: "NOT_LATEST_VERSION", detail: `the job's latest version is ${row.latest_job_version_id?.slice(0, 8) ?? "none"}` };
  }
  if (!row.active_set_id) return { refusal: "NO_ACTIVE_REQUIREMENT_SET", detail: "the version has no active requirement set (the normal seed extracts it)" };
  if (row.active_extractor_version === DETERMINISTIC_EXTRACTOR_VERSION) {
    return { refusal: "ACTIVE_SET_ALREADY_CURRENT", detail: `the active set is already made by ${DETERMINISTIC_EXTRACTOR_VERSION}` };
  }
  if (row.processing_state === "HARD_REJECTED") return { refusal: "JOB_HARD_REJECTED", detail: "extraction is a designed no-op for this state" };
  if (row.processing_state === "MANUALLY_REMOVED") return { refusal: "JOB_MANUALLY_REMOVED", detail: "the owner removed this job" };
  if (row.processing_state === "UNMATCHED" && row.routing_disposition === "POLICY_NO_MATCH") {
    return { refusal: "JOB_POLICY_NO_MATCH", detail: "the lane router owns this job; it never matches" };
  }
  const quality = classifyDescriptionQuality(row.description_text);
  if (quality.status !== "COMPLETE" || !row.has_source_content_evidence) {
    const reason = quality.status !== "COMPLETE" ? quality.reason ?? "DESCRIPTION_NEEDS_SOURCE_VERIFICATION" : "SOURCE_CONTENT_EVIDENCE_MISSING";
    return { refusal: "CONTENT_INCOMPLETE", detail: `the task would block on JOB_CONTENT (${reason})` };
  }
  return null;
}

/**
 * Plans and queues, inside the caller's transaction. A dry run hands in a guarded connection and rolls the transaction back;
 * an apply commits it. Measures the zero checks (phase post) before and after in the same transaction.
 */
export async function queueStaleRequirementReextractions(
  db: ReextractDb,
  ctx: WorkspaceContext,
  jobVersionIds: readonly string[],
): Promise<ReextractResult> {
  if (jobVersionIds.length < 1 || jobVersionIds.length > MAX_JOB_VERSIONS || new Set(jobVersionIds).size !== jobVersionIds.length) {
    throw new Error(`Refusing: give 1 to ${MAX_JOB_VERSIONS} distinct job versions.`);
  }
  const startedAt = Date.now();
  // Inside the caller's transaction only: a worker holding a row fails this run quickly instead of making it wait.
  await db.query(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
  await db.query(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`);
  const before = totalsOf(await runZeroChecks(db as never, ctx.workspaceId, { phase: "post" }));
  const outcomes: VersionOutcome[] = [];
  for (const jobVersionId of jobVersionIds) {
    // Lock the version row so a worker cannot move the job between the read and the enqueue.
    await db.query(`SELECT 1 FROM job_versions WHERE workspace_id = $1 AND id = $2::uuid FOR UPDATE`, [ctx.workspaceId, jobVersionId]);
    const row = await readVersion(db, ctx.workspaceId, jobVersionId);
    const base = {
      jobVersionId,
      canonicalJobId: row?.canonical_job_id ?? null,
      processingState: row?.processing_state ?? null,
      routingDisposition: row?.routing_disposition ?? null,
      activeSetId: row?.active_set_id ?? null,
      activeExtractorVersion: row?.active_extractor_version ?? null,
      taskId: null,
      taskKey: null,
      taskStatus: null,
    };
    const refused = refusalFor(row, jobVersionId);
    if (refused) {
      outcomes.push({ ...base, status: "REFUSED", refusal: refused.refusal, detail: refused.detail });
      continue;
    }
    const open = await openExtractTasks(db, ctx.workspaceId, jobVersionId);
    const same = open.find((task) => task.stale_set_id === row!.active_set_id);
    if (same) {
      outcomes.push({ ...base, status: "ALREADY_QUEUED", refusal: null, detail: "an open task for this stale set exists; nothing queued", taskId: same.id, taskKey: same.task_key, taskStatus: same.status });
      continue;
    }
    if (open.length > 0) {
      outcomes.push({ ...base, status: "REFUSED", refusal: "OTHER_OPEN_EXTRACT_TASK", detail: `${open.length} open EXTRACT task(s): ${open.map((task) => `${task.id.slice(0, 8)}=${task.status}`).join(", ")}` });
      continue;
    }
    const result = await enqueueStaleRequirementReextraction(
      { jobVersionId, canonicalJobId: row!.canonical_job_id, staleRequirementSetId: row!.active_set_id! },
      asClient(db),
      ctx,
      REEXTRACT_ACTOR,
    );
    if (!result.inserted && !result.reactivated) {
      outcomes.push({
        ...base,
        status: "REFUSED",
        refusal: "ENQUEUE_SKIPPED",
        detail: ("skippedReason" in result && result.skippedReason) || "a task under this key already exists and was not reopened",
        taskId: result.taskId || null,
      });
      continue;
    }
    const { rows } = await db.query(`SELECT task_key, status FROM pipeline_tasks WHERE workspace_id = $1 AND id = $2::uuid`, [ctx.workspaceId, result.taskId]);
    outcomes.push({
      ...base,
      status: "QUEUED",
      refusal: null,
      detail: result.reactivated ? "reopened an existing task with this key" : "queued",
      taskId: result.taskId,
      taskKey: rows[0]?.task_key ?? null,
      taskStatus: rows[0]?.status ?? null,
    });
  }
  const after = totalsOf(await runZeroChecks(db as never, ctx.workspaceId, { phase: "post" }));
  const risen = Object.keys(after).filter((name) => (after[name] ?? 0) > (before[name] ?? 0)).sort();
  return { outcomes, zeroChecks: { before, after, risen }, extractorVersion: DETERMINISTIC_EXTRACTOR_VERSION, durationMs: Date.now() - startedAt };
}

/** Thrown by an apply when a zero check rose: the caller's transaction rolls back and nothing is written. */
export class ReextractRegressionError extends Error {
  constructor(readonly risen: readonly string[]) {
    super(`Refusing to commit: zero check(s) would rise (${risen.join(", ")}); nothing was written.`);
    this.name = "ReextractRegressionError";
  }
}

export async function applyStaleRequirementReextractions(
  db: ReextractDb,
  ctx: WorkspaceContext,
  jobVersionIds: readonly string[],
): Promise<ReextractResult> {
  const result = await queueStaleRequirementReextractions(db, ctx, jobVersionIds);
  if (result.zeroChecks.risen.length > 0) throw new ReextractRegressionError(result.zeroChecks.risen);
  return result;
}
