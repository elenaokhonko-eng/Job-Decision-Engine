/**
 * Reads of the production run command (src/app/productionRun/). Read only: records of earlier modules, the task queue
 * and the read-model views. Ids and counts, never a title, employer or posting text.
 */
// The same shape as DecisionQueryable of index.ts, declared here so that the two files do not import each other.
interface Queryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

const ids = (rows: Array<{ id: string }>): string[] => rows.map((row) => row.id);
const countsBy = (rows: Array<{ key: string; n: number }>): Record<string, number> =>
  Object.fromEntries(rows.map((row) => [row.key, Number(row.n)]));

/** Every applied migration, including one the checkout does not hold. */
export async function selectAppliedMigrations(db: Queryable): Promise<string[]> {
  const { rows } = await db.query(`SELECT version FROM schema_migrations ORDER BY version`);
  return rows.map((row) => row.version);
}

export async function selectDeadLetterTaskIds(db: Queryable, workspaceId: string): Promise<string[]> {
  const { rows } = await db.query(
    `SELECT id::text AS id FROM pipeline_tasks WHERE workspace_id = $1::uuid AND status = 'DEAD_LETTER' ORDER BY 1`,
    [workspaceId],
  );
  return ids(rows);
}

export async function countProcessingErrorJobs(db: Queryable, workspaceId: string): Promise<number> {
  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS n FROM canonical_jobs
      WHERE workspace_id = $1::uuid AND is_test_fixture IS NOT TRUE
        AND COALESCE(processing_state, processing_status) = 'PROCESSING_ERROR'`,
    [workspaceId],
  );
  return Number(rows[0].n);
}

/** Saved or rated-yes jobs whose latest gate decision (per canonical job) is `decision`; decision level, not only the job row. */
async function selectProtectedIdsWithLatestDecision(
  db: Queryable,
  workspaceId: string,
  decision: "HARD_REJECT" | "PASS",
  savedSourceNames: readonly string[],
  ratedYesIds: readonly string[],
): Promise<string[]> {
  const { rows } = await db.query(
    `WITH latest AS (
       SELECT DISTINCT ON (canonical_job_id) canonical_job_id, decision
         FROM gate_decisions WHERE workspace_id = $1::uuid
        ORDER BY canonical_job_id, created_at DESC, id DESC)
     SELECT job.id::text AS id
       FROM canonical_jobs job JOIN latest ON latest.canonical_job_id = job.id
      WHERE job.workspace_id = $1::uuid AND latest.decision = $4::text
        AND (job.id = ANY($3::uuid[]) OR EXISTS (
          SELECT 1 FROM job_versions version
            JOIN raw_job_observations observation ON observation.job_version_id = version.id
           WHERE version.canonical_job_id = job.id AND UPPER(observation.source_name) = ANY($2::text[])))
      ORDER BY 1`,
    [workspaceId, [...savedSourceNames], [...ratedYesIds], decision],
  );
  return ids(rows);
}

/** Saved or rated-yes jobs whose latest gate decision is a hard reject (decision level, not only the job row). */
export const selectProtectedHardRejectedIds = (
  db: Queryable,
  workspaceId: string,
  savedSourceNames: readonly string[],
  ratedYesIds: readonly string[],
): Promise<string[]> => selectProtectedIdsWithLatestDecision(db, workspaceId, "HARD_REJECT", savedSourceNames, ratedYesIds);

/** Saved or rated-yes jobs whose latest gate decision is PASS: the stop rule reads which of them later leave PASS. */
export const selectProtectedPassingIds = (
  db: Queryable,
  workspaceId: string,
  savedSourceNames: readonly string[],
  ratedYesIds: readonly string[],
): Promise<string[]> => selectProtectedIdsWithLatestDecision(db, workspaceId, "PASS", savedSourceNames, ratedYesIds);

/**
 * Live jobs due for the gate version refresh: the latest gate decision of the latest job version carries a gate version older
 * than `gateVersion` (a stored version that does not parse as a dotted number counts as older), the posting is COMPLETE with source
 * content, and no gate task is in flight. The same selection as the APPLY_HARD_GATES version seed (stageTaskWorker.ts), without its
 * per-run cap. A running version that does not parse selects nothing.
 */
export async function countJobsDueForGateVersionRefresh(db: Queryable, workspaceId: string, gateVersion: string): Promise<number> {
  const dotted = /^(gate-)?[0-9]{1,17}([-.][0-9]{1,17})*$/;
  if (!dotted.test(gateVersion)) return 0;
  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS n
       FROM canonical_jobs c
       JOIN job_versions jv ON jv.workspace_id = c.workspace_id
        AND jv.id = COALESCE(c.latest_job_version_id, (
          SELECT jv2.id FROM job_versions jv2
           WHERE jv2.workspace_id = c.workspace_id AND jv2.canonical_job_id = c.id
           ORDER BY jv2.observed_at DESC LIMIT 1))
       JOIN LATERAL (
         SELECT gate.gate_version FROM gate_decisions gate
          WHERE gate.workspace_id = c.workspace_id AND gate.job_version_id = jv.id
          ORDER BY gate.created_at DESC, gate.id DESC LIMIT 1
       ) latest_gate ON TRUE
      WHERE c.workspace_id = $1::uuid AND c.archived_at IS NULL AND c.is_test_fixture IS NOT TRUE
        AND COALESCE(c.processing_state, c.processing_status) NOT IN ('RAW_STAGED', 'MANUALLY_REMOVED')
        AND c.description_quality_status = 'COMPLETE'
        AND EXISTS (
          SELECT 1 FROM raw_job_observations source_content_observation
           WHERE source_content_observation.workspace_id = c.workspace_id
             AND source_content_observation.job_version_id = jv.id
             AND (source_content_observation.source_name <> 'GMAIL_ALERT'
                  OR source_content_observation.raw_payload->>'source_content_status' = 'COMPLETE'))
        AND CASE WHEN latest_gate.gate_version ~ '^(gate-)?[0-9]{1,17}([-.][0-9]{1,17})*$'
             THEN regexp_split_to_array(regexp_replace(latest_gate.gate_version, '^gate-', ''), '[-.]')::bigint[]
                  < regexp_split_to_array(regexp_replace($2::text, '^gate-', ''), '[-.]')::bigint[]
             ELSE TRUE END
        AND NOT EXISTS (
          SELECT 1 FROM pipeline_tasks inflight
           WHERE inflight.workspace_id = c.workspace_id AND inflight.task_type = 'APPLY_HARD_GATES'
             AND inflight.status IN ('PENDING', 'RUNNING', 'RETRY_WAIT', 'BLOCKED_DEPENDENCY')
             AND inflight.payload->>'job_version_id' = jv.id::text)`,
    [workspaceId, gateVersion],
  );
  return Number(rows[0].n);
}

export async function countJobsAmong(db: Queryable, workspaceId: string, jobIds: readonly string[]): Promise<number> {
  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS n FROM canonical_jobs WHERE workspace_id = $1::uuid AND id = ANY($2::uuid[])`,
    [workspaceId, [...jobIds]],
  );
  return Number(rows[0].n);
}

/** Jobs that hold a requirement score, and jobs without one that a hard reject explains. */
export async function selectScoreHolders(
  db: Queryable,
  workspaceId: string,
): Promise<{ scored: string[]; withoutScoreRejected: string[] }> {
  const scored = await db.query(
    `SELECT id::text AS id FROM canonical_jobs
      WHERE workspace_id = $1::uuid AND is_test_fixture IS NOT TRUE AND recommendation_requirement_score IS NOT NULL
      ORDER BY 1`,
    [workspaceId],
  );
  const rejected = await db.query(
    `SELECT id::text AS id FROM canonical_jobs
      WHERE workspace_id = $1::uuid AND recommendation_requirement_score IS NULL
        AND (COALESCE(processing_state, processing_status) = 'HARD_REJECTED' OR gate_decision = 'HARD_REJECT')
      ORDER BY 1`,
    [workspaceId],
  );
  return { scored: ids(scored.rows), withoutScoreRejected: ids(rejected.rows) };
}

export async function countOpenTasksByType(db: Queryable, workspaceId: string): Promise<Record<string, number>> {
  const { rows } = await db.query(
    `SELECT task_type AS key, COUNT(*)::int AS n FROM pipeline_tasks
      WHERE workspace_id = $1::uuid AND status IN ('PENDING', 'RUNNING', 'RETRY_WAIT')
      GROUP BY 1 ORDER BY 1`,
    [workspaceId],
  );
  return countsBy(rows);
}

/**
 * Read only: observations the worker's normalise seed would queue (no job version, status PENDING or empty), by source name, without
 * those that already have an open NORMALIZE_OBSERVATION task (the open-task count already holds them). Same filter as the seed in
 * src/tasks/stageTaskWorker.ts.
 */
export async function countSeedableObservationsBySource(db: Queryable, workspaceId: string): Promise<Record<string, number>> {
  const { rows } = await db.query(
    `SELECT obs.source_name AS key, COUNT(*)::int AS n
       FROM raw_job_observations obs
      WHERE obs.workspace_id = $1::uuid
        AND obs.job_version_id IS NULL
        AND COALESCE(obs.processing_status, 'PENDING') = 'PENDING'
        AND NOT EXISTS (
          SELECT 1 FROM pipeline_tasks task
           WHERE task.workspace_id = obs.workspace_id
             AND task.task_type = 'NORMALIZE_OBSERVATION'
             AND task.status IN ('PENDING', 'RUNNING', 'RETRY_WAIT')
             AND task.payload->>'observation_id' = obs.id::text)
      GROUP BY 1 ORDER BY 1`,
    [workspaceId],
  );
  return countsBy(rows);
}

export async function countWaitingJobsByState(db: Queryable, workspaceId: string): Promise<Record<string, number>> {
  const { rows } = await db.query(
    `SELECT COALESCE(job.processing_state, job.processing_status) AS key, COUNT(*)::int AS n
       FROM v_job_awaiting_rematch waiting
       JOIN canonical_jobs job ON job.id = waiting.canonical_job_id
      WHERE waiting.workspace_id = $1::uuid
      GROUP BY 1 ORDER BY 1`,
    [workspaceId],
  );
  return countsBy(rows);
}

/** The database clock, so that attempt start times are compared on one clock. */
export async function selectDatabaseTime(db: Queryable): Promise<string> {
  const { rows } = await db.query(`SELECT clock_timestamp()::text AS now`);
  return rows[0].now;
}

export async function countTaskAttemptsSince(
  db: Queryable,
  workspaceId: string,
  taskTypes: readonly string[],
  since: string,
): Promise<{ total: number; failed: number }> {
  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE attempt.status = 'FAILED')::int AS failed
       FROM pipeline_task_attempts attempt JOIN pipeline_tasks task ON task.id = attempt.task_id
      WHERE task.workspace_id = $1::uuid AND task.task_type = ANY($2::text[]) AND attempt.started_at >= $3::timestamptz`,
    [workspaceId, [...taskTypes], since],
  );
  return { total: Number(rows[0].total), failed: Number(rows[0].failed) };
}

/**
 * Live jobs that pass the gate (PASS or NEEDS_VERIFICATION on the current version) with no open task that would carry
 * them on, and either no decision for the current version, or (PASS only) no match completed for it since the job's last
 * hard reject. A blocked AI step or an availability read does not carry a job on.
 */
export async function selectLeftBehindJobIds(
  db: Queryable,
  workspaceId: string,
  movingTaskTypes: readonly string[],
): Promise<string[]> {
  const { rows } = await db.query(
    `WITH open_task AS (
       SELECT payload->>'canonical_job_id' AS canonical_job_id, payload->>'job_version_id' AS job_version_id
         FROM pipeline_tasks
        WHERE workspace_id = $1::uuid AND task_type = ANY($2::text[])
          AND status IN ('PENDING', 'RUNNING', 'RETRY_WAIT', 'BLOCKED_DEPENDENCY')
     )
     SELECT job.id::text AS id
       FROM canonical_jobs job
       JOIN LATERAL (
         SELECT gate.decision FROM gate_decisions gate
          WHERE gate.workspace_id = job.workspace_id AND gate.job_version_id = job.latest_job_version_id
          ORDER BY gate.created_at DESC, gate.id DESC LIMIT 1
       ) latest_gate ON TRUE
      WHERE job.workspace_id = $1::uuid AND job.archived_at IS NULL AND job.is_test_fixture IS NOT TRUE
        AND latest_gate.decision IN ('PASS', 'NEEDS_VERIFICATION')
        AND job.description_quality_status = 'COMPLETE'
        AND COALESCE(job.processing_state, job.processing_status) NOT IN ('UNMATCHED', 'MANUALLY_REMOVED')
        AND (
          NOT EXISTS (
            SELECT 1 FROM deterministic_decisions decision
             WHERE decision.workspace_id = job.workspace_id AND decision.job_version_id = job.latest_job_version_id)
          OR (latest_gate.decision = 'PASS' AND NOT EXISTS (
            SELECT 1 FROM match_runs run
             WHERE run.workspace_id = job.workspace_id AND run.job_version_id = job.latest_job_version_id
               AND run.status = 'COMPLETED'
               AND run.started_at > COALESCE((
                 SELECT MAX(rejected.created_at) FROM gate_decisions rejected
                  WHERE rejected.workspace_id = job.workspace_id AND rejected.canonical_job_id = job.id
                    AND rejected.decision = 'HARD_REJECT'), '-infinity'::timestamptz)))
        )
        AND NOT EXISTS (SELECT 1 FROM open_task WHERE open_task.canonical_job_id = job.id::text)
        AND NOT EXISTS (SELECT 1 FROM open_task WHERE open_task.job_version_id = job.latest_job_version_id::text)
      ORDER BY 1`,
    [workspaceId, [...movingTaskTypes]],
  );
  return ids(rows);
}

export interface EmbeddingSpaceFacts {
  id: string;
  provider: string;
  model: string;
  dimensions: number;
  normalization: string;
  distanceMetric: string;
}

export async function selectActivePrimarySpaces(db: Queryable, workspaceId: string): Promise<EmbeddingSpaceFacts[]> {
  const { rows } = await db.query(
    `SELECT id::text AS id, provider, model, dimensions, normalization, distance_metric
       FROM embedding_spaces
      WHERE workspace_id = $1::uuid AND active = TRUE AND is_fallback_space = FALSE
      ORDER BY created_at, id`,
    [workspaceId],
  );
  return rows.map((row) => ({
    id: row.id,
    provider: row.provider,
    model: row.model,
    dimensions: Number(row.dimensions),
    normalization: row.normalization,
    distanceMetric: row.distance_metric,
  }));
}

/**
 * The facts the matcher compares (every fact of the active profile except contact details, by evidence node) and how
 * many of them it would find in the given space.
 */
export async function countMatcherProfileFacts(
  db: Queryable,
  workspaceId: string,
  embeddingSpaceId: string,
): Promise<{ facts: number; embedded: number }> {
  const { rows } = await db.query(
    `WITH nodes AS (
       SELECT DISTINCT COALESCE(fact.fact_revision_id, fact.id) AS node_id
         FROM profile_facts fact
        WHERE fact.workspace_id = $1::uuid AND fact.fact_type <> 'CONTACT'
          AND fact.profile_version_id = (
            SELECT id FROM profile_versions WHERE workspace_id = $1::uuid AND status = 'ACTIVE'
             ORDER BY created_at DESC LIMIT 1)
     )
     SELECT (SELECT COUNT(*)::int FROM nodes) AS facts,
            (SELECT COUNT(DISTINCT matchable.node_id)::int FROM v_matchable_nodes matchable
              WHERE matchable.workspace_id = $1::uuid AND matchable.embedding_space_id = $2::uuid
                AND matchable.node_type = 'PROFILE_FACT' AND matchable.node_id IN (SELECT node_id FROM nodes)) AS embedded`,
    [workspaceId, embeddingSpaceId],
  );
  return { facts: Number(rows[0].facts), embedded: Number(rows[0].embedded) };
}

/** The active preference revision hash of each domain, for one user. */
export async function selectActivePreferenceHashes(
  db: Queryable,
  workspaceId: string,
  userId: string,
): Promise<Record<string, string>> {
  const { rows } = await db.query(
    `SELECT active.preference_domain AS domain, revision.preference_hash AS hash
       FROM workspace_user_preference_active_versions active
       JOIN workspace_user_preference_revisions revision ON revision.id = active.revision_id
      WHERE active.workspace_id = $1::uuid AND active.user_id = $2::uuid`,
    [workspaceId, userId],
  );
  return Object.fromEntries(rows.map((row) => [row.domain, row.hash]));
}

export interface GatePageReadCandidate {
  canonical_job_id: string;
  job_version_id: string;
  canonical_url: string;
  workplace_type: string | null;
  location: string | null;
  description_text: string | null;
  /** The job has no current gate result, or a gate or extraction task is already open: the run will gate it. */
  gate_due: boolean;
}

/** Live jobs with a link: the ones for which a gate run could ask for the posting page. */
export async function selectGatePageReadCandidates(
  db: Queryable,
  workspaceId: string,
  gateVersion: string,
): Promise<GatePageReadCandidate[]> {
  const { rows } = await db.query(
    `SELECT job.id::text AS canonical_job_id, version.id::text AS job_version_id, job.canonical_url,
            job.workplace_type, job.location, version.description_text,
            (latest_gate.gate_version IS DISTINCT FROM $2 OR EXISTS (
               SELECT 1 FROM pipeline_tasks task
                WHERE task.workspace_id = job.workspace_id
                  AND task.task_type IN ('EXTRACT_DETERMINISTIC_REQUIREMENTS', 'APPLY_HARD_GATES')
                  AND task.status IN ('PENDING', 'RUNNING', 'RETRY_WAIT')
                  AND task.payload->>'job_version_id' = version.id::text)) AS gate_due
       FROM canonical_jobs job
       JOIN job_versions version ON version.workspace_id = job.workspace_id AND version.id = job.latest_job_version_id
       LEFT JOIN LATERAL (
         SELECT gate.gate_version FROM gate_decisions gate
          WHERE gate.workspace_id = job.workspace_id AND gate.job_version_id = version.id
          ORDER BY gate.created_at DESC, gate.id DESC LIMIT 1
       ) latest_gate ON TRUE
      WHERE job.workspace_id = $1::uuid AND job.archived_at IS NULL AND job.is_test_fixture IS NOT TRUE
        AND job.canonical_url IS NOT NULL
        AND COALESCE(job.processing_state, job.processing_status) IS DISTINCT FROM 'MANUALLY_REMOVED'
      ORDER BY 1`,
    [workspaceId, gateVersion],
  );
  return rows as GatePageReadCandidate[];
}

export interface PageReadOutcome {
  canonical_job_id: string;
  /** Status and source of the newest stored work-mode enrichment of the job; null when it has none. */
  enrichment_status: string | null;
  enrichment_source_type: string | null;
  /** The latest job version has a gate decision of the given gate version. */
  has_current_gate_result: boolean;
}

/** Read only: what the work-mode reader stored for the given jobs (ids only; no link, quote or payload) and whether they have a current gate result. */
export async function selectPageReadOutcomes(
  db: Queryable,
  workspaceId: string,
  jobIds: readonly string[],
  gateVersion: string,
): Promise<PageReadOutcome[]> {
  if (!jobIds.length) return [];
  const { rows } = await db.query(
    `SELECT job.id::text AS canonical_job_id,
            enrichment.status AS enrichment_status, enrichment.source_type AS enrichment_source_type,
            EXISTS (SELECT 1 FROM gate_decisions gate
                     WHERE gate.workspace_id = job.workspace_id AND gate.job_version_id = job.latest_job_version_id
                       AND gate.gate_version = $3) AS has_current_gate_result
       FROM canonical_jobs job
       LEFT JOIN LATERAL (
         SELECT e.status, e.source_type FROM work_mode_enrichments e
          WHERE e.workspace_id = job.workspace_id AND e.canonical_job_id = job.id
          ORDER BY e.attempted_at DESC, e.id DESC LIMIT 1
       ) enrichment ON TRUE
      WHERE job.workspace_id = $1::uuid AND job.id = ANY($2::uuid[])
      ORDER BY 1`,
    [workspaceId, [...jobIds], gateVersion],
  );
  return rows as PageReadOutcome[];
}

export interface RunningGateTask {
  task_id: string;
  canonical_job_id: string | null;
  attempt_count: number;
  max_attempts: number;
  /** Pickups that only waited for a dependency: they use no attempt. */
  waited_attempts: number;
  lease_expires_at: string | null;
  claimed_by: string | null;
}

/** Read only: APPLY_HARD_GATES tasks that are RUNNING, i.e. claimed and not finished (a stopped worker leaves its task so). Ids and counts only. */
export async function selectRunningGateTasks(db: Queryable, workspaceId: string): Promise<RunningGateTask[]> {
  const { rows } = await db.query(
    `SELECT task.id::text AS task_id, version.canonical_job_id::text AS canonical_job_id, task.attempt_count, task.max_attempts,
            (SELECT COUNT(*)::int FROM pipeline_task_attempts waited WHERE waited.task_id = task.id AND waited.status = 'BLOCKED' AND waited.attempt_number <= task.attempt_count) AS waited_attempts,
            task.lease_expires_at::text AS lease_expires_at, task.claimed_by
       FROM pipeline_tasks task
       LEFT JOIN job_versions version ON version.workspace_id = task.workspace_id AND version.id::text = task.payload->>'job_version_id'
      WHERE task.workspace_id = $1::uuid AND task.task_type = 'APPLY_HARD_GATES' AND task.status = 'RUNNING'
      ORDER BY task.updated_at DESC, task.id`,
    [workspaceId],
  );
  return rows as RunningGateTask[];
}

export interface OpenGateTask {
  canonical_job_id: string;
  task_id: string;
  status: string;
  attempt_count: number;
  max_attempts: number;
  /** Pickups that only waited for a dependency: they use no attempt. */
  waited_attempts: number;
}

/** Read only: the open (PENDING, RUNNING or RETRY_WAIT) APPLY_HARD_GATES tasks of the latest version of the given jobs. Ids and counts only. */
export async function selectOpenGateTasks(db: Queryable, workspaceId: string, jobIds: readonly string[]): Promise<OpenGateTask[]> {
  if (!jobIds.length) return [];
  const { rows } = await db.query(
    `SELECT job.id::text AS canonical_job_id, task.id::text AS task_id, task.status, task.attempt_count, task.max_attempts,
            (SELECT COUNT(*)::int FROM pipeline_task_attempts waited WHERE waited.task_id = task.id AND waited.status = 'BLOCKED' AND waited.attempt_number <= task.attempt_count) AS waited_attempts
       FROM canonical_jobs job
       JOIN pipeline_tasks task ON task.workspace_id = job.workspace_id AND task.task_type = 'APPLY_HARD_GATES'
        AND task.status IN ('PENDING', 'RUNNING', 'RETRY_WAIT') AND task.payload->>'job_version_id' = job.latest_job_version_id::text
      WHERE job.workspace_id = $1::uuid AND job.id = ANY($2::uuid[])
      ORDER BY job.id, task.created_at, task.id`,
    [workspaceId, [...jobIds]],
  );
  return rows as OpenGateTask[];
}

export interface LowAttemptTask {
  task_id: string;
  task_type: string;
  canonical_job_id: string | null;
  status: string;
  attempt_count: number;
  max_attempts: number;
  /** Pickups that only waited for a dependency: they use no attempt. */
  waited_attempts: number;
}

/**
 * Read only: open (PENDING, RUNNING, RETRY_WAIT) tasks of the given types with fewer than `needed` attempts left
 * (max_attempts minus the attempts used; a pickup that only waited for a dependency, attempt row BLOCKED, uses none).
 * Ids and counts only. A stop of the worker leaves its in-flight tasks RUNNING, each with one attempt used, and the
 * re-claim uses another.
 */
export async function selectOpenTasksWithFewAttemptsLeft(
  db: Queryable,
  workspaceId: string,
  taskTypes: readonly string[],
  needed: number,
): Promise<LowAttemptTask[]> {
  const { rows } = await db.query(
    `SELECT task.id::text AS task_id, task.task_type, version.canonical_job_id::text AS canonical_job_id, task.status,
            task.attempt_count, task.max_attempts, waited.n AS waited_attempts
       FROM pipeline_tasks task
       CROSS JOIN LATERAL (
         SELECT COUNT(*)::int AS n FROM pipeline_task_attempts attempt
          WHERE attempt.task_id = task.id AND attempt.status = 'BLOCKED' AND attempt.attempt_number <= task.attempt_count
       ) waited
       LEFT JOIN job_versions version ON version.workspace_id = task.workspace_id AND version.id::text = task.payload->>'job_version_id'
      WHERE task.workspace_id = $1::uuid AND task.task_type = ANY($2::text[])
        AND task.status IN ('PENDING', 'RUNNING', 'RETRY_WAIT')
        AND task.max_attempts - GREATEST(task.attempt_count - waited.n, 0) < $3::int
      ORDER BY task.task_type, task.id`,
    [workspaceId, [...taskTypes], needed],
  );
  return rows as LowAttemptTask[];
}

export interface RunStageWait {
  /** What the tasks wait for: the part of blocked_on before the first colon (JOB_CONTENT, a task type, ...). */
  waits_on: string;
  tasks: number;
  jobs: number;
}

/** Read only: the database clock, so a pass can be compared with rows it changed. */
export async function selectDatabaseNow(db: Queryable): Promise<string> {
  const { rows } = await db.query(`SELECT NOW()::text AS now`);
  return String(rows[0].now);
}

/**
 * Read only: tasks of the given types left waiting (BLOCKED_DEPENDENCY) and changed since `since`, by what they wait for,
 * with the number of jobs. Counts only.
 */
export async function selectRunStageWaitsSince(
  db: Queryable,
  workspaceId: string,
  taskTypes: readonly string[],
  since: string,
): Promise<RunStageWait[]> {
  const { rows } = await db.query(
    `SELECT split_part(COALESCE(task.blocked_on, 'UNKNOWN'), ':', 1) AS waits_on, COUNT(*)::int AS tasks,
            COUNT(DISTINCT version.canonical_job_id)::int AS jobs
       FROM pipeline_tasks task
       LEFT JOIN job_versions version ON version.workspace_id = task.workspace_id AND version.id::text = task.payload->>'job_version_id'
      WHERE task.workspace_id = $1::uuid AND task.task_type = ANY($2::text[]) AND task.status = 'BLOCKED_DEPENDENCY'
        AND task.updated_at >= $3::timestamptz
      GROUP BY 1
      ORDER BY 1`,
    [workspaceId, [...taskTypes], since],
  );
  return rows as RunStageWait[];
}

export interface RunningEmbeddingBatch {
  batch_id: string;
  pending_items: number;
}

/** Read only: embedding batches still RUNNING, with their PENDING items (a worker that was stopped mid-stage leaves such a batch). */
export async function selectRunningEmbeddingBatches(db: Queryable, workspaceId: string): Promise<RunningEmbeddingBatch[]> {
  const { rows } = await db.query(
    `SELECT batch.id::text AS batch_id,
            (SELECT COUNT(*)::int FROM embedding_batch_items item
              WHERE item.workspace_id = batch.workspace_id AND item.embedding_batch_id = batch.id AND item.status = 'PENDING') AS pending_items
       FROM embedding_batches batch
      WHERE batch.workspace_id = $1::uuid AND batch.status = 'RUNNING'
      ORDER BY batch.created_at, batch.id`,
    [workspaceId],
  );
  return rows as RunningEmbeddingBatch[];
}
