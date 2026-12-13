import crypto from "crypto";
import pg from "pg";
import { z } from "zod";
import { buildPipelineTaskContextFingerprint } from "../pipeline/artifactContext.js";
import { resolveWorkspaceContext, type WorkspaceContext } from "../workspace/context.js";
import { countedAttempts, insertPendingPipelineTasks, selectPipelineTaskStates, type PendingPipelineTaskRow } from "../platform/orchestration/index.js";
import { archivedJobForPipelineTask, pipelineTaskTargetsArchivedJobSql } from "./jobArchiveGuard.js";
import { DECIDER_VERSION } from "../pipeline/deciderVersion.js";
import { OUTCOME_CONFLICT_REPAIR_ACTION, deciderReachableSql } from "./seedQueryScope.js";
import { CONTENT_WAIT_ON_DECIDED_JOB, FETCH_NOT_NEEDED_JOB_DECIDED, JOB_MANUALLY_REMOVED, SUPERSEDED_BY_REPLACED_VERSION } from "./designedNoOps.js";
import {
  createTaskIntentV2,
  TaskIntentV2Schema,
  type TaskIntentMode,
  type TaskIntentV2,
} from "./taskIntent.js";

type QueryClient = {
  query: pg.PoolClient["query"];
};

const taskPayloadRecordSchema = z.record(z.string(), z.unknown());

function parseTaskPayloadRecord(value: unknown): Record<string, unknown> | null {
  let candidate: unknown = value;
  if (typeof value === "string") {
    try {
      const parsedJson: unknown = JSON.parse(value);
      candidate = parsedJson;
    } catch {
      return null;
    }
  }
  const parsed = taskPayloadRecordSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

function taskPayloadString(payload: Record<string, unknown>, key: string): string | null {
  const value = payload[key];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

export type PipelineTaskStatus =
  | "PENDING"
  | "RUNNING"
  | "COMPLETED"
  | "RETRY_WAIT"
  | "BLOCKED_DEPENDENCY"
  | "DEAD_LETTER";

export interface PipelineTaskRow {
  id: string;
  workspace_id: string;
  task_type: string;
  task_key: string;
  payload: unknown;
  status: PipelineTaskStatus;
  available_at: string;
  lease_id: string | null;
  lease_expires_at: string | null;
  heartbeat_at: string | null;
  claimed_by: string | null;
  attempt_count: number;
  max_attempts: number;
  last_error: string | null;
  dead_letter_reason: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  context_fingerprint?: string | null;
  blocked_on?: string | null;
  blocked_reason?: string | null;
  repair_action?: string | null;
}

export interface EnqueuePipelineTaskInput {
  taskType: string;
  taskKey: string;
  payload: unknown;
  maxAttempts?: number;
  availableAt?: Date;
  contextFingerprint?: string;
  intent?: TaskIntentV2;
  producer?: string;
  stageVersion?: string;
  requestId?: string;
  mode?: TaskIntentMode;
  triggerRevisionId?: string | null;
}

export interface EnqueuePipelineTaskResult {
  taskId: string;
  inserted: boolean;
  reactivated?: boolean;
  skippedReason?: "JOB_ARCHIVED";
}

export interface ReplayDeadLetterPipelineTaskInput {
  taskId?: string;
  taskKey?: string;
  resetAttempts?: boolean;
  maxAttempts?: number;
}

export interface ReplayDeadLetterPipelineTaskResult {
  taskId: string;
  replayed: boolean;
}

/**
 * An AI enqueue task that completed without queueing because its job had become a lead. Like a task superseded by a
 * gate outcome it discharged nothing, so the same task identity is reopened when it is enqueued again.
 */
export const JOB_IS_LEAD_NO_OP_REPAIR_ACTION = "SKIPPED_JOB_IS_LEAD";
/** The same for a job hidden by a passed closing date: reopened once a re-check has opened it. */
export const CLOSING_DATE_PASSED_NO_OP_REPAIR_ACTION = "SKIPPED_CLOSING_DATE_PASSED";
/**
 * The recorded no-op closures a re-enqueue of the same task key reopens: the closed row is "closed until a seed or enqueuer
 * needs that same key again". The three operator closures of src/tasks/blockedTaskClosure.ts are included, so a version that
 * becomes latest again or content evidence that arrives on the same version is never left without its stage task.
 */
const REOPENABLE_NO_OP_REPAIR_ACTIONS: readonly string[] = [
  "SUPERSEDED_BY_GATE_OUTCOME",
  JOB_IS_LEAD_NO_OP_REPAIR_ACTION,
  CLOSING_DATE_PASSED_NO_OP_REPAIR_ACTION,
  SUPERSEDED_BY_REPLACED_VERSION,
  FETCH_NOT_NEEDED_JOB_DECIDED,
  CONTENT_WAIT_ON_DECIDED_JOB,
];
const REOPENABLE_NO_OP_SQL_LIST = REOPENABLE_NO_OP_REPAIR_ACTIONS.map((code) => `'${code}'`).join(", ");

async function reopenBlockedOrSupersededTasks(client: QueryClient, workspaceId: string, taskIds: readonly string[]): Promise<number> {
  if (taskIds.length === 0) return 0;
  const reopened = await client.query<{ id: string }>(
    `
      UPDATE pipeline_tasks
      SET status = 'PENDING',
          available_at = NOW(),
          lease_id = NULL,
          lease_expires_at = NULL,
          heartbeat_at = NULL,
          claimed_by = NULL,
          -- Skipping a lead is not a failed attempt, however often the job turns into one.
          attempt_count = CASE WHEN repair_action IN ('${JOB_IS_LEAD_NO_OP_REPAIR_ACTION}', '${CLOSING_DATE_PASSED_NO_OP_REPAIR_ACTION}') THEN 0 ELSE attempt_count END,
          -- A reopened operator closure keeps its "CLOSED_BY <actor> reason=<code> at=<time>; was: ..." note (and the error it
          -- had) in last_error, so the audit trail of who closed the row and why survives the reopen.
          last_error = CASE WHEN status = 'COMPLETED' AND blocked_reason LIKE 'CLOSED_BY %'
                            THEN 'REOPENED_AFTER_CLOSURE: ' || LEFT(blocked_reason, 700)
                                 || CASE WHEN last_error IS NULL THEN '' ELSE ' | previous last_error: ' || LEFT(last_error, 300) END
                            ELSE NULL END,
          blocked_on = NULL,
          blocked_reason = NULL,
          repair_action = NULL,
          completed_at = NULL,
          updated_at = NOW()
      WHERE workspace_id = $1
        AND id = ANY($2::uuid[])
        AND (status = 'BLOCKED_DEPENDENCY'
             OR (status = 'COMPLETED'
                 AND repair_action IN (${REOPENABLE_NO_OP_SQL_LIST})))
      RETURNING id
    `,
    [workspaceId, [...taskIds]],
  );
  return reopened.rows.length;
}

/**
 * A decider-version reassessment that completed WITHOUT stamping a decision under the current decider version is a lost
 * result, not a discharged obligation: the same task identity would otherwise keep the closed row forever. Reopen it,
 * but only for a job the DECIDE seed and handler can stamp (deciderReachableSql: one predicate with the seed and the
 * zero check) and never an outcome conflict closed under this same decider version (it would conflict again; a version
 * bump or reopenOutcomeConflictTasks resolves it). Idempotent: a reopened row is PENDING, so a repeat enqueue is a no-op.
 */
async function reopenUnstampedDeciderReassessments(client: QueryClient, workspaceId: string, taskIds: readonly string[]): Promise<number> {
  if (taskIds.length === 0) return 0;
  const reopened = await client.query<{ id: string }>(
    `
      UPDATE pipeline_tasks t
      SET status = 'PENDING',
          available_at = NOW(),
          lease_id = NULL,
          lease_expires_at = NULL,
          heartbeat_at = NULL,
          claimed_by = NULL,
          attempt_count = 0,
          last_error = NULL,
          blocked_on = NULL,
          blocked_reason = NULL,
          repair_action = NULL,
          completed_at = NULL,
          updated_at = NOW()
      WHERE t.workspace_id = $1
        AND t.id = ANY($2::uuid[])
        AND t.status = 'COMPLETED'
        AND t.task_type = 'DECIDE_RECOMMENDATION'
        AND LEFT(COALESCE(t.payload->>'reassessment_reason', ''), 16) = 'DECIDER_VERSION:'
        AND COALESCE(t.repair_action, '') <> '${JOB_MANUALLY_REMOVED}'
        AND NOT (COALESCE(t.repair_action, '') = '${OUTCOME_CONFLICT_REPAIR_ACTION}'
                 AND COALESCE(t.payload->'outcome_conflict'->>'decider_version', '') = $3)
        AND NOT EXISTS (
          SELECT 1 FROM deterministic_decisions stamped
           WHERE stamped.workspace_id = t.workspace_id AND stamped.job_version_id::text = t.payload->>'job_version_id'
             AND stamped.decider_version = $3)
        AND EXISTS (
          SELECT 1 FROM canonical_jobs c
           WHERE c.workspace_id = t.workspace_id AND c.latest_job_version_id::text = t.payload->>'job_version_id'
             AND c.archived_at IS NULL AND c.is_test_fixture IS NOT TRUE
             AND ${deciderReachableSql("c")})
      RETURNING t.id
    `,
    [workspaceId, [...taskIds], DECIDER_VERSION],
  );
  return reopened.rows.length;
}

/** Validates an enqueue request and returns the row it would write: the one definition of a task's stored identity. */
function preparePipelineTask(input: EnqueuePipelineTaskInput, ctx: WorkspaceContext) {
  const availableAt = input.availableAt ? input.availableAt.toISOString() : null;
  let taskPayload: unknown = input.payload;
  let contextFingerprint = input.contextFingerprint ?? "legacy_pipeline_context_v1";
  const intentRequested = input.intent !== undefined || input.producer !== undefined || input.stageVersion !== undefined;
  if (intentRequested) {
    const payload = parseTaskPayloadRecord(input.payload);
    if (!payload) throw new Error("TaskIntentV2 requires an object payload.");
    if (payload.task_intent !== undefined) throw new Error("Task payload already contains a task_intent.");

    let intent = input.intent;
    if (!intent) {
      if (!input.producer || !input.stageVersion) {
        throw new Error("TaskIntentV2 requires both producer and stageVersion.");
      }
      intent = createTaskIntentV2({
        workspaceId: ctx.workspaceId,
        taskType: input.taskType,
        stageVersion: input.stageVersion,
        producer: input.producer,
        requestId: input.requestId ?? input.taskKey,
        mode: input.mode,
        triggerRevisionId: input.triggerRevisionId,
        payload,
      });
    }

    const parsedIntent = TaskIntentV2Schema.parse(intent);
    const payloadForcesRecompute = payload.reprocess === true ||
      payload.force_policy_recalculation === true ||
      payload.reprocess_existing_state === true ||
      taskPayloadString(payload, "verification_answer_revision_id") !== null;
    if ((parsedIntent.mode === "FORCE_RECOMPUTE") !== payloadForcesRecompute) {
      throw new Error("TaskIntentV2 mode must match explicit payload rerun flags.");
    }
    if (parsedIntent.taskType !== input.taskType || parsedIntent.target.workspaceId !== ctx.workspaceId) {
      throw new Error("TaskIntentV2 type or workspace does not match the enqueue request.");
    }
    const targetMatchesPayload =
      parsedIntent.target.canonicalJobId === taskPayloadString(payload, "canonical_job_id") &&
      parsedIntent.target.jobVersionId === taskPayloadString(payload, "job_version_id") &&
      parsedIntent.target.observationId === taskPayloadString(payload, "observation_id");
    if (!targetMatchesPayload) throw new Error("TaskIntentV2 target does not match the enqueue payload.");

    const payloadWithIntent = { ...payload, task_intent: parsedIntent };
    const expectedFingerprint = buildPipelineTaskContextFingerprint({
      workspaceId: ctx.workspaceId,
      taskType: input.taskType,
      taskVersion: parsedIntent.stageVersion,
      payload: payloadWithIntent,
    });
    if (parsedIntent.contextFingerprint !== expectedFingerprint ||
        (input.contextFingerprint !== undefined && input.contextFingerprint !== expectedFingerprint)) {
      throw new Error("TaskIntentV2 context fingerprint does not match the enqueue payload.");
    }
    taskPayload = payloadWithIntent;
    contextFingerprint = expectedFingerprint;
  }
  const maxAttempts = input.maxAttempts ?? 8;
  return { availableAt, taskPayload, contextFingerprint, maxAttempts };
}

export async function enqueuePipelineTask(
  input: EnqueuePipelineTaskInput,
  clientOrPool: pg.Pool | pg.PoolClient,
  options?: { context?: WorkspaceContext }
): Promise<EnqueuePipelineTaskResult> {
  const isPool = (value: pg.Pool | pg.PoolClient): value is pg.Pool =>
    typeof (value as pg.Pool).connect === "function" && !("release" in value);
  const ownsClient = isPool(clientOrPool);
  const client = ownsClient ? await clientOrPool.connect() : clientOrPool;

  try {
    const ctx = options?.context ?? (await resolveWorkspaceContext(client as any));
    const archivedJob = await archivedJobForPipelineTask(client, ctx.workspaceId, input.taskType, input.payload);
    if (archivedJob) {
      return { taskId: "", inserted: false, reactivated: false, skippedReason: "JOB_ARCHIVED" };
    }
    const { availableAt, taskPayload, contextFingerprint, maxAttempts } = preparePipelineTask(input, ctx);

    const inserted = await (client as QueryClient).query<{ id: string }>(
      `
        INSERT INTO pipeline_tasks (
          workspace_id,
          task_type,
          task_key,
          payload,
          context_fingerprint,
          status,
          available_at,
          max_attempts,
          created_at,
          updated_at
        )
        VALUES ($1, $2, $3, $4, $5, 'PENDING', COALESCE($6::timestamptz, NOW()), $7, NOW(), NOW())
        ON CONFLICT (workspace_id, task_key, context_fingerprint)
        DO NOTHING
        RETURNING id
      `,
      [
        ctx.workspaceId,
        input.taskType,
        input.taskKey,
        taskPayload as any,
        contextFingerprint,
        availableAt,
        maxAttempts,
      ]
    );

    if (inserted.rows.length > 0) {
      return { taskId: inserted.rows[0].id, inserted: true, reactivated: false };
    }

    const existing = await (client as QueryClient).query<{ id: string; status: PipelineTaskStatus }>(
      `
        SELECT id, status
        FROM pipeline_tasks
        WHERE workspace_id = $1
          AND task_key = $2
          AND context_fingerprint = $3
        LIMIT 1
      `,
      [ctx.workspaceId, input.taskKey, contextFingerprint]
    );
    if (existing.rows.length === 0) {
      throw new Error(`Failed to enqueue task (no insert and no existing row): ${input.taskKey}`);
    }
    // A task superseded by a gate outcome is a recorded no-op, not a discharged obligation: when the job becomes routable again
    // (a later gate version) the same task identity must run, so a re-enqueue reopens it just like a blocked task.
    const supersededByGate = existing.rows[0].status === "COMPLETED" && (await (client as QueryClient).query<{ id: string }>(
      `SELECT id FROM pipeline_tasks WHERE workspace_id = $1 AND id = $2
          AND repair_action IN (${REOPENABLE_NO_OP_SQL_LIST})`,
      [ctx.workspaceId, existing.rows[0].id]
    )).rows.length > 0;
    if (existing.rows[0].status === "BLOCKED_DEPENDENCY" || supersededByGate) {
      const reactivated = await reopenBlockedOrSupersededTasks(client as QueryClient, ctx.workspaceId, [existing.rows[0].id]);
      return {
        taskId: existing.rows[0].id,
        inserted: false,
        reactivated: reactivated > 0,
      };
    }

    if (existing.rows[0].status === "COMPLETED" && input.taskType === "DECIDE_RECOMMENDATION" &&
        await reopenUnstampedDeciderReassessments(client as QueryClient, ctx.workspaceId, [existing.rows[0].id]) > 0) {
      return { taskId: existing.rows[0].id, inserted: false, reactivated: true };
    }

    return { taskId: existing.rows[0].id, inserted: false, reactivated: false };
  } finally {
    if (ownsClient && typeof (client as any).release === "function") {
      (client as any).release();
    }
  }
}

/**
 * The seed's form of `enqueuePipelineTask`: a fixed number of round trips for the whole list. Work already stored under
 * the same identity does not take a slot of `limit`; the same reopen paths apply (blocked, superseded by a gate
 * outcome, skipped as a job lead, unstamped decider reassessment) and a reopened task does take one. Inputs are taken in order. The caller has
 * excluded archived jobs. `existing` counts the stored tasks met before the limit was filled, `reopened` those of them
 * that were put back to PENDING.
 */
export async function enqueuePipelineTasks(
  inputs: readonly EnqueuePipelineTaskInput[],
  client: pg.Pool | pg.PoolClient,
  options: { context: WorkspaceContext; limit: number },
): Promise<{ inserted: number; reopened: number; existing: number }> {
  if (inputs.length === 0) return { inserted: 0, reopened: 0, existing: 0 };
  const ctx = options.context;
  const prepared = inputs.map((input) => ({ input, ...preparePipelineTask(input, ctx) }));
  const identity = (taskKey: string, fingerprint: string) => JSON.stringify([taskKey, fingerprint]);
  const stored = new Map(
    (await selectPipelineTaskStates(client, ctx.workspaceId, prepared.map((task) => task.input.taskKey)))
      .map((state) => [identity(state.taskKey, state.contextFingerprint), state]),
  );

  const fresh: PendingPipelineTaskRow[] = [];
  const blockedOrSuperseded: string[] = [];
  const deciderReassessments: string[] = [];
  const seen = new Set<string>();
  let existing = 0;
  for (const task of prepared) {
    if (fresh.length + blockedOrSuperseded.length + deciderReassessments.length >= options.limit) break;
    const key = identity(task.input.taskKey, task.contextFingerprint);
    if (seen.has(key)) continue;
    seen.add(key);
    const state = stored.get(key);
    if (!state) {
      fresh.push({
        taskType: task.input.taskType,
        taskKey: task.input.taskKey,
        payload: task.taskPayload,
        contextFingerprint: task.contextFingerprint,
        maxAttempts: task.maxAttempts,
        availableAt: task.availableAt,
      });
      continue;
    }
    existing += 1;
    if (state.status === "BLOCKED_DEPENDENCY" || (state.status === "COMPLETED" &&
        (state.repairAction !== null && REOPENABLE_NO_OP_REPAIR_ACTIONS.includes(state.repairAction)))) {
      blockedOrSuperseded.push(state.id);
    } else if (state.status === "COMPLETED" && task.input.taskType === "DECIDE_RECOMMENDATION" &&
        state.reassessmentReason?.startsWith("DECIDER_VERSION:")) {
      deciderReassessments.push(state.id);
    }
  }

  const inserted = await insertPendingPipelineTasks(client, ctx.workspaceId, fresh);
  const reopened =
    await reopenBlockedOrSupersededTasks(client as QueryClient, ctx.workspaceId, blockedOrSuperseded) +
    await reopenUnstampedDeciderReassessments(client as QueryClient, ctx.workspaceId, deciderReassessments);
  return { inserted, reopened, existing: existing + fresh.length - inserted };
}

/**
 * Explicit operator resolution of a terminal outcome conflict that does not need a decider version bump (the stored outcome was
 * corrected, or the rule was fixed): reopens the DECIDE task that was closed with OUTCOME_CONFLICT_ON_TERMINAL_JOB for the
 * job's current version, so the next worker drain recomputes it and either stamps a decision (which clears the
 * `terminal_outcome_conflict` check) or closes it again with fresh evidence. Only COMPLETED tasks with that repair action, for a
 * live job's current version, are touched; the job itself is not.
 */
export async function reopenOutcomeConflictTasks(
  client: pg.Pool | pg.PoolClient,
  context: WorkspaceContext,
  options: { jobVersionIds?: readonly string[] } = {},
): Promise<number> {
  const result = await client.query(
    `UPDATE pipeline_tasks t
        SET status = 'PENDING', available_at = NOW(), lease_id = NULL, lease_expires_at = NULL, heartbeat_at = NULL,
            claimed_by = NULL, last_error = NULL, blocked_on = NULL, blocked_reason = NULL, repair_action = NULL,
            completed_at = NULL, payload = t.payload - 'outcome_conflict', updated_at = NOW()
      WHERE t.workspace_id = $1 AND t.task_type = 'DECIDE_RECOMMENDATION' AND t.status = 'COMPLETED'
        AND t.repair_action = 'OUTCOME_CONFLICT_ON_TERMINAL_JOB'
        AND ($2::text[] IS NULL OR t.payload->>'job_version_id' = ANY($2::text[]))
        AND EXISTS (
          SELECT 1 FROM canonical_jobs c
           WHERE c.workspace_id = t.workspace_id AND c.latest_job_version_id::text = t.payload->>'job_version_id'
             AND c.archived_at IS NULL)`,
    [context.workspaceId, options.jobVersionIds ? [...options.jobVersionIds] : null],
  );
  return result.rowCount ?? 0;
}

export async function replayDeadLetterPipelineTask(
  input: ReplayDeadLetterPipelineTaskInput,
  clientOrPool: pg.Pool | pg.PoolClient,
  options?: { context?: WorkspaceContext }
): Promise<ReplayDeadLetterPipelineTaskResult> {
  if (!input.taskId && !input.taskKey) {
    throw new Error("Provide taskId or taskKey to replay a dead-letter pipeline task.");
  }

  const isPool = (value: pg.Pool | pg.PoolClient): value is pg.Pool =>
    typeof (value as pg.Pool).connect === "function" && !("release" in value);
  const ownsClient = isPool(clientOrPool);
  const client = ownsClient ? await clientOrPool.connect() : clientOrPool;

  try {
    const ctx = options?.context ?? (await resolveWorkspaceContext(client as any));
    const maxAttempts = input.maxAttempts ? Math.max(1, Math.floor(input.maxAttempts)) : null;
    const { rows } = await (client as QueryClient).query<{ id: string }>(
      `
        UPDATE pipeline_tasks
        SET status = 'PENDING',
            available_at = NOW(),
            lease_id = NULL,
            lease_expires_at = NULL,
            heartbeat_at = NULL,
            claimed_by = NULL,
            attempt_count = CASE WHEN $4::boolean THEN 0 ELSE attempt_count END,
            max_attempts = COALESCE($5::int, max_attempts),
            last_error = NULL,
            dead_letter_reason = NULL,
            blocked_on = NULL,
            blocked_reason = NULL,
            repair_action = NULL,
            completed_at = NULL,
            updated_at = NOW()
        WHERE workspace_id = $1
          AND ($2::uuid IS NULL OR id = $2::uuid)
          AND ($3::text IS NULL OR task_key = $3)
          AND status = 'DEAD_LETTER'
        RETURNING id
      `,
      [
        ctx.workspaceId,
        input.taskId ?? null,
        input.taskKey ?? null,
        Boolean(input.resetAttempts),
        maxAttempts,
      ]
    );

    if (rows.length === 0) {
      return { taskId: input.taskId ?? input.taskKey ?? "", replayed: false };
    }

    return { taskId: rows[0].id, replayed: true };
  } finally {
    if (ownsClient && typeof (client as any).release === "function") {
      (client as any).release();
    }
  }
}

export interface ClaimPipelineTasksInput {
  taskType: string;
  limit?: number;
  leaseSeconds?: number;
  claimedBy?: string;
  jobVersionIds?: readonly string[];
  observationIds?: readonly string[];
}

export interface ClaimedPipelineTask {
  taskId: string;
  taskKey: string;
  taskType: string;
  payload: unknown;
  leaseId: string;
  leaseExpiresAt: string;
  attemptNumber: number;
  maxAttempts: number;
  /**
   * Earlier pickups of this task that only waited for a dependency (attempt row BLOCKED). They use no attempt: the dead
   * letter and the retry delay count `attemptNumber - waitedAttempts` (countedAttempts). Absent means none.
   */
  waitedAttempts?: number;
}

/**
 * Claims due tasks of one type. Parameters: $1 workspace, $2 task type, $3
 * limit, $4 lease seconds, $5 claimed_by, $6 job-version scope, $7 observation
 * scope. The archive exclusion uses keyed lookups so claim cost does not grow
 * with the number of archived jobs (see pipelineTaskTargetsArchivedJobSql).
 */
export const CLAIM_PIPELINE_TASKS_SQL = `
          WITH claimable AS (
            SELECT candidate.id
            FROM pipeline_tasks AS candidate
            WHERE candidate.workspace_id = $1
              AND candidate.task_type = $2
              AND (
                candidate.task_type = 'NORMALIZE_OBSERVATION'
                OR NOT ${pipelineTaskTargetsArchivedJobSql("candidate")}
              )
              AND (
                ($6::text[] IS NULL AND $7::text[] IS NULL)
                OR candidate.payload->>'job_version_id' = ANY($6::text[])
                OR candidate.payload->>'observation_id' = ANY($7::text[])
                OR ($6::text[] IS NOT NULL AND EXISTS (
                  SELECT 1
                  FROM raw_job_observations AS scoped_observation
                  WHERE scoped_observation.workspace_id = candidate.workspace_id
                    AND scoped_observation.id::text = candidate.payload->>'observation_id'
                    AND scoped_observation.job_version_id::text = ANY($6::text[])
                ))
                OR ($7::text[] IS NOT NULL AND EXISTS (
                  SELECT 1
                  FROM raw_job_observations AS scoped_child
                  WHERE scoped_child.workspace_id = candidate.workspace_id
                    AND scoped_child.id::text = candidate.payload->>'observation_id'
                    AND scoped_child.derived_from_observation_id::text = ANY($7::text[])
                ))
                OR ($7::text[] IS NOT NULL AND EXISTS (
                  SELECT 1
                  FROM raw_job_observations AS scoped_parent
                  WHERE scoped_parent.workspace_id = candidate.workspace_id
                    AND scoped_parent.id::text = ANY($7::text[])
                    AND scoped_parent.job_version_id::text = candidate.payload->>'job_version_id'
                ))
              )
              AND (
                (
                  candidate.status IN ('PENDING', 'RETRY_WAIT')
                  AND candidate.available_at <= NOW()
                )
                OR (
                  candidate.status = 'RUNNING'
                  AND candidate.lease_expires_at <= NOW()
                )
              )
            -- Due retries and expired leases go first: a task that already failed once
            -- must not starve behind an old PENDING backlog of the same type, or the
            -- retry-age SLO fails runs that are otherwise healthy. Retries stay bounded
            -- by max_attempts and their backoff (available_at), so PENDING work still runs.
            ORDER BY CASE WHEN candidate.status = 'PENDING' THEN 1 ELSE 0 END ASC,
                     candidate.available_at ASC, candidate.created_at ASC
            LIMIT $3
            FOR UPDATE SKIP LOCKED
          )
          UPDATE pipeline_tasks t
          SET status = 'RUNNING',
              lease_id = gen_random_uuid(),
              lease_expires_at = NOW() + make_interval(secs => $4::int),
              heartbeat_at = NOW(),
              claimed_by = $5,
              attempt_count = attempt_count + 1,
              last_error = CASE
                WHEN t.status = 'RUNNING' THEN COALESCE(t.last_error, 'Previous task lease expired before completion; reclaiming.')
                ELSE t.last_error
              END,
              updated_at = NOW()
          FROM claimable
          WHERE t.id = claimable.id
          RETURNING t.*,
            (SELECT COUNT(*)::int FROM pipeline_task_attempts waited
              WHERE waited.task_id = t.id AND waited.status = 'BLOCKED' AND waited.attempt_number < t.attempt_count) AS waited_attempts
        `;

export async function claimPipelineTasks(
  input: ClaimPipelineTasksInput,
  clientOrPool: pg.Pool | pg.PoolClient,
  options?: { context?: WorkspaceContext }
): Promise<ClaimedPipelineTask[]> {
  const isPool = (value: pg.Pool | pg.PoolClient): value is pg.Pool =>
    typeof (value as pg.Pool).connect === "function" && !("release" in value);
  const ownsClient = isPool(clientOrPool);
  const client = ownsClient ? await clientOrPool.connect() : clientOrPool;

  const limit = input.limit ?? 25;
  const leaseSeconds = input.leaseSeconds ?? 120;
  const claimedBy = input.claimedBy ?? `worker:${process.pid}`;

  try {
    const ctx = options?.context ?? (await resolveWorkspaceContext(client as any));
    await client.query("BEGIN");
    try {
      const { rows } = await (client as QueryClient).query<PipelineTaskRow & { waited_attempts?: number | null }>(
        CLAIM_PIPELINE_TASKS_SQL,
        [
          ctx.workspaceId,
          input.taskType,
          limit,
          leaseSeconds,
          claimedBy,
          input.jobVersionIds ? [...input.jobVersionIds] : null,
          input.observationIds ? [...input.observationIds] : null,
        ]
      );

      for (const row of rows) {
        await (client as QueryClient).query(
          `
            INSERT INTO pipeline_task_attempts (
              workspace_id,
              task_id,
              attempt_number,
              status,
              started_at
            )
            VALUES ($1, $2, $3, 'STARTED', NOW())
            ON CONFLICT (task_id, attempt_number)
            DO NOTHING
          `,
          [ctx.workspaceId, row.id, row.attempt_count]
        );
      }

      await client.query("COMMIT");

      return rows.map((row) => ({
        taskId: row.id,
        taskKey: row.task_key,
        taskType: row.task_type,
        payload: row.payload,
        leaseId: row.lease_id || crypto.randomUUID(),
        leaseExpiresAt: row.lease_expires_at || new Date(Date.now() + leaseSeconds * 1000).toISOString(),
        attemptNumber: row.attempt_count,
        maxAttempts: row.max_attempts,
        waitedAttempts: Number(row.waited_attempts ?? 0),
      }));
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    }
  } finally {
    if (ownsClient && typeof (client as any).release === "function") {
      (client as any).release();
    }
  }
}

export async function heartbeatPipelineTask(
  taskId: string,
  leaseId: string,
  clientOrPool: pg.Pool | pg.PoolClient,
  options?: { context?: WorkspaceContext; extendLeaseSeconds?: number }
): Promise<boolean> {
  const isPool = (value: pg.Pool | pg.PoolClient): value is pg.Pool =>
    typeof (value as pg.Pool).connect === "function" && !("release" in value);
  const ownsClient = isPool(clientOrPool);
  const client = ownsClient ? await clientOrPool.connect() : clientOrPool;

  try {
    const ctx = options?.context ?? (await resolveWorkspaceContext(client as any));
    const extendSeconds = options?.extendLeaseSeconds ?? 120;

    const res = await (client as QueryClient).query(
      `
        UPDATE pipeline_tasks
        SET heartbeat_at = NOW(),
            lease_expires_at = NOW() + make_interval(secs => $4::int),
            updated_at = NOW()
        WHERE workspace_id = $1
          AND id = $2
          AND status = 'RUNNING'
          AND lease_id = $3::uuid
      `,
      [ctx.workspaceId, taskId, leaseId, extendSeconds]
    );

    return (res.rowCount ?? 0) > 0;
  } finally {
    if (ownsClient && typeof (client as any).release === "function") {
      (client as any).release();
    }
  }
}

export async function completePipelineTask(
  task: ClaimedPipelineTask,
  clientOrPool: pg.Pool | pg.PoolClient,
  options?: { context?: WorkspaceContext; repairAction?: string }
): Promise<void> {
  await completePipelineTaskAndRun(task, clientOrPool, options);
}

export async function completePipelineTaskAndRun(
  task: ClaimedPipelineTask,
  clientOrPool: pg.Pool | pg.PoolClient,
  options?: {
    context?: WorkspaceContext;
    repairAction?: string;
    afterComplete?: (client: pg.PoolClient | pg.Pool) => Promise<void>;
  }
): Promise<void> {
  const isPool = (value: pg.Pool | pg.PoolClient): value is pg.Pool =>
    typeof (value as pg.Pool).connect === "function" && !("release" in value);
  const ownsClient = isPool(clientOrPool);
  const client = ownsClient ? await clientOrPool.connect() : clientOrPool;

  try {
    const ctx = options?.context ?? (await resolveWorkspaceContext(client as any));
    await client.query("BEGIN");
    try {
      await (client as QueryClient).query(
        `
          UPDATE pipeline_task_attempts
          SET status = 'COMPLETED',
              finished_at = NOW()
          WHERE workspace_id = $1
            AND task_id = $2
            AND attempt_number = $3
        `,
        [ctx.workspaceId, task.taskId, task.attemptNumber]
      );

      const updatedTask = await (client as QueryClient).query<{ id: string }>(
        `
          UPDATE pipeline_tasks
          SET status = 'COMPLETED',
              lease_id = NULL,
              lease_expires_at = NULL,
              heartbeat_at = NULL,
              claimed_by = NULL,
              last_error = NULL,
              blocked_on = NULL,
              blocked_reason = NULL,
              repair_action = $4,
              completed_at = NOW(),
              updated_at = NOW()
          WHERE workspace_id = $1
            AND id = $2
            AND status = 'RUNNING'
            AND lease_id = $3::uuid
          RETURNING id
        `,
        [ctx.workspaceId, task.taskId, task.leaseId, options?.repairAction ?? null]
      );
      if (updatedTask.rows.length === 0) {
        throw new Error(`Lost lease while completing pipeline task ${task.taskId}.`);
      }

      await options?.afterComplete?.(client);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    }
  } finally {
    if (ownsClient && typeof (client as any).release === "function") {
      (client as any).release();
    }
  }
}

export interface BlockPipelineTaskInput {
  blockedOn: string;
  reason: string;
  repairAction: string;
}

export async function blockPipelineTask(
  task: ClaimedPipelineTask,
  input: BlockPipelineTaskInput,
  clientOrPool: pg.Pool | pg.PoolClient,
  options?: { context?: WorkspaceContext }
): Promise<void> {
  const isPool = (value: pg.Pool | pg.PoolClient): value is pg.Pool =>
    typeof (value as pg.Pool).connect === "function" && !("release" in value);
  const ownsClient = isPool(clientOrPool);
  const client = ownsClient ? await clientOrPool.connect() : clientOrPool;

  try {
    const ctx = options?.context ?? (await resolveWorkspaceContext(client as any));
    await client.query("BEGIN");
    try {
      await (client as QueryClient).query(
        `
          UPDATE pipeline_task_attempts
          SET status = 'BLOCKED',
              finished_at = NOW(),
              error_message = $4
          WHERE workspace_id = $1
            AND task_id = $2
            AND attempt_number = $3
        `,
        [ctx.workspaceId, task.taskId, task.attemptNumber, input.reason]
      );

      const updatedTask = await (client as QueryClient).query<{ id: string }>(
        `
          UPDATE pipeline_tasks
          SET status = 'BLOCKED_DEPENDENCY',
              -- available_at is NOT NULL by schema contract. Blocked tasks are
              -- excluded by status, so retain a valid timestamp rather than
              -- turning dependency blocking into a database constraint error.
              available_at = NOW(),
              lease_id = NULL,
              lease_expires_at = NULL,
              heartbeat_at = NULL,
              claimed_by = NULL,
              last_error = $4,
              blocked_on = $5,
              blocked_reason = $4,
              repair_action = $6,
              completed_at = NULL,
              updated_at = NOW()
          WHERE workspace_id = $1
            AND id = $2
            AND status = 'RUNNING'
            AND lease_id = $3::uuid
          RETURNING id
        `,
        [
          ctx.workspaceId,
          task.taskId,
          task.leaseId,
          input.reason,
          input.blockedOn,
          input.repairAction,
        ]
      );
      if (updatedTask.rows.length === 0) {
        throw new Error(`Lost lease while blocking pipeline task ${task.taskId}.`);
      }

      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    }
  } finally {
    if (ownsClient && typeof (client as any).release === "function") {
      (client as any).release();
    }
  }
}

export async function failPipelineTask(
  task: ClaimedPipelineTask,
  errorMessage: string,
  clientOrPool: pg.Pool | pg.PoolClient,
  options?: { context?: WorkspaceContext; retryAt?: Date }
): Promise<void> {
  const isPool = (value: pg.Pool | pg.PoolClient): value is pg.Pool =>
    typeof (value as pg.Pool).connect === "function" && !("release" in value);
  const ownsClient = isPool(clientOrPool);
  const client = ownsClient ? await clientOrPool.connect() : clientOrPool;

  // First retry is immediate; later retries back off exponentially (30s, 60s, …)
  // and dead-letter only after the bounded max-attempt policy is exhausted.
  // Pickups that only waited for a dependency use no attempt (countedAttempts).
  const used = countedAttempts(task.attemptNumber, task.waitedAttempts);
  const delaySeconds = used <= 1
    ? 0
    : Math.min(3600, 30 * Math.pow(2, used - 2));
  const now = Date.now();
  const backoffAt = now + delaySeconds * 1000;
  const requestedRetryAt = options?.retryAt?.getTime();
  const availableAt = new Date(
    Number.isFinite(requestedRetryAt)
      ? Math.max(backoffAt, Math.min(requestedRetryAt as number, now + 3600 * 1000))
      : backoffAt,
  ).toISOString();

  try {
    const ctx = options?.context ?? (await resolveWorkspaceContext(client as any));
    await client.query("BEGIN");
    try {
      await (client as QueryClient).query(
        `
          UPDATE pipeline_task_attempts
          SET status = 'FAILED',
              finished_at = NOW(),
              error_message = $4
          WHERE workspace_id = $1
            AND task_id = $2
            AND attempt_number = $3
        `,
        [ctx.workspaceId, task.taskId, task.attemptNumber, errorMessage]
      );

      const deadLetter = used >= task.maxAttempts;
      const updatedTask = await (client as QueryClient).query<{ id: string }>(
        `
          UPDATE pipeline_tasks
          SET status = $4,
              available_at = COALESCE($5::timestamptz, available_at),
              lease_id = NULL,
              lease_expires_at = NULL,
              heartbeat_at = NULL,
              claimed_by = NULL,
              last_error = $6,
              dead_letter_reason = CASE WHEN $4 = 'DEAD_LETTER' THEN $6 ELSE dead_letter_reason END,
              blocked_on = NULL,
              blocked_reason = NULL,
              repair_action = NULL,
              completed_at = CASE WHEN $4 = 'DEAD_LETTER' THEN NOW() ELSE completed_at END,
              updated_at = NOW()
          WHERE workspace_id = $1
            AND id = $2
            AND status = 'RUNNING'
            AND lease_id = $3::uuid
          RETURNING id
        `,
        [
          ctx.workspaceId,
          task.taskId,
          task.leaseId,
          deadLetter ? "DEAD_LETTER" : "RETRY_WAIT",
          deadLetter ? null : availableAt,
          errorMessage,
        ]
      );
      if (updatedTask.rows.length === 0) {
        throw new Error(`Lost lease while failing pipeline task ${task.taskId}.`);
      }

      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    }
  } finally {
    if (ownsClient && typeof (client as any).release === "function") {
      (client as any).release();
    }
  }
}

/**
 * When a rate-limited task becomes claimable again: the provider's suggested delay (RetryInfo /
 * Retry-After) when known, at least 30 s, plus up to 30 s of jitter so deferred tasks do not all
 * return at once; capped at 15 minutes.
 */
export function rateLimitedRetryAt(retryAfterMs: number | null, now = Date.now(), random = Math.random): Date {
  const base = Math.max(30_000, Number.isFinite(retryAfterMs ?? NaN) ? (retryAfterMs as number) : 0);
  const jitter = Math.floor(Math.max(0, Math.min(1, random())) * 30_000);
  return new Date(now + Math.min(15 * 60_000, base + jitter));
}

/**
 * Reschedules a task whose model call failed only because of rate limiting (HTTP 429). The task
 * returns to RETRY_WAIT at `retryAt` and max_attempts grows by one, so the attempt this claim used
 * is not counted toward dead-lettering; the attempt row keeps the error with rate_limited=true.
 * It never dead-letters and never marks the job as a processing error.
 */
export async function deferPipelineTaskForRateLimit(
  task: ClaimedPipelineTask,
  reason: string,
  retryAt: Date,
  clientOrPool: pg.Pool | pg.PoolClient,
  options?: { context?: WorkspaceContext }
): Promise<void> {
  const isPool = (value: pg.Pool | pg.PoolClient): value is pg.Pool =>
    typeof (value as pg.Pool).connect === "function" && !("release" in value);
  const ownsClient = isPool(clientOrPool);
  const client = ownsClient ? await clientOrPool.connect() : clientOrPool;

  try {
    const ctx = options?.context ?? (await resolveWorkspaceContext(client as any));
    await client.query("BEGIN");
    try {
      const deferred = await client.query(
        `
          UPDATE pipeline_tasks
          SET status = 'RETRY_WAIT',
              available_at = $4::timestamptz,
              max_attempts = max_attempts + 1,
              lease_id = NULL,
              lease_expires_at = NULL,
              heartbeat_at = NULL,
              claimed_by = NULL,
              last_error = $5,
              updated_at = NOW()
          WHERE workspace_id = $1
            AND id = $2::uuid
            AND status = 'RUNNING'
            AND lease_id = $3::uuid
          RETURNING id
        `,
        [ctx.workspaceId, task.taskId, task.leaseId, retryAt.toISOString(), reason]
      );
      if (deferred.rows.length === 0) {
        throw new Error(`Lost lease while deferring rate-limited pipeline task ${task.taskId}.`);
      }
      await client.query(
        `
          UPDATE pipeline_task_attempts
          SET status = 'FAILED',
              finished_at = NOW(),
              error_message = $4,
              metadata = COALESCE(metadata, '{}'::jsonb)
                || jsonb_build_object('rate_limited', true, 'retry_at', $5::text)
          WHERE workspace_id = $1
            AND task_id = $2::uuid
            AND attempt_number = $3
        `,
        [ctx.workspaceId, task.taskId, task.attemptNumber, reason, retryAt.toISOString()]
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  } finally {
    if (ownsClient && typeof (client as any).release === "function") {
      (client as pg.PoolClient).release();
    }
  }
}

/** Release an unfinished lease after a worker cancellation without dead-lettering the task. */
export async function releasePipelineTaskForRetry(
  task: ClaimedPipelineTask,
  reason: string,
  clientOrPool: pg.Pool | pg.PoolClient,
  options?: { context?: WorkspaceContext }
): Promise<boolean> {
  const isPool = (value: pg.Pool | pg.PoolClient): value is pg.Pool =>
    typeof (value as pg.Pool).connect === "function" && !("release" in value);
  const ownsClient = isPool(clientOrPool);
  const client = ownsClient ? await clientOrPool.connect() : clientOrPool;

  try {
    const ctx = options?.context ?? (await resolveWorkspaceContext(client as any));
    await client.query("BEGIN");
    try {
      const released = await client.query(
        `
          UPDATE pipeline_tasks
          SET status = 'RETRY_WAIT',
              available_at = NOW(),
              lease_id = NULL,
              lease_expires_at = NULL,
              heartbeat_at = NULL,
              claimed_by = NULL,
              last_error = $4,
              updated_at = NOW()
          WHERE workspace_id = $1
            AND id = $2::uuid
            AND status = 'RUNNING'
            AND lease_id = $3::uuid
          RETURNING id
        `,
        [ctx.workspaceId, task.taskId, task.leaseId, reason]
      );

      if (released.rows.length > 0) {
        await client.query(
          `
            UPDATE pipeline_task_attempts
            SET status = 'FAILED',
                finished_at = NOW(),
                error_message = $3,
                metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('cancelled', true)
            WHERE workspace_id = $1
              AND task_id = $2::uuid
              AND attempt_number = $4
              AND status = 'STARTED'
          `,
          [ctx.workspaceId, task.taskId, reason, task.attemptNumber]
        );
      }

      await client.query("COMMIT");
      return released.rows.length > 0;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  } finally {
    if (ownsClient && typeof (client as any).release === "function") {
      (client as pg.PoolClient).release();
    }
  }
}
