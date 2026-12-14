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
  type UserConfig,
  type UserConfigCatalogues,
} from "./schema.js";
