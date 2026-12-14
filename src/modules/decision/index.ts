/** Public file of the decision module: the only file other code may import. */
export { OTHER_UNCONFIRMED, unconfirmedLabels } from "./domain/openFacts.js";
export { classifyJob, classifySector, roleKindOfTitle, statedTravelPercent, type CompanyIndustryTags, type JobClassification } from "./domain/jobClassifier.js";
export {
  FUNCTION_TAGS,
  RankingDesignSchema,
  parseRankingDesign,
  requireApprovedDesign,
  type RankingDesign,
  type RoleKind,
} from "./domain/rankingDesign.js";
export {
  ListsSchema,
  RoleKindCatalogueSchema,
  SectorsSchema,
  buildRolesSchema,
  type ListsSection,
  type RoleKindCatalogue,
  type RolesSection,
  type SectorsSection,
} from "./domain/userConfigSections.js";
export { ROLE_KINDS } from "./domain/rankingDesign.js";
export { buildReviewLists, collapsePool, jobIdOrder, sheetJobs, type PoolJob, type ReviewLists } from "./domain/reviewLists.js";
export {
  MAX_REMOVED_SHARE,
  postingCanBeShown,
  sheetCompany,
  sheetLocation,
  sheetPosting,
} from "./domain/postingText.js";
export {
  EMPTY_DRAFT,
  listedPositions,
  openDraft,
  sealDraft,
  updateDraft,
  type DraftState,
  type DroppedJob,
} from "./domain/reviewDraft.js";
export {
  buildReviewKey,
  changedAfterShown,
  openShownAnswers,
  sealShownAnswers,
  type ShownAnswers,
  idsFromKeyText,
  openReviewKey,
  parseFilledSheet,
  renderCheckByHand,
  renderReveal,
  renderReviewSheet,
  scoreReviewSheet,
  type ReviewDetail,
  type ReviewKey,
  type ReviewScore,
} from "./domain/reviewSheet.js";
export {
  buildReviewListsFromStore,
  type ReviewListInput,
  type ReviewListResult,
  type ReviewListRules,
} from "./handlers/reviewLists.js";
export { CHECK_TIME_ZONE, countUncheckedJobs, type CheckLinkRules } from "./handlers/uncheckedJobs.js";
export {
  AWAITING_REMATCH_LIMIT_DAYS,
  AWAITING_REMATCH_NOTE,
  STORED_SCORE_CARRIED_NOTE,
  keepStoredOutcome,
  type KeptEligibility,
  type KeptOutcome,
  type KeptOutcomeFacts,
  type KeptOutcomeResult,
  type KeptResult,
} from "./domain/keptOutcome.js";
export { syncRematchWaits } from "./handlers/rematchWaits.js";
export {
  NETWORK_BLOCKED_EXIT_CODE,
  NO_PROGRESS_YET,
  onlyWaitsLeft,
  passProgress,
  stopReasons,
  workerStopReasons,
  ZERO_CHECKS_NOT_STOPPING,
  type PassProgress,
  type PassWork,
  type RescoreState,
} from "./domain/rescoreRunRules.js";
