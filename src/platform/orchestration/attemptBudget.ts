/**
 * The attempt budget of a pipeline task.
 *
 * Every claim adds one to `attempt_count` and starts an attempt row. A claim that only finds the task must wait for a
 * dependency ends with that attempt row marked BLOCKED (blockPipelineTask). Such a pickup is a wait, not a try: it counts
 * toward neither the dead letter nor the retry delay, nor the production run's attempts-left warning. Only pickups that
 * were not waits use the budget (`max_attempts`).
 *
 * `attempt_count` itself is unchanged: it still numbers the attempt rows, so the attempt history stays complete.
 */

/** Attempts used: pickups minus the pickups that only waited. Never below 1 for a claimed task, never below 0 otherwise. */
export function countedAttempts(attemptCount: number, waitedAttempts: number | null | undefined, claimed = true): number {
  const used = attemptCount - Math.max(0, waitedAttempts ?? 0);
  return Math.max(claimed ? 1 : 0, used);
}

/** Attempts left before the budget is spent: `max_attempts` minus the attempts used. */
export function attemptsLeftInBudget(task: {
  readonly attempt_count: number;
  readonly max_attempts: number;
  readonly waited_attempts?: number | null;
}): number {
  return task.max_attempts - countedAttempts(task.attempt_count, task.waited_attempts, false);
}
