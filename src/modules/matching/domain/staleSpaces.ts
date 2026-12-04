/**
 * Stale embedding spaces. The run preflight needs exactly one active non-fallback space; a second one is left over when
 * the configured primary changed and nothing retired the earlier one. A space is stale when it is active, not a fallback,
 * not the configured primary, holds no vector at all and has no open embedding batch. Pure: no database, clock or environment.
 */
export interface SpaceSpecification {
  readonly provider: string;
  readonly model: string;
  readonly dimensions: number;
}

/** The configured primary as the run preflight compares it (src/app/productionRun/databaseReads.ts). */
export interface PrimarySpecification extends SpaceSpecification {
  readonly normalization: string;
  readonly distanceMetric: string;
}

export interface SpaceFacts extends PrimarySpecification {
  readonly id: string;
  readonly isFallback: boolean;
  readonly active: boolean;
  readonly publishedVectors: number;
  readonly rawVectors: number;
  /** Batches of the space in a state that is not final (PENDING or RUNNING): a run may be about to write into it. */
  readonly openBatches: number;
}

export type SpaceRole = "primary" | "stale" | "kept" | "blocked";

export interface SpaceReportRow extends SpaceFacts {
  readonly role: SpaceRole;
  /** Why a kept or blocked active non-fallback space is not deactivated. */
  readonly reason: string | null;
}

/** Which configured primary the plan used and what the database holds for it, so a stale environment is visible. */
export interface ConfiguredPrimaryReport extends PrimarySpecification {
  readonly spaceId: string | null;
  readonly publishedVectors: number | null;
}

export interface DeactivationPlan {
  readonly primarySpaceId: string | null;
  readonly configuredPrimary: ConfiguredPrimaryReport;
  /** Set when nothing may be deactivated. */
  readonly refusedReason: string | null;
  readonly staleSpaceIds: readonly string[];
  /** The active non-fallback spaces (what the run preflight counts). */
  readonly activeNonFallback: readonly SpaceReportRow[];
}

const sameText = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function isConfiguredPrimary(space: SpaceFacts, primary: PrimarySpecification): boolean {
  return sameText(space.provider, primary.provider) && space.model === primary.model && space.dimensions === primary.dimensions &&
    space.normalization === primary.normalization && space.distanceMetric === primary.distanceMetric;
}

export function planStaleSpaceDeactivation(spaces: readonly SpaceFacts[], primary: PrimarySpecification): DeactivationPlan {
  const activeNonFallback = spaces.filter((space) => space.active && !space.isFallback);
  const primaries = activeNonFallback.filter((space) => isConfiguredPrimary(space, primary));
  const configured = (spaceId: string | null, publishedVectors: number | null): ConfiguredPrimaryReport => ({ ...primary, spaceId, publishedVectors });
  const refuse = (reason: string, found: SpaceFacts | null): DeactivationPlan => ({
    primarySpaceId: null,
    configuredPrimary: configured(found?.id ?? null, found?.publishedVectors ?? null),
    refusedReason: reason,
    staleSpaceIds: [],
    activeNonFallback: activeNonFallback.map((space) => ({ ...space, role: "kept", reason: "nothing is deactivated while the plan is refused" })),
  });
  if (primaries.length === 0) return refuse("the configured primary embedding space does not exist or is not active in this workspace.", null);
  if (primaries.length > 1) return refuse("more than one active space matches the configured primary, so the primary cannot be told apart.", null);
  const main = primaries[0]!;
  if (main.publishedVectors === 0) return refuse("the configured primary embedding space holds no published vector, so the configuration is not evidenced by data.", main);
  const rows = activeNonFallback.map((space): SpaceReportRow => {
    if (space.id === main.id) return { ...space, role: "primary", reason: null };
    if (space.publishedVectors > 0) return { ...space, role: "kept", reason: "holds published vectors" };
    if (space.rawVectors > 0) return { ...space, role: "kept", reason: "holds vectors that are not published" };
    if (space.openBatches > 0) return { ...space, role: "blocked", reason: "has an embedding batch that is PENDING or RUNNING" };
    return { ...space, role: "stale", reason: null };
  });
  return {
    primarySpaceId: main.id,
    configuredPrimary: configured(main.id, main.publishedVectors),
    refusedReason: null,
    staleSpaceIds: rows.filter((row) => row.role === "stale").map((row) => row.id).sort(),
    activeNonFallback: rows,
  };
}

export interface ApplyRequest {
  readonly apply: boolean;
  /** The value of EMBEDDING_SPACE_DEACTIVATE_ALLOWED, as the caller's real process environment holds it. */
  readonly allowedSwitch: string | undefined;
  /** The workspace id typed after --confirm-workspace, if any. */
  readonly confirmedWorkspaceId: string | null;
}

/**
 * The conditions of --apply that need no database: the environment switch and a typed workspace id. A dry run needs none.
 * Throws with a message that holds no connection detail.
 */
export function assertApplyRequested(request: ApplyRequest): void {
  if (!request.apply) return;
  if (request.allowedSwitch !== "true") {
    throw new Error("Refusing to apply: set EMBEDDING_SPACE_DEACTIVATE_ALLOWED=true in the environment of this run, not in a file, after the owner approves the dry-run output.");
  }
  if (!request.confirmedWorkspaceId) {
    throw new Error("Refusing to apply: --confirm-workspace=<workspace uuid> is required.");
  }
}

/** The typed workspace id, when there is one, must equal the workspace the connected database resolves to. */
export function assertWorkspaceConfirmed(confirmedWorkspaceId: string | null, resolvedWorkspaceId: string): void {
  if (confirmedWorkspaceId !== null && confirmedWorkspaceId.toLowerCase() !== resolvedWorkspaceId.toLowerCase()) {
    throw new Error("Refusing to run: --confirm-workspace must equal the resolved workspace id.");
  }
}
