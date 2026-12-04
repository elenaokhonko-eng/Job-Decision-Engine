/** Public file of the matching module: the only file other code may import. */
export {
  assertApplyRequested,
  assertWorkspaceConfirmed,
  isConfiguredPrimary,
  planStaleSpaceDeactivation,
  type ApplyRequest,
  type DeactivationPlan,
  type SpaceFacts,
  type SpaceReportRow,
  type SpaceSpecification,
} from "./domain/staleSpaces.js";
export {
  deactivateStaleEmbeddingSpaces,
  reportStaleEmbeddingSpaces,
  type DeactivationReport,
  type EmbeddingSpaceReport,
} from "./handlers/deactivateStaleSpaces.js";
