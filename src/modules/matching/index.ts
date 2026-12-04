/** Public file of the matching module: the only file other code may import. */
export {
  assertApplyRequested,
  assertWorkspaceConfirmed,
  isConfiguredPrimary,
  planStaleSpaceDeactivation,
  type ApplyRequest,
  type DeactivationPlan,
  type ConfiguredPrimaryReport,
  type PrimarySpecification,
  type SpaceFacts,
  type SpaceReportRow,
  type SpaceSpecification,
} from "./domain/staleSpaces.js";
export {
  DEFAULT_APPLY_LIMITS,
  deactivateStaleEmbeddingSpaces,
  reportStaleEmbeddingSpaces,
  type ApplyLimits,
  type DeactivationReport,
  type EmbeddingSpaceReport,
} from "./handlers/deactivateStaleSpaces.js";
