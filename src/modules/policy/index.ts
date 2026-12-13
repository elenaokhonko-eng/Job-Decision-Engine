/** Public file of the policy module: the only file other code may import. */
export {
  CatalogueMetaSchema,
  IsoCountryCatalogueSchema,
  M49CatalogueSchema,
  RejectRuleCatalogueSchema,
  WORLD_REGION,
  buildLocationReference,
  unknownMembers,
  type CatalogueMeta,
  type IsoCountryCatalogue,
  type LocationReference,
  type M49Catalogue,
  type RejectRuleCatalogue,
} from "./domain/catalogues.js";
export {
  MAX_PHRASES_PER_MATCH,
  MAX_PHRASE_LENGTH,
  MAX_MATCHED_CHARS,
  MAX_REGEX_GROUPS,
  MAX_REGEX_LENGTH,
  MAX_REGEX_QUANTIFIERS,
  MAX_TITLE_RULES,
  buildTitleRulesSchema,
  compilePattern,
  mainRoleOf,
  normalizeWords,
  regexProblem,
  titleRuleRejects,
  type TitleRule,
  type TitleRules,
} from "./domain/titleRules.js";
export {
  OFFICE_DAY_VALUES,
  TIMEZONE_REGIONS,
  TOLERANCE_OPTIONS,
  WORK_MODES,
  buildWorkModeSchema,
  workModeWarnings,
  type WorkMode,
  type WorkModeSection,
} from "./domain/workMode.js";
export { WorkRulesSchema, type WorkRulesSection } from "./domain/workRules.js";
