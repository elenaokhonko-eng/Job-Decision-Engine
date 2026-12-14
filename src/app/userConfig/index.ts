/** Wiring of the user config: the authoring-file schema and the checker (scripts/check_user_config.ts). */
export {
  checkUserConfigDocument,
  checkUserConfigText,
  describeIssue,
  loadCatalogues,
  runUserConfigCheck,
  type CheckIo,
  type CheckResult,
} from "./check.js";
export {
  MODEL_ROUTE_KEYS,
  USER_CONFIG_VERSION,
  buildUserConfigSchema,
  crossSectionProblems,
  crossSectionWarnings,
  OPAQUE_SECTION_SCHEMAS,
  findForbiddenKeyPaths,
  findStrippedKeys,
  type Stage3Section,
  type UserConfig,
  type UserConfigCatalogues,
} from "./schema.js";
export {
  STAGE3_FIELD_EFFECT,
  STAGE3_LEAF_EFFECT,
  joinStage3,
  splitStage3,
  type Stage3GatePayload,
  type Stage3RankingPayload,
} from "./stage3Split.js";
export {
  DROP_REASONS,
  LEGACY_DISPOSITION,
  convertLegacySources,
  formatReport,
  getPath,
  type ConversionReport,
  type ConversionResult,
  type DispositionEntry,
  type LegacySources,
} from "./convert.js";
export { checkOutputPath, parseConvertArgs, runConvert } from "./convertCommand.js";
