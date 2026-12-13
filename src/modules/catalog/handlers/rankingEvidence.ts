import {
  clearUnscoredEvidence,
  selectUnscoredEvidenceJobs,
  type CatalogQueryable,
} from "../../../platform/persistence/catalog/index.js";
import { countByState, idPrefix } from "../domain/rankingEvidence.js";

export interface EvidenceRepairReport {
  /** Every job the repair could change, however many `max` allows. */
  readonly totalCandidates: number;
  /** The jobs this run takes (at most `max`). */
  readonly selected: number;
  readonly byState: Readonly<Record<string, number>>;
  /** Eight-character id prefixes of the selected jobs. */
  readonly idPrefixes: readonly string[];
}

export interface EvidenceRepairInput {
  readonly workspaceId: string;
  /** deciderReachableSql("c"): the jobs the decider can reach are left to its re-decision. Composed from code by the caller. */
  readonly reachableSql: string;
  readonly max: number;
}

function describe(total: number, rows: ReadonlyArray<{ canonicalJobId: string; processingState: string | null }>): EvidenceRepairReport {
  return {
    totalCandidates: total,
    selected: rows.length,
    byState: countByState(rows),
    idPrefixes: rows.map((row) => idPrefix(row.canonicalJobId)),
  };
}

/** Read only: what a run would clear. */
export async function reportUnscoredRankingEvidence(db: CatalogQueryable, input: EvidenceRepairInput): Promise<EvidenceRepairReport> {
  const { total, rows } = await selectUnscoredEvidenceJobs(db, { workspaceId: input.workspaceId, reachableSql: input.reachableSql, limit: input.max });
  return describe(total, rows);
}

/**
 * Clears the four ranking-evidence columns of up to `max` live jobs that hold evidence without an adjusted score and that the
 * decider can never reach (so its own clear, which runs when it re-decides a job, never runs for them). Score, outcome,
 * eligibility, state and decisions are not touched. The caller runs it inside one transaction and commits when it returns.
 */
export async function clearUnscoredRankingEvidence(
  db: CatalogQueryable,
  input: EvidenceRepairInput,
): Promise<EvidenceRepairReport & { readonly cleared: number }> {
  const { total, rows } = await selectUnscoredEvidenceJobs(db, { workspaceId: input.workspaceId, reachableSql: input.reachableSql, limit: input.max });
  const cleared = await clearUnscoredEvidence(db, {
    workspaceId: input.workspaceId,
    reachableSql: input.reachableSql,
    ids: rows.map((row) => row.canonicalJobId),
  });
  if (cleared.length !== rows.length) {
    throw new Error("Refusing: the number of jobs cleared differs from the number selected; nothing is committed.");
  }
  return { ...describe(total, rows), cleared: cleared.length };
}
