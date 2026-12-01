import {
  deleteEndedRematchWaits,
  insertNewRematchWaits,
  selectAwaitingRematch,
  type DecisionQueryable,
} from "../../../platform/persistence/decision/index.js";

/**
 * Keeps the start of every wait for a re-match: records jobs that began to wait and clears jobs that no longer do.
 * The decider calls it for the jobs it decided, and the worker for the whole workspace when a pass starts and ends.
 * Without ids it covers the whole workspace.
 */
export async function syncRematchWaits(
  db: DecisionQueryable,
  workspaceId: string,
  canonicalJobIds?: readonly string[],
): Promise<void> {
  if (canonicalJobIds && canonicalJobIds.length === 0) return;
  await deleteEndedRematchWaits(db, workspaceId, canonicalJobIds ?? null);
  await insertNewRematchWaits(db, workspaceId, canonicalJobIds ?? null);
}

export interface AwaitingRematchMark {
  awaiting_rematch: boolean;
  /** When the job began to wait; null when it is not waiting or no start is recorded yet. */
  awaiting_rematch_since: string | null;
}

/** Adds the waiting mark to rows that list jobs, so every list says which of them wait for a re-match. */
export async function markAwaitingRematch<T extends { canonical_job_id: string }>(
  db: DecisionQueryable,
  workspaceId: string,
  rows: readonly T[],
): Promise<Array<T & AwaitingRematchMark>> {
  if (rows.length === 0) return [];
  const waiting = new Map((await selectAwaitingRematch(db, workspaceId, rows.map((row) => row.canonical_job_id)))
    .map((row) => [row.canonical_job_id, row.waiting_since]));
  return rows.map((row) => {
    const since = waiting.get(row.canonical_job_id);
    return {
      ...row,
      awaiting_rematch: waiting.has(row.canonical_job_id),
      awaiting_rematch_since: since ? new Date(since).toISOString() : null,
    };
  });
}
