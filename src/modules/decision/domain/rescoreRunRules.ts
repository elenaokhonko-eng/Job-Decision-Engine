/**
 * Stop rules of a one-off re-score run (src/app/productionRun/), as used for the rehearsal of 29 November 2026.
 * Pure: states in, reasons out. Ids and counts only.
 */

/** What is read from the database before the first pass and after every pass. */
export interface RescoreState {
  readonly deadLetterIds: readonly string[];
  readonly processingError: number;
  /** Saved or rated-yes jobs whose latest gate decision is a hard reject. */
  readonly protectedRejected: readonly string[];
  /** Saved or rated-yes jobs whose latest gate decision is PASS. */
  readonly protectedPassing: readonly string[];
  readonly scored: readonly string[];
  readonly withoutScoreRejected: readonly string[];
  /** Total of each must-be-zero check. */
  readonly zero: Readonly<Record<string, number>>;
  readonly staleByStage: Readonly<Record<string, number>>;
  readonly waitingByState: Readonly<Record<string, number>>;
  /** Open tasks (pending, running, retry wait) by type. */
  readonly pending: Readonly<Record<string, number>>;
  /** Attempts of provider-backed tasks since this invocation started. */
  readonly providerAttempts: { readonly total: number; readonly failed: number };
}

/** Reported, never a stop (owner decision for the rehearsal). */
export const ZERO_CHECKS_NOT_STOPPING: readonly string[] = ["terminal_outcome_conflict"];

export const PROVIDER_FAILURES_MINIMUM = 3;
export const PROVIDER_FAILURE_SHARE_LIMIT = 0.05;

/**
 * Reasons to stop, comparing the state now with the state before the run (`base`) and before the last pass (`prev`).
 * `allowedRejects` are the saved or rated-yes jobs the owner accepts as newly rejected or no longer passing.
 */
export function stopReasons(
  base: RescoreState,
  prev: RescoreState,
  now: RescoreState,
  allowedRejects: ReadonlySet<string>,
): string[] {
  const reasons: string[] = [];
  const oldDead = new Set(base.deadLetterIds);
  const newDead = now.deadLetterIds.filter((id) => !oldDead.has(id));
  if (newDead.length) reasons.push(`new dead letter(s): ${newDead.length}, first ${newDead[0]}`);
  if (now.processingError > base.processingError) reasons.push(`PROCESSING_ERROR jobs rose: ${base.processingError} to ${now.processingError}`);
  const oldRejected = new Set(base.protectedRejected);
  const rejected = now.protectedRejected.filter((id) => !oldRejected.has(id) && !allowedRejects.has(id));
  if (rejected.length) reasons.push(`saved or rated-yes job(s) newly rejected without approval: ${rejected.join(",")}`);
  // A saved or rated-yes job that was PASS and no longer is (NEEDS_VERIFICATION or HARD_REJECT) stops the run unless the owner allowed it.
  // A newly rejected job is already reported above.
  const stillPassing = new Set(now.protectedPassing);
  const alreadyReported = new Set(rejected);
  const leftPass = base.protectedPassing.filter((id) => !stillPassing.has(id) && !allowedRejects.has(id) && !alreadyReported.has(id));
  if (leftPass.length) reasons.push(`saved or rated-yes job(s) left PASS without approval: ${leftPass.join(",")}`);
  const scored = new Set(now.scored);
  const exempt = new Set(now.withoutScoreRejected);
  const lost = prev.scored.filter((id) => !scored.has(id) && !exempt.has(id));
  if (lost.length) reasons.push(`requirement score lost without a hard reject: ${lost.length}, first ${lost[0]}`);
  for (const [check, total] of Object.entries(now.zero)) {
    if (!ZERO_CHECKS_NOT_STOPPING.includes(check) && base.zero[check] === 0 && total > 0) {
      reasons.push(`zero check ${check} went from 0 to ${total}`);
    }
  }
  const { total, failed } = now.providerAttempts;
  if (failed >= PROVIDER_FAILURES_MINIMUM && failed / Math.max(total, 1) > PROVIDER_FAILURE_SHARE_LIMIT) {
    reasons.push(`provider-backed task failures ${failed} of ${total} (over ${PROVIDER_FAILURE_SHARE_LIMIT * 100} percent)`);
  }
  return reasons;
}

/** The exit code with which the worker's network guard ends the process. */
export const NETWORK_BLOCKED_EXIT_CODE = 97;

export function workerStopReasons(worker: { readonly exitCode: number | null; readonly summaryPrinted: boolean }): string[] {
  const reasons: string[] = [];
  if (worker.exitCode === NETWORK_BLOCKED_EXIT_CODE) reasons.push("a request other than the embedding request was blocked");
  if (!worker.summaryPrinted) reasons.push(`the worker printed no summary (exit ${worker.exitCode ?? "none, it was ended"})`);
  return reasons;
}

export interface PassProgress {
  readonly signature: string;
  /** Passes in a row that left the signature unchanged. */
  readonly unchanged: number;
}

export const NO_PROGRESS_YET: PassProgress = { signature: "", unchanged: 0 };

export type ProgressVerdict = "CONTINUE" | "DRAINED" | "UNCHANGED";

/** What one pass did, from the worker's summary. */
export interface PassWork {
  readonly claimed: number;
  readonly completed: number;
  readonly failed: number;
  readonly deadLettered: number;
  readonly blocked: number;
}

/**
 * Only waits are left: the counts are unchanged for 2 passes, nothing of the run's stages is pending, and every task the
 * last pass claimed went back to waiting (none completed, failed or dead-lettered). The run then reads what those tasks
 * wait for: if it is job content only, the run is drained, with those jobs waiting on content (owner, 6 Dec).
 */
export function onlyWaitsLeft(progress: PassProgress, state: RescoreState, work: PassWork, taskTypes: readonly string[]): boolean {
  return progress.unchanged >= 2 && work.claimed > 1 && work.completed === 0 && work.failed === 0 && work.deadLettered === 0
    && work.blocked === work.claimed && taskTypes.every((type) => (state.pending[type] ?? 0) === 0);
}

/**
 * DRAINED: counts unchanged for 2 passes and at most one task claimed. UNCHANGED (a stop): counts unchanged for 3
 * passes while tasks are still claimed.
 */
export function passProgress(
  before: PassProgress,
  state: RescoreState,
  claimed: number,
  taskTypes: readonly string[],
): { readonly progress: PassProgress; readonly verdict: ProgressVerdict } {
  const signature = JSON.stringify([state.staleByStage, state.waitingByState, taskTypes.map((type) => state.pending[type] ?? 0)]);
  const unchanged = signature === before.signature ? before.unchanged + 1 : 0;
  const verdict = unchanged >= 2 && claimed <= 1 ? "DRAINED" : unchanged >= 3 ? "UNCHANGED" : "CONTINUE";
  return { progress: { signature, unchanged }, verdict };
}
