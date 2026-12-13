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
 * Closes tasks that are still `BLOCKED_DEPENDENCY` as COMPLETED with a recorded reason, in one statement. The row stays: its
 * `blocked_on`, `blocked_reason`, `last_error`, payload, attempt count and attempt history are kept, so the closure can be
 * read back. A row that is no longer blocked (a worker woke it meanwhile) is left alone and not returned. Returns the ids closed.
 */
export async function closeBlockedPipelineTasks(
  db: PipelineTaskQueryable,
  workspaceId: string,
  closures: readonly BlockedTaskClosure[],
): Promise<string[]> {
  if (closures.length === 0) return [];
  const { rows } = await db.query(
    `UPDATE pipeline_tasks task
        SET status = 'COMPLETED',
            repair_action = closure.repair_action,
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
    [workspaceId, JSON.stringify(closures.map((closure) => ({ task_id: closure.taskId, repair_action: closure.repairAction })))],
  );
  return rows.map((row) => row.id as string);
}
