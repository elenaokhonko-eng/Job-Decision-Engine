/** Set-based reads and writes of `pipeline_tasks`: one round trip for a whole list of task identities. */
export interface PipelineTaskQueryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

export interface PipelineTaskIdentityState {
  id: string;
  taskKey: string;
  contextFingerprint: string;
  status: string;
  repairAction: string | null;
  reassessmentReason: string | null;
}

export interface PendingPipelineTaskRow {
  taskType: string;
  taskKey: string;
  payload: unknown;
  contextFingerprint: string;
  maxAttempts: number;
  availableAt: string | null;
}

/** The stored tasks among these keys, whatever their status; the caller matches the context fingerprint. */
export async function selectPipelineTaskStates(
  db: PipelineTaskQueryable,
  workspaceId: string,
  taskKeys: readonly string[],
): Promise<PipelineTaskIdentityState[]> {
  const { rows } = await db.query(
    `SELECT id::text AS id, task_key, context_fingerprint, status, repair_action,
            payload->>'reassessment_reason' AS reassessment_reason
       FROM pipeline_tasks
      WHERE workspace_id = $1 AND task_key = ANY($2::text[])`,
    [workspaceId, [...taskKeys]],
  );
  return rows.map((row) => ({
    id: row.id,
    taskKey: row.task_key,
    contextFingerprint: row.context_fingerprint,
    status: row.status,
    repairAction: row.repair_action,
    reassessmentReason: row.reassessment_reason,
  }));
}

/**
 * Inserts PENDING tasks in one statement and returns how many were new (a concurrent insert of the same identity is
 * skipped). The timestamps are per row and follow the list order, so claiming keeps the caller's priority.
 */
export async function insertPendingPipelineTasks(
  db: PipelineTaskQueryable,
  workspaceId: string,
  tasks: readonly PendingPipelineTaskRow[],
): Promise<number> {
  if (tasks.length === 0) return 0;
  const { rows } = await db.query(
    `INSERT INTO pipeline_tasks (
       workspace_id, task_type, task_key, payload, context_fingerprint, status,
       available_at, max_attempts, created_at, updated_at
     )
     SELECT $1::uuid, task->>'taskType', task->>'taskKey', task->'payload', task->>'contextFingerprint', 'PENDING',
            COALESCE((task->>'availableAt')::timestamptz, clock_timestamp()), (task->>'maxAttempts')::int,
            clock_timestamp(), clock_timestamp()
       FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS input(task, position)
      ORDER BY input.position
     ON CONFLICT (workspace_id, task_key, context_fingerprint)
     DO NOTHING
     RETURNING id`,
    [workspaceId, JSON.stringify(tasks)],
  );
  return rows.length;
}

export interface BlockedTaskClosure {
  taskId: string;
  /** The recorded reason, stored as `repair_action` (a designed no-op code of src/tasks/designedNoOps.ts). */
  repairAction: string;
}

/**
 * Locks the listed tasks that are still `BLOCKED_DEPENDENCY` (FOR UPDATE, until the transaction ends) and returns their ids, so
 * a worker cannot wake, fail or complete them between the caller's last read and the closure.
 */
export async function lockBlockedPipelineTasks(
  db: PipelineTaskQueryable,
  workspaceId: string,
  taskIds: readonly string[],
): Promise<string[]> {
  if (taskIds.length === 0) return [];
  const { rows } = await db.query(
    `SELECT id::text AS id FROM pipeline_tasks
      WHERE workspace_id = $1::uuid AND id = ANY($2::uuid[]) AND status = 'BLOCKED_DEPENDENCY'
      ORDER BY id FOR UPDATE`,
    [workspaceId, [...taskIds]],
  );
  return rows.map((row) => row.id as string);
}

/**
 * Closes tasks that are still `BLOCKED_DEPENDENCY` as COMPLETED with a recorded reason, in one statement. The row stays: its
 * `blocked_on`, `last_error`, payload, attempt count and attempt history are kept, and `blocked_reason` becomes a structured
 * note of who closed it, why and when, ending with the reason it had (`CLOSED_BY <actor> reason=<code> at=<time>; was: <old>`).
 * A row that is no longer blocked is left alone and not returned. Returns the ids closed.
 */
export async function closeBlockedPipelineTasks(
  db: PipelineTaskQueryable,
  workspaceId: string,
  closures: readonly BlockedTaskClosure[],
  actor: string,
): Promise<string[]> {
  if (closures.length === 0) return [];
  const { rows } = await db.query(
    `UPDATE pipeline_tasks task
        SET status = 'COMPLETED',
            repair_action = closure.repair_action,
            blocked_reason = 'CLOSED_BY ' || $3::text || ' reason=' || closure.repair_action || ' at=' || to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
                             || '; was: ' || COALESCE(task.blocked_reason, ''),
            lease_id = NULL,
            lease_expires_at = NULL,
            heartbeat_at = NULL,
            claimed_by = NULL,
            completed_at = NOW(),
            updated_at = NOW()
       FROM jsonb_to_recordset($2::jsonb) AS closure(task_id uuid, repair_action text)
      WHERE task.workspace_id = $1::uuid
        AND task.id = closure.task_id
        AND task.status = 'BLOCKED_DEPENDENCY'
      RETURNING task.id::text AS id`,
    [workspaceId, JSON.stringify(closures.map((closure) => ({ task_id: closure.taskId, repair_action: closure.repairAction }))), actor],
  );
  return rows.map((row) => row.id as string);
}

/** What identifies a job's tasks in their payloads: the job itself, its versions and the observations of those versions. */
export interface TaskOwnerIds {
  canonicalJobId: string;
  jobVersionIds: readonly string[];
  observationIds: readonly string[];
}

/** The statuses of a task that is still open and not held by a worker: closing one cannot race a lease. */
export const CLOSABLE_OPEN_TASK_STATUSES = ["PENDING", "RETRY_WAIT", "BLOCKED_DEPENDENCY"] as const;

/**
 * Closes every open task of one job as COMPLETED with a recorded reason, in one statement, in the caller's transaction. A task belongs
 * to the job through its payload `canonical_job_id`, `job_version_id` or `observation_id`; the caller reads the version and
 * observation ids from their owners (this repository reads no table it does not own). Only PENDING, RETRY_WAIT and
 * BLOCKED_DEPENDENCY rows are closed: a RUNNING task is held by a worker whose stage handler records the removal itself, and a
 * DEAD_LETTER or COMPLETED one is already out of the queue. The row stays with its `blocked_on`, `last_error`, `attempt_count`,
 * payload and attempt rows; `blocked_reason` records who closed it, why, when and from which status
 * (`CLOSED_BY <actor> reason=<code> at=<time> from=<status>; was: <old reason>`). Returns the ids closed.
 */
export async function closeOpenPipelineTasksOfJob(
  db: PipelineTaskQueryable,
  workspaceId: string,
  owners: TaskOwnerIds,
  repairAction: string,
  actor: string,
): Promise<string[]> {
  const { rows } = await db.query(
    `UPDATE pipeline_tasks task
        SET status = 'COMPLETED',
            repair_action = $5::text,
            blocked_reason = 'CLOSED_BY ' || $6::text || ' reason=' || $5::text || ' at=' || to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
                             || ' from=' || task.status || '; was: ' || COALESCE(task.blocked_reason, ''),
            lease_id = NULL,
            lease_expires_at = NULL,
            heartbeat_at = NULL,
            claimed_by = NULL,
            completed_at = NOW(),
            updated_at = NOW()
      WHERE task.workspace_id = $1::uuid
        AND task.status = ANY($2::text[])
        AND (task.payload->>'canonical_job_id' = $3::text
             OR task.payload->>'job_version_id' = ANY($4::text[])
             OR task.payload->>'observation_id' = ANY($7::text[]))
      RETURNING task.id::text AS id`,
    [workspaceId, [...CLOSABLE_OPEN_TASK_STATUSES], owners.canonicalJobId, [...owners.jobVersionIds], repairAction, actor, [...owners.observationIds]],
  );
  return rows.map((row) => row.id as string);
}
