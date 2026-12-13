/** Pure rules of the repair of ranking evidence that has no score (src/modules/catalog/handlers/rankingEvidence.ts). */

export const DEFAULT_EVIDENCE_REPAIR_MAX = 100;
export const MAX_EVIDENCE_REPAIR_MAX = 5000;

export class EvidenceRepairInputError extends Error {}

/** `--max`: a whole number from 1 to MAX_EVIDENCE_REPAIR_MAX; absent means the default. The rejected text is not echoed. */
export function parseEvidenceRepairMax(value: string | null): number {
  if (value === null) return DEFAULT_EVIDENCE_REPAIR_MAX;
  if (!/^[1-9][0-9]{0,5}$/.test(value) || Number(value) > MAX_EVIDENCE_REPAIR_MAX) {
    throw new EvidenceRepairInputError(`--max must be a whole number from 1 to ${MAX_EVIDENCE_REPAIR_MAX}.`);
  }
  return Number(value);
}

/** The conditions of --apply that need no database: the caller's environment switch and a typed workspace id. */
export function assertEvidenceClearRequested(request: {
  apply: boolean;
  allowedSwitch: string | undefined;
  confirmedWorkspaceId: string | null;
}): void {
  if (!request.apply) return;
  if (request.allowedSwitch !== "true") {
    throw new EvidenceRepairInputError(
      "Refusing to apply: set RANKING_EVIDENCE_CLEAR_ALLOWED=true in the environment of this run, not in a file, after the owner approves the dry-run output.",
    );
  }
  if (!request.confirmedWorkspaceId) {
    throw new EvidenceRepairInputError("Refusing to apply: --confirm-workspace=<workspace uuid> is required.");
  }
}

/** Counts by processing state, in state order, for the dry-run output. */
export function countByState(rows: ReadonlyArray<{ processingState: string | null }>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of rows) {
    const key = row.processingState ?? "NULL";
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}

/** The first 8 characters of a job id: enough to find it, not a full identifier. */
export function idPrefix(id: string): string {
  return id.slice(0, 8);
}
