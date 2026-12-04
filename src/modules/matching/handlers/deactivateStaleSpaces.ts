import {
  deactivateEmbeddingSpaces,
  lockActiveEmbeddingSpaces,
  selectEmbeddingSpaces,
  setApplyTimeouts,
  type MatchingQueryable,
} from "../../../platform/persistence/matching/index.js";
import {
  planStaleSpaceDeactivation,
  type ConfiguredPrimaryReport,
  type DeactivationPlan,
  type PrimarySpecification,
  type SpaceReportRow,
} from "../domain/staleSpaces.js";

export interface EmbeddingSpaceReport {
  /** The configured primary the plan used (from the operator's environment) and its published vectors in the database. */
  readonly configuredPrimary: ConfiguredPrimaryReport;
  readonly activeNonFallbackCount: number;
  readonly activeNonFallback: readonly SpaceReportRow[];
  readonly refusedReason: string | null;
  /** The spaces a dry run would deactivate, or an apply did. */
  readonly staleSpaceIds: readonly string[];
}

export interface DeactivationReport {
  readonly dryRun: boolean;
  readonly before: EmbeddingSpaceReport;
  readonly deactivatedSpaceIds: readonly string[];
  /** Set on apply only. */
  readonly after: EmbeddingSpaceReport | null;
}

export interface ApplyLimits {
  readonly lockTimeoutMs: number;
  readonly statementTimeoutMs: number;
}

export const DEFAULT_APPLY_LIMITS: ApplyLimits = { lockTimeoutMs: 5_000, statementTimeoutMs: 60_000 };

const report = (plan: DeactivationPlan): EmbeddingSpaceReport => ({
  configuredPrimary: plan.configuredPrimary,
  activeNonFallbackCount: plan.activeNonFallback.length,
  activeNonFallback: plan.activeNonFallback,
  refusedReason: plan.refusedReason,
  staleSpaceIds: plan.staleSpaceIds,
});

/** Read only: what the workspace holds and what an apply would deactivate. Takes no lock, so it runs in a read only session. */
export async function reportStaleEmbeddingSpaces(
  db: MatchingQueryable,
  workspaceId: string,
  primary: PrimarySpecification,
): Promise<DeactivationReport> {
  const plan = planStaleSpaceDeactivation(await selectEmbeddingSpaces(db, workspaceId), primary);
  return { dryRun: true, before: report(plan), deactivatedSpaceIds: [], after: null };
}

/**
 * Sets active = FALSE on the stale spaces and on nothing else. Call it inside one transaction that the caller commits
 * only when this function returns; it throws, and the caller rolls back, if the plan is refused or the picture afterwards
 * is not exactly "the stale spaces are inactive, everything else is as before". Never deletes a row.
 * The transaction waits at most `limits.lockTimeoutMs` for the lock and then refuses.
 */
export async function deactivateStaleEmbeddingSpaces(
  db: MatchingQueryable,
  workspaceId: string,
  primary: PrimarySpecification,
  limits: ApplyLimits = DEFAULT_APPLY_LIMITS,
): Promise<DeactivationReport> {
  try {
    await setApplyTimeouts(db, limits.lockTimeoutMs, limits.statementTimeoutMs);
    await lockActiveEmbeddingSpaces(db, workspaceId);
  } catch (error) {
    // 55P03 lock_not_available, 57014 query_canceled (statement timeout): a clean refusal, nothing was written.
    const code = (error as { code?: unknown }).code;
    if (code === "55P03" || code === "57014") {
      throw new Error(`Refusing to apply: the embedding spaces are locked by another session (waited ${limits.lockTimeoutMs} ms); nothing was written. Try again when no embedding run is active.`);
    }
    throw error;
  }
  const beforeSpaces = await selectEmbeddingSpaces(db, workspaceId);
  const plan = planStaleSpaceDeactivation(beforeSpaces, primary);
  if (plan.refusedReason || plan.primarySpaceId === null) {
    throw new Error(`Refusing to deactivate embedding spaces: ${plan.refusedReason}`);
  }
  const changed = await deactivateEmbeddingSpaces(db, workspaceId, plan.staleSpaceIds, plan.primarySpaceId);
  if (changed.join() !== [...plan.staleSpaceIds].join()) {
    throw new Error("Refusing to commit: the spaces changed do not equal the planned stale spaces.");
  }
  const afterSpaces = await selectEmbeddingSpaces(db, workspaceId);
  const expected = beforeSpaces.map((space) => (changed.includes(space.id) ? { ...space, active: false } : space));
  if (JSON.stringify(afterSpaces) !== JSON.stringify(expected)) {
    throw new Error("Refusing to commit: a space other than the stale ones changed.");
  }
  const afterPlan = planStaleSpaceDeactivation(afterSpaces, primary);
  if (afterPlan.refusedReason || afterPlan.staleSpaceIds.length > 0) {
    throw new Error("Refusing to commit: the workspace is not left with the configured primary as its only space to read.");
  }
  return { dryRun: false, before: report(plan), deactivatedSpaceIds: changed, after: report(afterPlan) };
}
