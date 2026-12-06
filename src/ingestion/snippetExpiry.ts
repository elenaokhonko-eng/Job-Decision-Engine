import type pg from "pg";
import { z } from "zod";
import {
  archiveJobsAsPostingNotConfirmable,
  isProtected,
  linkedInJobSql,
  protectionColumnsSql,
  readSchemaCapabilities,
  type ArchiveProtectionFlags,
} from "../services/jobArchive.js";
import { LINKEDIN_LINK_SQL_PATTERN } from "../platform/security/index.js";

const uuidSchema = z.string().uuid();

/** A snippet-only job whose fetch has not succeeded expires this many days after it was last seen ... */
export const SNIPPET_EXPIRY_LAST_SEEN_DAYS = 7;
/** ... or this many days after it was first seen, unless a fetch is still within its retry budget. */
export const SNIPPET_EXPIRY_FIRST_SEEN_DAYS = 21;

export type SnippetExpiryTrigger = "LAST_SEEN" | "FIRST_SEEN";

export interface ExpiredSnippetCandidate {
  canonicalJobId: string;
  trigger: SnippetExpiryTrigger;
  firstSeenAt: Date;
  lastSeenAt: Date;
  /** A protection (active application, document run, lease, manual review, hold) keeps the job out of the archive. */
  protected: boolean;
  /** A FETCH_JOB_CONTENT task is still pending, running or retrying within its attempt budget: the fetch may yet succeed. */
  fetchInFlight: boolean;
  /**
   * Some fetch task of the job (dead-lettered, retry-waiting or parked) ended with anything that is not a recorded
   * content or source outcome (CONTENT_OUTCOME_FETCH_ERROR_PATTERN), including an empty error. That is not evidence
   * about the posting, so the job is not archived for it (invariant 1); it waits until the fetch is retried and ends
   * with a content outcome. A mix of a 404 and a later timeout therefore defers.
   */
  fetchInfraFailure: boolean;
  /** A LinkedIn job (linkedInJobSql). Never archived: it is unread because LinkedIn is never requested. */
  linkedIn: boolean;
}

/**
 * Error text that records a content or source OUTCOME of a posting fetch: what the stage worker stores when the page or
 * the source answered and the answer is about the posting (stageTaskWorker.ts: POSTING_CONTENT_UNAVAILABLE,
 * POSTING_IDENTITY_CONFLICT, POSTING_CONTENT_BLOCKED with a content reason) or when the owner retired the source
 * (SOURCE_RETIRED_BY_USER, parked for a saved export). Only these let a job expire.
 *
 * Fail-closed (invariant 1): every other text, including NULL, empty, a lease reclaim, a request time limit, any
 * network, TLS or DNS error, a provider 5xx or rate limit, and a bot block on our side (POSTING_CONTENT_BLOCKED:
 * BOT_BLOCKED), counts as infrastructure and defers the archive. The worker keeps no structured error class, so an
 * allowlist of outcomes is safer than a denylist of error wordings. Prefix match only (anchored with ^), so a
 * wording that merely contains an outcome name defers. Written without backslash escapes.
 *
 * Consequence, deliberately fail-safe (invariant 1): a fetch task parked with a reason this list does not know, or
 * dead-lettered on an infrastructure failure, keeps its job from expiring until someone retries the task and it
 * ends with a content or source outcome. `deferredInfraFailure` makes those jobs visible in every report.
 */
export const CONTENT_OUTCOME_FETCH_ERROR_PATTERN =
  "^(POSTING_CONTENT_UNAVAILABLE:|POSTING_IDENTITY_CONFLICT:|SOURCE_RETIRED_BY_USER:|POSTING_CONTENT_BLOCKED: (AUTH_REQUIRED|UNSUPPORTED_SOURCE|UNSAFE_REDIRECT|MISSING_POSTING_URL))";

/**
 * Live snippet-only jobs whose content never arrived and whose time is up: every observation is a bare Gmail
 * alert (nothing from an employer page or a saved-jobs export), the job has no complete content
 * (v_job_content_state), and either nothing was seen for `lastSeenDays` or the first sighting is `firstSeenDays`
 * old. Manually removed jobs are never candidates. Read only; protected jobs are returned flagged so the caller
 * can count and skip them. A job whose FETCH_JOB_CONTENT task is still pending, running or retrying within its attempt budget is
 * flagged `fetchInFlight` and is not archived (an outage must not archive a job the fetch could still complete);
 * the budget is finite, so the job expires once the task is exhausted, dead-lettered, parked or completed.
 */
export async function findExpiredSnippetOnlyJobs(
  client: pg.PoolClient,
  input: { workspaceId: string; now?: Date; lastSeenDays?: number; firstSeenDays?: number },
): Promise<ExpiredSnippetCandidate[]> {
  uuidSchema.parse(input.workspaceId);
  const lastSeenDays = input.lastSeenDays ?? SNIPPET_EXPIRY_LAST_SEEN_DAYS;
  const firstSeenDays = input.firstSeenDays ?? SNIPPET_EXPIRY_FIRST_SEEN_DAYS;
  for (const days of [lastSeenDays, firstSeenDays]) {
    if (!Number.isInteger(days) || days < 1) throw new RangeError("Snippet expiry days must be whole numbers, 1 or more.");
  }
  if (firstSeenDays < lastSeenDays) throw new RangeError("The first-seen limit cannot be shorter than the last-seen limit.");
  const capabilities = await readSchemaCapabilities(client);
  const result = await client.query<
    ArchiveProtectionFlags & { canonical_job_id: string; first_seen_at: Date; last_seen_at: Date; last_seen_expired: boolean; fetch_in_flight: boolean; fetch_infra_failure: boolean; linked_in: boolean }
  >(
    `SELECT canonical.id::text AS canonical_job_id,
            seen.first_seen_at,
            seen.last_seen_at,
            (seen.last_seen_at <= $1::timestamptz - make_interval(days => $3::int)) AS last_seen_expired,
            EXISTS (
              SELECT 1 FROM pipeline_tasks fetch_task
                JOIN raw_job_observations fetch_observation
                  ON fetch_observation.workspace_id = fetch_task.workspace_id
                 AND fetch_observation.id::text = fetch_task.payload->>'observation_id'
                JOIN job_versions fetch_version
                  ON fetch_version.workspace_id = fetch_observation.workspace_id
                 AND fetch_version.id = fetch_observation.job_version_id
               WHERE fetch_task.workspace_id = canonical.workspace_id
                 AND fetch_task.task_type = 'FETCH_JOB_CONTENT'
                 AND fetch_task.status IN ('PENDING', 'RUNNING', 'RETRY_WAIT')
                 -- Attempts used: pickups that only waited for a dependency use none (platform/orchestration attemptBudget).
                 AND GREATEST(fetch_task.attempt_count - (
                       SELECT COUNT(*) FROM pipeline_task_attempts waited
                        WHERE waited.task_id = fetch_task.id AND waited.status = 'BLOCKED'
                          AND waited.attempt_number <= fetch_task.attempt_count
                     ), 0) < fetch_task.max_attempts
                 AND fetch_version.canonical_job_id = canonical.id
            ) AS fetch_in_flight,
            EXISTS (
              SELECT 1
                FROM pipeline_tasks fetch_task
                JOIN raw_job_observations fetch_observation
                  ON fetch_observation.workspace_id = fetch_task.workspace_id
                 AND fetch_observation.id::text = fetch_task.payload->>'observation_id'
                JOIN job_versions fetch_version
                  ON fetch_version.workspace_id = fetch_observation.workspace_id
                 AND fetch_version.id = fetch_observation.job_version_id
               WHERE fetch_task.workspace_id = canonical.workspace_id
                 AND fetch_task.task_type = 'FETCH_JOB_CONTENT'
                 AND fetch_task.status IN ('DEAD_LETTER', 'RETRY_WAIT', 'BLOCKED_DEPENDENCY')
                 AND fetch_version.canonical_job_id = canonical.id
                 AND NOT (COALESCE(NULLIF(fetch_task.blocked_reason, ''), fetch_task.last_error, '') ~ $5)
            ) AS fetch_infra_failure,
            ${linkedInJobSql("$6")} AS linked_in,
            ${protectionColumnsSql(capabilities)}
       FROM canonical_jobs canonical
       JOIN v_job_content_state content_state
         ON content_state.workspace_id = canonical.workspace_id AND content_state.canonical_job_id = canonical.id
       CROSS JOIN LATERAL (
         SELECT MIN(observation.retrieved_at) AS first_seen_at, MAX(observation.retrieved_at) AS last_seen_at
           FROM job_versions any_version
           JOIN raw_job_observations observation
             ON observation.workspace_id = any_version.workspace_id AND observation.job_version_id = any_version.id
          WHERE any_version.workspace_id = canonical.workspace_id AND any_version.canonical_job_id = canonical.id
       ) seen
      WHERE canonical.workspace_id = $2::uuid
        AND canonical.archived_at IS NULL
        AND canonical.is_test_fixture = FALSE
        AND COALESCE(canonical.processing_state, canonical.processing_status) <> 'MANUALLY_REMOVED'
        AND NOT content_state.content_complete
        AND seen.first_seen_at IS NOT NULL
        AND (
          seen.last_seen_at <= $1::timestamptz - make_interval(days => $3::int)
          OR seen.first_seen_at <= $1::timestamptz - make_interval(days => $4::int)
        )
        AND NOT EXISTS (
          SELECT 1 FROM job_versions v
            JOIN raw_job_observations o ON o.workspace_id = v.workspace_id AND o.job_version_id = v.id
           WHERE v.workspace_id = canonical.workspace_id AND v.canonical_job_id = canonical.id
             AND o.source_name <> 'GMAIL_ALERT'
        )
      ORDER BY canonical.id`,
    [input.now ?? new Date(), input.workspaceId, lastSeenDays, firstSeenDays, CONTENT_OUTCOME_FETCH_ERROR_PATTERN, LINKEDIN_LINK_SQL_PATTERN],
  );
  return result.rows.map((row) => ({
    canonicalJobId: row.canonical_job_id,
    trigger: row.last_seen_expired ? "LAST_SEEN" : "FIRST_SEEN",
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    protected: isProtected(row),
    fetchInFlight: row.fetch_in_flight,
    fetchInfraFailure: row.fetch_infra_failure,
    linkedIn: row.linked_in,
  }));
}



/**
 * Automatic expiry of snippet-only jobs. A job known only from an alert snippet, whose posting fetch has not
 * succeeded, is archived POSTING_NOT_CONFIRMABLE 7 days after it was last seen or 21 days after it
 * was first seen. "Not confirmable" is not "closed": the posting's state is unknown, the archive is reversible
 * through restoreArchivedJob, and a reappearing posting is restored. Jobs with an active application, document
 * run, lease, manual review or archive hold are skipped and counted. Nothing is deleted.
 *
 * Idempotent: an archived job is no longer live, so a second run finds nothing new. The caller supplies the
 * transaction; a dry run (apply = false) only reads.
 */

export interface SnippetExpiryReport {
  mode: "DRY_RUN" | "APPLY";
  candidates: number;
  toArchive: number;
  protectedSkipped: number;
  /** Candidates left alone because they are LinkedIn jobs; they are counted in no other figure but `candidates`. */
  linkedInSkipped: number;
  /** Candidates left alone because their fetch task is still within its retry budget. */
  deferredFetchInFlight: number;
  /** Candidates left alone because their last fetch failed for an infrastructure reason (not about the posting). */
  deferredInfraFailure: number;
  /** Candidates that became protected, or stopped qualifying, between the first read and the locked re-check. */
  droppedAtApply: number;
  byTrigger: Record<SnippetExpiryTrigger, number>;
  archived: number;
  /** Ids only, never titles or employers. */
  archivedJobIds: string[];
}

export interface SnippetExpiryInput {
  workspaceId: string;
  apply: boolean;
  now?: Date;
  actor: string;
  /** Recorded on the archive run so the whole batch can be traced and reversed. */
  restorePoint?: string;
  lastSeenDays?: number;
  firstSeenDays?: number;
}

/** Test seam for the in-transaction function; not part of SnippetExpiryInput. */
export interface SnippetExpiryHooks {
  /** Called after the first read and before the candidate rows are locked. */
  beforeLock?: () => Promise<void>;
}

/**
 * Row locks last only until the end of the transaction. Outside a transaction block each statement commits at once and
 * the lock is gone, so the apply step refuses to run there. SAVEPOINT is accepted only inside a transaction block.
 */
async function assertInTransaction(client: pg.PoolClient): Promise<void> {
  try {
    await client.query("SAVEPOINT snippet_expiry_in_transaction");
    await client.query("RELEASE SAVEPOINT snippet_expiry_in_transaction");
  } catch (error) {
    throw new Error("expireSnippetOnlyJobsInTransaction must run inside a transaction: the row locks end with it.", { cause: error });
  }
}

/**
 * Dry run: reads only (the caller may wrap it in a read-only transaction). Apply: runs in its own transaction, so the
 * row locks below last until the archive commits; a failure rolls everything back.
 */
export async function expireSnippetOnlyJobs(client: pg.PoolClient, input: SnippetExpiryInput): Promise<SnippetExpiryReport> {
  if (!input.apply) return expireSnippetOnlyJobsInTransaction(client, input);
  await client.query("BEGIN");
  try {
    const report = await expireSnippetOnlyJobsInTransaction(client, input);
    await client.query("COMMIT");
    return report;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

/**
 * The apply step inside a transaction the caller has opened (tests drive the timing with it; production calls
 * expireSnippetOnlyJobs). Lock scope, stated exactly: the locked rows are the canonical_jobs rows, and a foreign key
 * to canonical_jobs takes a share lock on that row when a child is inserted, so an INSERT into application_records,
 * job_archive_holds, evaluation_queue or document_runs for a candidate waits until this transaction ends (and is
 * seen by the re-read if it committed first). pipeline_tasks have NO foreign key to canonical_jobs (they name the
 * job in their JSON payload), so a lease claimed or a fetch task queued concurrently is not blocked: it is caught by
 * the locked re-read only if it committed before that read. The residual window (a lease claimed after the re-read and
 * before commit) is narrow and harmless: applyArchiveTransition completes the job's open tasks as SKIPPED_ARCHIVED_JOB
 * and the worker refuses tasks for an archived job (jobArchiveGuard); the archive is reversible.
 */
export async function expireSnippetOnlyJobsInTransaction(
  client: pg.PoolClient,
  input: SnippetExpiryInput,
  hooks: SnippetExpiryHooks = {},
): Promise<SnippetExpiryReport> {
  if (input.apply) await assertInTransaction(client);
  const lastSeenDays = input.lastSeenDays ?? SNIPPET_EXPIRY_LAST_SEEN_DAYS;
  const firstSeenDays = input.firstSeenDays ?? SNIPPET_EXPIRY_FIRST_SEEN_DAYS;
  const candidates = await findExpiredSnippetOnlyJobs(client, { workspaceId: input.workspaceId, now: input.now, lastSeenDays, firstSeenDays });
  const isEligible = (candidate: ExpiredSnippetCandidate): boolean =>
    !candidate.linkedIn && !candidate.protected && !candidate.fetchInFlight && !candidate.fetchInfraFailure;
  const eligible = candidates.filter(isEligible);
  // A LinkedIn job is not a read failure and not a deferral: it is set aside first.
  const readable = candidates.filter((candidate) => !candidate.linkedIn);
  const protectedSkipped = readable.filter((candidate) => candidate.protected).length;
  const deferredFetchInFlight = readable.filter((candidate) => !candidate.protected && candidate.fetchInFlight).length;
  const deferredInfraFailure = readable.filter((candidate) => !candidate.protected && !candidate.fetchInFlight && candidate.fetchInfraFailure).length;
  const byTrigger: Record<SnippetExpiryTrigger, number> = { LAST_SEEN: 0, FIRST_SEEN: 0 };
  for (const candidate of eligible) byTrigger[candidate.trigger] += 1;
  const report: SnippetExpiryReport = {
    mode: input.apply ? "APPLY" : "DRY_RUN",
    candidates: candidates.length,
    toArchive: eligible.length,
    protectedSkipped,
    linkedInSkipped: candidates.length - readable.length,
    deferredFetchInFlight,
    deferredInfraFailure,
    droppedAtApply: 0,
    byTrigger,
    archived: 0,
    archivedJobIds: [],
  };
  if (!input.apply) return report;

  // The first read and the archive are separate steps: an application, hold, lease or fetch may appear in between.
  // Lock the candidate rows (a foreign-key insert such as an application waits for the lock), then read again and
  // archive only the jobs that still qualify and are still unprotected.
  if (hooks.beforeLock) await hooks.beforeLock();
  const candidateIds = eligible.map((candidate) => candidate.canonicalJobId);
  if (candidateIds.length > 0) {
    await client.query(
      `SELECT id FROM canonical_jobs WHERE workspace_id = $1::uuid AND id = ANY($2::uuid[]) ORDER BY id FOR UPDATE`,
      [input.workspaceId, candidateIds],
    );
  }
  const fresh = (await findExpiredSnippetOnlyJobs(client, { workspaceId: input.workspaceId, now: input.now, lastSeenDays, firstSeenDays }))
    .filter(isEligible);
  const stillEligible = new Map(fresh.filter((candidate) => candidateIds.includes(candidate.canonicalJobId)).map((candidate) => [candidate.canonicalJobId, candidate]));
  report.droppedAtApply = candidateIds.length - stillEligible.size;
  report.toArchive = stillEligible.size;
  report.byTrigger = { LAST_SEEN: 0, FIRST_SEEN: 0 };
  for (const candidate of stillEligible.values()) report.byTrigger[candidate.trigger] += 1;

  for (const trigger of ["LAST_SEEN", "FIRST_SEEN"] as const) {
    const ids = [...stillEligible.values()].filter((candidate) => candidate.trigger === trigger).map((candidate) => candidate.canonicalJobId);
    if (ids.length === 0) continue;
    const archived = await archiveJobsAsPostingNotConfirmable(client, {
      workspaceId: input.workspaceId,
      canonicalJobIds: ids,
      actor: input.actor,
      details: {
        rule: "snippet-only-expiry",
        trigger,
        last_seen_days: lastSeenDays,
        first_seen_days: firstSeenDays,
        ...(input.restorePoint ? { restore_point: input.restorePoint } : {}),
        reason: "Alert snippet only; the posting fetch did not succeed in time and its state is unknown (not closed).",
      },
    });
    report.archived += archived.length;
    report.archivedJobIds.push(...archived);
  }
  return report;
}
