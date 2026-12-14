/**
 * `pipeline_tasks.repair_action` codes of a stage task that completes WITHOUT a stage result by design.
 *
 * A COMPLETED task with no repair_action and no result row is a lost result (`task_completed_without_result`, and for a
 * DECIDE task the reopen rule in `enqueuePipelineTask`). A task that has nothing to do for its job records why in
 * repair_action, so a designed no-op and a lost result can be told apart. Pure constants: no database, no clock.
 */

/** A DECIDE task that completed without stamping a decision for the version; the suffix names why. */
export const DECISION_NOT_STAMPABLE_PREFIX = "DECISION_NOT_STAMPABLE:";

export type DecisionNotStampableReason =
  /** The job is still before lane routing (RAW_STAGED, PREQUALIFIED); the decider is downstream of routing. */
  | "PRE_ROUTING_STATE"
  /** A terminal job whose version already has a decision, and the task is not a decider-version reassessment. */
  | "TERMINAL_HAS_DECISION"
  /** The version has no complete description or no source content, so the decider cannot select it. */
  | "AWAITING_CONTENT_NOT_DECIDABLE"
  /** The job needs a current completed match run to be decided and has none (for example UNMATCHED without a match run). */
  | "NO_CURRENT_MATCH_RUN"
  /** The job was removed by the user (MANUALLY_REMOVED) before or while the task ran. */
  | "JOB_REMOVED"
  /** The job was archived between the claim and the decider run. */
  | "JOB_ARCHIVED";

export function decisionNotStampable(reason: DecisionNotStampableReason): string {
  return `${DECISION_NOT_STAMPABLE_PREFIX}${reason}`;
}

/**
 * A gate-version refresh (ENSURE_CURRENT) whose job version was superseded by a newer one before it ran. Nothing is written or
 * cleared; the seed keeps the newer version's gate version current. Not an error and not a forced re-route.
 */
export const GATE_REFRESH_SUPERSEDED_VERSION = "SUPERSEDED_BY_NEWER_JOB_VERSION";

/** A MATCH task that has no match to perform for the job's state; the suffix is that state or reason. */
export const MATCH_NOT_APPLICABLE_PREFIX = "MATCH_NOT_APPLICABLE:";

export function matchNotApplicable(stateOrReason: string): string {
  return `${MATCH_NOT_APPLICABLE_PREFIX}${stateOrReason}`;
}


/** A RECHECK_AVAILABILITY task whose link (or a redirect of it) is never requested: no read, no event, by design. */
export const RECHECK_LINK_NOT_READ = "RECHECK_LINK_NOT_READ";

/**
 * Recorded closures of a `BLOCKED_DEPENDENCY` task that the post-drain check `blocked_task_on_decided_job` counts and nothing
 * else would ever close (src/tasks/blockedTaskClosure.ts, scripts/close_stale_blocked_tasks.ts). Each is a deliberate no-op,
 * not a discharged result. The first three codes below are REOPENABLE (REOPENABLE_NO_OP_REPAIR_ACTIONS in
 * src/tasks/pipelineTasks.ts): when the same task key is needed again, `enqueuePipelineTask` and the seeds reopen the closed
 * row as PENDING, and the reopen keeps the closure's `CLOSED_BY ...` note in `last_error` as `REOPENED_AFTER_CLOSURE: ...`.
 * `JOB_MANUALLY_REMOVED` is the exception: it is never reopened.
 */
/** A stage task waiting for posting content on a job version the job has since replaced: it can never run. */
export const SUPERSEDED_BY_REPLACED_VERSION = "SUPERSEDED_BY_REPLACED_VERSION";
/** A fetch task of a job that was decided from other content: the fetch is no longer needed. Nothing is requested. */
export const FETCH_NOT_NEEDED_JOB_DECIDED = "FETCH_NOT_NEEDED_JOB_DECIDED";
/** A stage task waiting for posting content on the job's current version, though the job has a current decision that needs no match. */
export const CONTENT_WAIT_ON_DECIDED_JOB = "CONTENT_WAIT_ON_DECIDED_JOB";
/**
 * An open task (PENDING, RETRY_WAIT or BLOCKED_DEPENDENCY) of a job the owner removed through DELETE /api/v2/jobs/:id, closed in the
 * same transaction as the removal, or later by the closure group of the same name. UNLIKE the three codes above it is NOT
 * reopenable: a removal is the owner's decision, so `enqueuePipelineTask` and the seeds leave the closed row alone.
 */
export const JOB_MANUALLY_REMOVED = "JOB_MANUALLY_REMOVED";

/**
 * The repair_action values under which a COMPLETED stage task legitimately has no result row. The completed-without-result check
 * trusts only these (prefix match): a misspelled or arbitrary repair_action cannot hide a lost result.
 */
export const DESIGNED_COMPLETION_REPAIR_ACTION_PREFIXES: readonly string[] = [
  DECISION_NOT_STAMPABLE_PREFIX,
  MATCH_NOT_APPLICABLE_PREFIX,
  "SUPERSEDED_BY_GATE_OUTCOME",
  GATE_REFRESH_SUPERSEDED_VERSION,
  "OUTCOME_CONFLICT_ON_TERMINAL_JOB",
  "SKIPPED_ARCHIVED_JOB",
  RECHECK_LINK_NOT_READ,
  SUPERSEDED_BY_REPLACED_VERSION,
  FETCH_NOT_NEEDED_JOB_DECIDED,
  CONTENT_WAIT_ON_DECIDED_JOB,
  JOB_MANUALLY_REMOVED,
  // Reconciled as satisfied or superseded by pipelineTaskCurrentness.
  "RECONCILED_",
];
