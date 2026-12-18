import { GATE_VERSION } from "../contracts/version.js";
import crypto from "crypto";
import pg from "pg";
import dotenv from "dotenv";
import { pgPoolConfig } from "../db/pgSsl.js";
import { resolveWorkspaceContext, type WorkspaceContext } from "../workspace/context.js";
import { SourceBroker } from "../ingestion/sourceBroker.js";
import type { RawJobObservation } from "../ingestion/types.js";
import { fetchJobContent as defaultFetchJobContent, stoppedPostingHosts, type StoppedPostingHost } from "../ingestion/jobContentFetcher.js";
import { searchApiLinkedInDetailsFromEnv } from "../ingestion/searchApi/searchApiClient.js";
import { findStoredLinkedInSavedPosting, savedPostingDerivedObservation } from "../ingestion/linkedInSavedContent.js";
import { findStoredMcfSavedPosting, mcfSavedPostingDerivedObservation } from "../ingestion/mcfSavedContent.js";
import { employerBoardFallbackFromEnv } from "../ingestion/employerBoardLookup.js";
import { runNormalization as defaultRunNormalization } from "../pipeline/normalize.js";
import { runRequirementsExtraction as defaultRunRequirementsExtraction } from "../pipeline/requirementsExtractor.js";
import { runHardGates as defaultRunHardGates } from "../pipeline/hardGate.js";
import { runEmbeddingBatchWithFallback as defaultRunEmbeddingBatchWithFallback } from "../embeddings/batchCoordinator.js";
import { getEmbeddingSpaceRegistryConfiguration } from "../embeddings/spaceRegistry.js";
import { DETERMINISTIC_EXTRACTOR_VERSION } from "../requirements/deterministicExtractors.js";
import { LANE_ROUTER_RULE_VERSION, runLaneRouting as defaultRunLaneRouting } from "../pipeline/laneRouter.js";
import { loadWorkspaceLanesConfig } from "../pipeline/laneConfigLoader.js";
import { laneRoutingCurrentSql, workspaceActiveLaneRoutingSql } from "../lanes/laneRoutingCurrency.js";
import { isClosingDatePassedJobVersion, isLeadJobVersion, listClosingDatePassedJobIds, listLeadJobIds } from "../modules/catalog/index.js";
import { LEAD_QUEUE_NOTE, supersedeLeadEvaluationQueueRows } from "../pipeline/evaluationQueueLineage.js";
import {
  AI_EVALUATION_OUTCOMES,
  AI_EVALUATION_OUTCOMES_SQL,
  carriedScoreDecisionSql,
  liftedAwaitingRematchSql,
  PROFILE_REMATCH_OUTCOMES,
  currentMatcherPolicySql,
  currentProfileMatchSql,
  decisionOnLatestMatchSql,
  eligibleRoutedJobSql,
  isAiEvaluationOutcome,
  profileMatchSupersededSql,
  uniqueActiveProfileSql,
  unmatchedParkedByOtherMatcherSql,
} from "../pipeline/profileMatchCurrency.js";
import { runDeterministicMatcher as defaultRunDeterministicMatcher } from "../pipeline/deterministicMatcher.js";
import { runRecommendationDecider as defaultRunRecommendationDecider } from "../pipeline/recommendationDecider.js";
import { runExplanationQueueEnqueuer as defaultRunExplanationQueueEnqueuer } from "../pipeline/explanationQueueEnqueuer.js";
import { readAiWorkSettings } from "../platform/config/index.js";
import { countedAttempts } from "../platform/orchestration/index.js";
import {
  AI_WORK_TASK_TYPE,
  claimableTaskTypes,
  describeAiWork,
  jobVersionMayReceiveAiWork,
  jobVersionsThatMayReceiveAiWork,
  type AiWorkReport,
} from "../modules/evaluation/index.js";
import { classifyDescriptionQuality, completeRetrievedPostingPredicate, sourceContentEvidencePredicate } from "../pipeline/descriptionQuality.js";
import { applicationReadinessViewAvailable } from "../services/currentApplicationReadiness.js";
import { isRoutableWorkabilityVerification, routableWorkabilityVerificationSql } from "../pipeline/verificationRouting.js";
import { isCurrentCanonicalJobVersion } from "./canonicalJobVersion.js";
import { createTaskIntentV2, TaskIntentV2Schema } from "./taskIntent.js";
import { runAvailabilityRecheck, seedAvailabilityRechecks, type AvailabilityRecheckDependencies } from "./availabilityRecheck.js";
import { archivedJobForPipelineTask } from "./jobArchiveGuard.js";
import { forcedTaskRerouteIntent, forcedTaskReroutePayload, isPlainGateVersionRefresh } from "./forcedTaskReroute.js";
import { planPipelineStageRound } from "./pipelineStageScheduler.js";
import {
  KeyedMutex,
  MAX_PIPELINE_WORKER_CONCURRENCY,
  SERIAL_PIPELINE_TASK_TYPES,
  pipelineTaskTargetKey,
} from "./pipelineWorkerLanes.js";
import { DECIDER_VERSION } from "../pipeline/deciderVersion.js";
import { OUTCOME_CONFLICT_REPAIR_ACTION, applyLiveJobScope, deciderSeedableSql, scopeSeedQuery, seedPastQueuedWork, withSeedLimit } from "./seedQueryScope.js";
import { decidableJobVersionSql } from "./completedWithoutResult.js";
import { syncRematchWaits } from "../modules/decision/index.js";
import { GATE_REFRESH_SUPERSEDED_VERSION, RECHECK_LINK_NOT_READ, decisionNotStampable, matchNotApplicable } from "./designedNoOps.js";
import { deciderVersionReassessmentReason, deciderVersionRefreshSql } from "../pipeline/deciderVersion.js";
import {
  pipelineTaskStageVersion,
  reconcileStalePendingPipelineTasks,
  type PipelineTaskReconciliationSummary,
} from "./pipelineTaskCurrentness.js";
import {
  blockPipelineTask,
  claimPipelineTasks,
  completePipelineTaskAndRun,
  enqueuePipelineTask,
  enqueuePipelineTasks,
  failPipelineTask,
  deferPipelineTaskForRateLimit,
  rateLimitedRetryAt,
  heartbeatPipelineTask,
  releasePipelineTaskForRetry,
  type ClaimedPipelineTask,
  type EnqueuePipelineTaskInput,
  JOB_IS_LEAD_NO_OP_REPAIR_ACTION,
  CLOSING_DATE_PASSED_NO_OP_REPAIR_ACTION,
} from "./pipelineTasks.js";
import {
  diffProviderCalls,
  diffProviderMix,
  isRateLimitedFailure,
  ModelRateLimitedError,
  rateLimitRetryAfterMs,
  snapshotProviderCalls,
  snapshotProviderMix,
  summarizeProviderCalls,
  summarizeProviderMix,
  type ProviderCallSummary,
  type ProviderMixSummary,
} from "../services/modelCallResilience.js";
import { publicErrorSummary } from "../security/publicErrorSummary.js";

dotenv.config();
dotenv.config({ path: ".env.local" });

/**
 * Posting-page hosts the owner approved for this worker process. Only the production run's page-read pass sets this variable
 * (src/app/productionRun/networkGuardRules.ts, PAGE_HOSTS_ENV: a test keeps the two names equal). Every other process, scheduled
 * workflows included, has none, so the hard gate requests no posting page and an unknown work mode needs verification.
 * The variable is valid only inside the production run's network guard: the guard checks every redirect hop, while the app code
 * (isPageReadApproved) checks only the first URL.
 */
export const PAGE_READ_HOSTS_ENV = "JDE_RUN_GUARD_PAGE_HOSTS";
export function approvedPageReadHostsFromEnv(env: NodeJS.ProcessEnv): string[] {
  return String(env[PAGE_READ_HOSTS_ENV] ?? "").split(",").map((host) => host.trim().toLowerCase()).filter(Boolean);
}

const defaultPool = new pg.Pool(pgPoolConfig(process.env.DATABASE_URL));

export const PIPELINE_STAGE_TASK_TYPES = [
  "FETCH_JOB_CONTENT",
  "NORMALIZE_OBSERVATION",
  "EXTRACT_DETERMINISTIC_REQUIREMENTS",
  "APPLY_HARD_GATES",
  "EXTRACT_QUOTED_REQUIREMENTS",
  "PUBLISH_EMBEDDING",
  "ROUTE_LANE",
  "MATCH_PROFILE_EVIDENCE",
  "DECIDE_RECOMMENDATION",
  "ENQUEUE_EXPLANATION",
  "RECHECK_AVAILABILITY",
] as const;

const SEMANTIC_MATCH_REPAIR_GENERATION = "semantic_match_repair_v2";
/** Rounds of PUBLISH_EMBEDDING repair a job's requirement embeddings get before the job goes to NEEDS_MANUAL_REVIEW. */
export const MAX_REQUIREMENT_EMBEDDING_REPAIR_ROUNDS = 3;
/** Hard ceiling on repair tasks per job version (progress resets the round counter, this never resets). */
export const MAX_REQUIREMENT_EMBEDDING_REPAIR_SEQUENCE = 50;
export const EMBEDDING_REPAIR_EXHAUSTED_REASON = "REQUIREMENT_EMBEDDING_REPAIR_EXHAUSTED";
export const ROUTABLE_VERIFICATION_SQL = routableWorkabilityVerificationSql("c");

/**
 * Canonical jobs (alias c, latest lane decision LEFT JOINed as ld) that the explanation enqueuer
 * would consider but whose latest lane decision was not routed under the routing content of the
 * live active lane revisions. Budget-only lane revisions never match this predicate (see
 * migrations/101_lane_revision_routing_content_hash.sql); a routing-content change does.
 */
export const SUPERSEDED_LANE_ROUTING_SQL = `(
  c.archived_at IS NULL
  AND COALESCE(c.processing_state, c.processing_status) IN ('LANE_ROUTED', 'MATCHED', 'DEFERRED_BUDGET')
  AND c.primary_lane IS NOT NULL
  AND c.primary_lane <> 'UNCLASSIFIED'
  AND COALESCE(c.recommendation_eligibility, 'VERIFY') = 'ELIGIBLE'
  AND c.recommendation_outcome IN (${AI_EVALUATION_OUTCOMES_SQL})
  AND (
    ld.id IS NULL
    OR NOT ${laneRoutingCurrentSql("ld.lane_snapshot", workspaceActiveLaneRoutingSql("c.workspace_id"))}
  )
)`;

/**
 * Canonical jobs (alias c, latest match run LEFT JOINed as mr) that are eligible, routed and in a
 * PRIORITY, REVIEW or TRACK outcome, but whose latest match run was made against a profile version
 * that is no longer the unique active one. Each gets a MATCH_PROFILE_EVIDENCE re-match for the
 * active profile; DECIDE_RECOMMENDATION and (for PRIORITY/REVIEW) ENQUEUE_EXPLANATION follow as
 * normal successors. Hard gates and lane routing are not replayed.
 */
// A function, not a constant: the matcher policy version (SCORING_POLICY) is read when the SQL is built,
// the same moment the matcher and task currentness read it, so they cannot disagree about the active policy.
// Second branch: an UNMATCHED job parked by an older matcher policy (see unmatchedParkedByOtherMatcherSql); the seed and the
// matcher stale-stage check share this one function, so they cannot disagree.
export const supersededProfileMatchSql = (): string => `(
  (
    ${eligibleRoutedJobSql("c", PROFILE_REMATCH_OUTCOMES)}
    AND ${profileMatchSupersededSql("c", "mr")}
  )
  OR ${unmatchedParkedByOtherMatcherSql("c", "mr")}
)`;

/**
 * The job's latest version has the content the matcher and requireCompleteJobContent need: a COMPLETE description and
 * source-content evidence. Same predicates as the matcher arm of the stale-stage check (profileMatchSupersededSql).
 */
function jobContentCompleteSql(canonicalAlias: string): string {
  return `(
    ${canonicalAlias}.description_quality_status = 'COMPLETE'
    AND ${sourceContentEvidencePredicate(`${canonicalAlias}.workspace_id`, `${canonicalAlias}.latest_job_version_id`)}
  )`;
}

/**
 * A re-match for the superseded match run `mr` of job `c` that is blocked on JOB_CONTENT while the job's content is still
 * incomplete. The re-match seed leaves such a job alone (re-selecting cannot progress it), so the matcher stale-stage
 * check leaves it out too, exactly as the extractor check leaves out versions blocked on JOB_CONTENT. The moment the
 * content is complete the seed reopens the task and the job is counted again until the drain has re-matched it.
 *
 * The check reports what it leaves out, by name (reportedNotCounted), so no job is excluded without being listed. "Incomplete"
 * has two disjoint reasons whose union is exactly the exclusion (jobContentCompleteSql = COMPLETE description AND source
 * content evidence): DESCRIPTION_NOT_COMPLETE, and COMPLETE_DESCRIPTION_NO_SOURCE_EVIDENCE (the description is COMPLETE but
 * the latest version has no source content evidence; v_job_content_state calls it complete, so no other line lists it).
 */
export type RematchBlockedContentPart = "ANY" | "DESCRIPTION_NOT_COMPLETE" | "COMPLETE_DESCRIPTION_NO_SOURCE_EVIDENCE";

export function rematchBlockedOnIncompleteContentSql(part: RematchBlockedContentPart = "ANY"): string {
  const incomplete =
    part === "DESCRIPTION_NOT_COMPLETE" ? `c.description_quality_status IS DISTINCT FROM 'COMPLETE'`
    : part === "COMPLETE_DESCRIPTION_NO_SOURCE_EVIDENCE"
      ? `c.description_quality_status = 'COMPLETE' AND NOT ${sourceContentEvidencePredicate("c.workspace_id", "c.latest_job_version_id")}`
      : `NOT ${jobContentCompleteSql("c")}`;
  return `EXISTS (
    SELECT 1
    FROM pipeline_tasks rematch_blocked
    WHERE rematch_blocked.workspace_id = c.workspace_id
      AND rematch_blocked.task_type = 'MATCH_PROFILE_EVIDENCE'
      AND rematch_blocked.task_key LIKE 'MATCH_PROFILE_EVIDENCE:%:rematch-' || mr.id::text || ':%'
      AND rematch_blocked.status = 'BLOCKED_DEPENDENCY'
      AND rematch_blocked.blocked_on = 'JOB_CONTENT'
      AND (${incomplete})
  )`;
}

/**
 * The latest match run of a job that is LANE_ROUTED although that run COMPLETED for its current version, or NULL.
 * The matcher never leaves a job LANE_ROUTED after a completed run, so a later route put it back and nothing else
 * moves it on. NULL while a match task for the version is still outstanding.
 */
function strandedAfterMatchRunSql(canonicalAlias: string, versionAlias: string): string {
  return `(
    SELECT stranded.id
      FROM match_runs stranded
     WHERE COALESCE(${canonicalAlias}.processing_state, ${canonicalAlias}.processing_status) = 'LANE_ROUTED'
       AND stranded.workspace_id = ${canonicalAlias}.workspace_id
       AND stranded.id = ${canonicalAlias}.latest_match_run_id
       AND stranded.job_version_id = ${versionAlias}.id
       AND stranded.status = 'COMPLETED'
       AND NOT EXISTS (
         SELECT 1 FROM pipeline_tasks outstanding
          WHERE outstanding.workspace_id = ${canonicalAlias}.workspace_id
            AND outstanding.task_type = 'MATCH_PROFILE_EVIDENCE'
            AND outstanding.status IN ('PENDING', 'RUNNING', 'RETRY_WAIT', 'BLOCKED_DEPENDENCY')
            AND outstanding.payload->>'job_version_id' = ${versionAlias}.id::text
       )
  )`;
}

/** States in which a decision is made from a profile match; so is any job whose gate result is PASS. */
const MATCH_DEPENDENT_STATES = ["LANE_ROUTED", "MATCHED", "QUEUED_FOR_AI", "EVALUATING", "AI_EVALUATED", "EVALUATED"] as const;
/** States decided without a match whatever the gate said, or not decided at all. */
const MATCH_FREE_STATES = ["ROUTING_DEFERRED", "UNMATCHED", "MANUALLY_REMOVED", "RAW_STAGED", "PREQUALIFIED"] as const;

/**
 * SQL form of the DECIDE_RECOMMENDATION handler's rule: the job (canonical alias) cannot be decided without a current
 * match, so a decision task blocks while there is none. A restore decision never blocks and is not covered here.
 */
export function decisionRequiresMatchSql(canonicalAlias: string): string {
  const state = `COALESCE(${canonicalAlias}.processing_state, ${canonicalAlias}.processing_status, '')`;
  const list = (states: readonly string[]) => states.map((value) => `'${value}'`).join(", ");
  return `(${state} NOT IN (${list(MATCH_FREE_STATES)})
    AND (COALESCE(${canonicalAlias}.gate_decision, '') = 'PASS' OR ${state} IN (${list(MATCH_DEPENDENT_STATES)})))`;
}

/** SQL predicate: the job's latest match is current for this job version and the active profile. */
export function currentMatchForVersionSql(canonicalAlias: string, jobVersionIdSql: string, extraSql = ""): string {
  return `EXISTS (
       SELECT 1
       FROM job_versions jv
       JOIN profile_versions pv
         ON pv.workspace_id = jv.workspace_id
        AND pv.status = 'ACTIVE'
       JOIN match_runs mr
         ON mr.workspace_id = jv.workspace_id
        AND mr.canonical_job_id = jv.canonical_job_id
        AND mr.id = ${canonicalAlias}.latest_match_run_id
        AND mr.job_version_id = jv.id
        AND mr.profile_version_id = pv.id
        AND mr.requirement_set_id = jv.active_requirement_set_id
        AND mr.job_content_hash = jv.content_hash
        AND mr.context_fingerprint IS NOT NULL
        AND mr.status = 'COMPLETED'
        ${extraSql}
       WHERE jv.workspace_id = ${canonicalAlias}.workspace_id
         AND jv.canonical_job_id = ${canonicalAlias}.id
         AND jv.id = ${jobVersionIdSql}
     )`;
}

export type PipelineStageTaskType = (typeof PIPELINE_STAGE_TASK_TYPES)[number];

export function parsePipelineTaskTypes(raw: string | undefined): PipelineStageTaskType[] {
  if (!raw || raw.trim() === "") return [...PIPELINE_STAGE_TASK_TYPES];

  const requested = [...new Set(raw.split(",").map((value) => value.trim()).filter(Boolean))];
  const unsupported = requested.filter(
    (value): value is string => !PIPELINE_STAGE_TASK_TYPES.includes(value as PipelineStageTaskType)
  );
  if (unsupported.length > 0) {
    throw new Error(`Unsupported PIPELINE_TASK_WORKER_TASK_TYPES value(s): ${unsupported.join(", ")}`);
  }
  if (requested.length === 0) {
    throw new Error("PIPELINE_TASK_WORKER_TASK_TYPES must contain at least one task type when set.");
  }
  return requested as PipelineStageTaskType[];
}

export function parsePipelineStageTaskLimits(
  raw: string | undefined,
): Partial<Record<PipelineStageTaskType, number>> {
  if (!raw || raw.trim() === "") return {};

  const limits: Partial<Record<PipelineStageTaskType, number>> = {};
  for (const entry of raw.split(",").map((value) => value.trim()).filter(Boolean)) {
    const [rawTaskType, rawLimit, ...unexpected] = entry.split("=").map((value) => value.trim());
    if (unexpected.length > 0 || !rawTaskType || !rawLimit) {
      throw new Error(`Invalid pipeline stage limit "${entry}". Use TASK_TYPE=POSITIVE_INTEGER.`);
    }
    if (!PIPELINE_STAGE_TASK_TYPES.includes(rawTaskType as PipelineStageTaskType)) {
      throw new Error(`Unsupported pipeline stage limit task type: ${rawTaskType}`);
    }
    const limit = Number.parseInt(rawLimit, 10);
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new Error(`Pipeline stage limit for ${rawTaskType} must be a positive integer.`);
    }
    limits[rawTaskType as PipelineStageTaskType] = limit;
  }
  return limits;
}

export interface PipelineStageWorkerDependencies {
  fetchJobContent: typeof defaultFetchJobContent;
  runNormalization: typeof defaultRunNormalization;
  runRequirementsExtraction: typeof defaultRunRequirementsExtraction;
  runHardGates: typeof defaultRunHardGates;
  runEmbeddingBatchWithFallback: typeof defaultRunEmbeddingBatchWithFallback;
  runLaneRouting: typeof defaultRunLaneRouting;
  runDeterministicMatcher: typeof defaultRunDeterministicMatcher;
  runRecommendationDecider: typeof defaultRunRecommendationDecider;
  runExplanationQueueEnqueuer: typeof defaultRunExplanationQueueEnqueuer;
  /** Posting reads for RECHECK_AVAILABILITY; defaults to the network readers. Tests inject fakes. */
  availabilityRecheck?: AvailabilityRecheckDependencies;
}

/** A task a seed WOULD enqueue, read without enqueueing it (`seedRecoverablePipelineTasks` with `selectOnly`). */
export interface SeedSelectedCandidate {
  readonly taskType: PipelineStageTaskType;
  /** The candidate's task identity (the job version id for the stage seeds). */
  readonly id: string;
  readonly payload: Record<string, unknown>;
}

/** Rows one select-only read of a seed returns at most: wide enough that a bounded seed slot never hides a candidate. */
export const SELECT_ONLY_READ_LIMIT = 5000;

export interface SeedPipelineTasksSummary {
  /** Set only by a `selectOnly` run: every candidate the seeds selected, in seed order. Nothing was enqueued. */
  selectedCandidates?: SeedSelectedCandidate[];
  /** `selectOnly` only: the seed types whose read returned SELECT_ONLY_READ_LIMIT rows, so a candidate beyond the limit could be missed. */
  selectLimitHits?: PipelineStageTaskType[];
  /** `selectOnly` only: the row limit of each seed read (SELECT_ONLY_READ_LIMIT unless a test lowers it). */
  selectOnlyReadLimit?: number;
  inserted: number;
  existing: number;
  deferredByBudget: number;
  timeBudgetExceeded: boolean;
  byType: Record<string, { inserted: number; existing: number }>;
  /**
   * Seed candidates the enqueue refused because the job is archived (JOB_ARCHIVED). Reported on its own, never
   * as `existing`: the seed queries filter archived jobs before their cap, so a non-zero count means a seed
   * selected a job it should not have, and it must stay visible instead of looking like already-queued work.
   */
  skippedArchived: number;
  /**
   * Eligible routed jobs found with a lane decision from superseded lane routing content in
   * this seeding pass; each gets a ROUTE_LANE re-route task (inserted or already existing).
   */
  supersededLaneRouting?: number;
  /**
   * Eligible PRIORITY/REVIEW/TRACK jobs found with a latest match run made against a superseded
   * profile version in this seeding pass; each gets a MATCH_PROFILE_EVIDENCE re-match for the
   * active profile (inserted or already existing).
   */
  supersededProfileMatch?: number;
  /** Blocked decision tasks put back to PENDING by this pass. */
  reopenedBlockedDecisions?: number;
}

export type PipelineWorkerExitReason =
  | "QUEUE_DRAINED"
  | "MAX_TASKS_REACHED"
  | "WALL_CLOCK_BUDGET_REACHED"
  | "STAGE_LIMIT_REACHED";

export interface PipelineStageWorkerSummary {
  seeded: SeedPipelineTasksSummary | null;
  stalePendingReconciliation: PipelineTaskReconciliationSummary;
  claimed: number;
  completed: number;
  successorTasksCreated: number;
  blocked: number;
  failed: number;
  deadLettered: number;
  /** Tasks rescheduled because their model call was rate limited (429); no attempt consumed. */
  rateLimitDeferred: number;
  /**
   * Posting hosts stopped for the rest of this run (429, 403 or Retry-After) and the requests not made to each.
   * Host names and counts only. Their tasks are rescheduled in rateLimitDeferred, not failed.
   */
  postingHostsStopped: StoppedPostingHost[];
  /**
   * ENQUEUE_EXPLANATION tasks blocked because the job was routed under superseded lane routing
   * content; each one has a ROUTE_LANE re-route queued and is reactivated when it completes.
   */
  laneRoutingSuperseded: number;
  /**
   * ENQUEUE_EXPLANATION tasks blocked because the job's latest match used a superseded profile
   * version; each one has a MATCH_PROFILE_EVIDENCE re-match queued and is reactivated once the
   * re-match and the following recommendation decision complete.
   */
  profileMatchSuperseded: number;
  /**
   * ENQUEUE_EXPLANATION tasks blocked because the job's latest deterministic decision was not made
   * from its current match; each one has a DECIDE_RECOMMENDATION queued and is reactivated when
   * that decision completes.
   */
  decisionSuperseded: number;
  /** The owner's AI switch during this run, with the waiting AI work (src/modules/evaluation). */
  aiWork?: AiWorkReport;
  /** Model calls made by this run, by provider/model, with 429/timeout/retry counts. */
  providerCalls?: ProviderCallSummary;
  /** Logical AI calls by served path (FLEX/STANDARD/OPENAI/OPENAI_FALLBACK) with the go-live stop rules. */
  providerMix?: ProviderMixSummary;
  exitReason: PipelineWorkerExitReason;
  durationMs: number;
  byType: Record<string, {
    claimed: number;
    completed: number;
    blocked: number;
    failed: number;
    deadLettered: number;
    executionDurationMs: number;
    secondsPerClaimedTask: number | null;
  }>;
  errors: Array<{ taskType: string; taskKey: string; error: string }>;
}

export interface PipelineStageWorkerOptions {
  context?: WorkspaceContext;
  taskTypes?: PipelineStageTaskType[];
  jobVersionIds?: readonly string[];
  observationIds?: readonly string[];
  seed?: boolean;
  /** Explicitly opt into bounded replay of ROUTING_DEFERRED jobs. */
  includeRoutingDeferred?: boolean;
  /** Release and rehearsal paths can opt in; scheduled production work excludes fixtures. */
  includeTestFixtures?: boolean;
  routingDeferredReplayVersion?: string;
  maxSeedPerType?: number;
  maxTasks?: number;
  /** Per-stage caps applied across round-robin passes. */
  maxTasksByType?: Partial<Record<PipelineStageTaskType, number>>;
  seedTimeBudgetMs?: number;
  /** Tasks claimed per stage on each round-robin pass. */
  stageQuantum?: number;
  /** Defaults to true; set false only when reconciliation is exercised separately. */
  reconcileStalePending?: boolean;
  maxStalePendingReconciliation?: number;
  stalePendingReconciliationTimeBudgetMs?: number;
  claimBatchSize?: number;
  /**
   * Tasks processed at the same time (lanes), each on its own pooled
   * connection with its own claim, lease, heartbeat and attempt record.
   * Default 1 keeps the sequential worker.
   */
  concurrency?: number;
  leaseSeconds?: number;
  heartbeatSeconds?: number;
  wallClockMs?: number;
  minTimeToStartTaskMs?: number;
  claimedBy?: string;
  /** Share one AI budget run across all explanation tasks handled in this worker invocation. */
  budgetRunId?: string;
  abortSignal?: AbortSignal;
}

type QueryClient = {
  query: pg.PoolClient["query"];
};

const defaultDependencies: PipelineStageWorkerDependencies = {
  fetchJobContent: defaultFetchJobContent,
  runNormalization: defaultRunNormalization,
  runRequirementsExtraction: defaultRunRequirementsExtraction,
  runHardGates: defaultRunHardGates,
  runEmbeddingBatchWithFallback: defaultRunEmbeddingBatchWithFallback,
  runLaneRouting: defaultRunLaneRouting,
  runDeterministicMatcher: defaultRunDeterministicMatcher,
  runRecommendationDecider: defaultRunRecommendationDecider,
  runExplanationQueueEnqueuer: defaultRunExplanationQueueEnqueuer,
};

const MODEL_BACKED_STAGE_TASK_TYPES = new Set<PipelineStageTaskType>([
  "EXTRACT_QUOTED_REQUIREMENTS",
  "PUBLISH_EMBEDDING",
  "ROUTE_LANE",
]);

function isPool(value: pg.Pool | pg.PoolClient): value is pg.Pool {
  return typeof (value as pg.Pool).connect === "function" && !("release" in value);
}

function incrementSeed(
  summary: SeedPipelineTasksSummary,
  taskType: PipelineStageTaskType,
  inserted: boolean,
  skippedReason?: "JOB_ARCHIVED" | "JOB_IS_LEAD" | "AI_WORK_HELD",
): void {
  // A lead's AI enqueue task is not created: neither inserted nor existing.
  if (skippedReason === "JOB_IS_LEAD") return;
  // Held AI work is neither inserted nor existing; the worker summary's aiWork counts it.
  if (skippedReason === "AI_WORK_HELD") return;
  summary.byType[taskType] ??= { inserted: 0, existing: 0 };
  if (skippedReason === "JOB_ARCHIVED") {
    summary.skippedArchived += 1;
  } else if (inserted) {
    summary.inserted += 1;
    summary.byType[taskType].inserted += 1;
  } else {
    summary.existing += 1;
    summary.byType[taskType].existing += 1;
  }
}

function incrementWorker(
  summary: PipelineStageWorkerSummary,
  taskType: string,
  field: "claimed" | "completed" | "blocked" | "failed" | "deadLettered"
): void {
  summary.byType[taskType] ??= {
    claimed: 0,
    completed: 0,
    blocked: 0,
    failed: 0,
    deadLettered: 0,
    executionDurationMs: 0,
    secondsPerClaimedTask: null,
  };
  summary.byType[taskType][field] += 1;
}

export class PipelineWorkerCancelledError extends Error {
  constructor(message = "Pipeline task worker cancellation requested.") {
    super(message);
    this.name = "PipelineWorkerCancelledError";
  }
}

export class PipelineTaskDependencyBlockedError extends Error {
  constructor(
    public readonly blockedOn: string,
    public readonly repairAction: string,
    message: string
  ) {
    super(message);
    this.name = "PipelineTaskDependencyBlockedError";
  }
}

/**
 * The job's latest lane decision predates the active lane routing content. A ROUTE_LANE re-route
 * has been queued; this task stays BLOCKED_DEPENDENCY until that re-route completes.
 */
export class LaneRoutingSupersededError extends PipelineTaskDependencyBlockedError {
  constructor(jobVersionId: string, laneRoutingVersion: string) {
    super(
      `LANE_ROUTING_SUPERSEDED:${jobVersionId}`,
      "ROUTE_LANE",
      `Lane routing for job_version_id=${jobVersionId} predates the active lane routing content ` +
        `(${laneRoutingVersion}); a ROUTE_LANE re-route was queued before AI enqueue.`,
    );
    this.name = "LaneRoutingSupersededError";
  }
}

/**
 * The job's latest match run used a profile version that is no longer active. A
 * MATCH_PROFILE_EVIDENCE re-match for the active profile has been queued; this task stays
 * BLOCKED_DEPENDENCY until the re-match and its recommendation decision complete.
 */
export class ProfileMatchSupersededError extends PipelineTaskDependencyBlockedError {
  constructor(jobVersionId: string, matchProfileVersionId: string, activeProfileVersionId: string) {
    super(
      `PROFILE_MATCH_SUPERSEDED:${jobVersionId}`,
      "MATCH_PROFILE_EVIDENCE",
      `The latest match for job_version_id=${jobVersionId} used profile_version_id=${matchProfileVersionId}, ` +
        `not the active profile_version_id=${activeProfileVersionId}; a MATCH_PROFILE_EVIDENCE re-match ` +
        `was queued before AI enqueue.`,
    );
    this.name = "ProfileMatchSupersededError";
  }
}

/**
 * The job's latest deterministic decision was not made from its current match (for example the
 * job was re-matched but not yet re-decided). A DECIDE_RECOMMENDATION has been queued; this task
 * stays BLOCKED_DEPENDENCY until it completes.
 */
export class DecisionSupersededError extends PipelineTaskDependencyBlockedError {
  constructor(jobVersionId: string, matchRunId: string) {
    super(
      `DECISION_SUPERSEDED:${jobVersionId}`,
      "DECIDE_RECOMMENDATION",
      `The latest deterministic decision for job_version_id=${jobVersionId} was not made from the current ` +
        `match_run_id=${matchRunId}; a DECIDE_RECOMMENDATION was queued before AI enqueue.`,
    );
    this.name = "DecisionSupersededError";
  }
}

function abortReasonMessage(signal: AbortSignal): string {
  const reason = signal.reason;
  if (reason instanceof Error) return reason.message;
  if (typeof reason === "string" && reason.trim() !== "") return reason;
  return "Pipeline task worker cancellation requested.";
}

function throwIfWorkerCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new PipelineWorkerCancelledError(abortReasonMessage(signal));
  }
}

function requireStringPayload(task: ClaimedPipelineTask, field: string): string {
  const payload = task.payload as Record<string, unknown> | null;
  const value = payload?.[field];
  if (typeof value === "string" && value.trim() !== "") {
    return value;
  }
  throw new Error(`Pipeline task ${task.taskKey} is missing string payload field ${field}.`);
}

function optionalStringPayload(task: ClaimedPipelineTask, field: string): string | undefined {
  const payload = task.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return undefined;
  }
  const value = (payload as Record<string, unknown>)[field];
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

export function buildPipelineTaskKey(
  taskType: PipelineStageTaskType,
  id: string,
  version: string,
  profileVersionId?: string,
  taskVariant?: string
): string {
  const variantSuffix = taskVariant ? `:${taskVariant}` : "";
  const profileSuffix = taskType === "MATCH_PROFILE_EVIDENCE" && profileVersionId
    ? `:profile:${profileVersionId}`
    : "";
  return `${taskType}:${id}:${version}${variantSuffix}${profileSuffix}`;
}

async function resolveActiveProfileVersionId(
  clientOrPool: pg.Pool | pg.PoolClient,
  ctx: WorkspaceContext
): Promise<string> {
  const { rows } = await (clientOrPool as QueryClient).query<{ id: string }>(
    `SELECT pv.id
     FROM profile_versions pv
     WHERE pv.workspace_id = $1
       AND pv.status = 'ACTIVE'
     ORDER BY pv.created_at DESC
     LIMIT 2`,
    [ctx.workspaceId]
  );
  if (rows.length !== 1) {
    const detail = rows.length === 0
      ? `No ACTIVE profile version found for workspace_id=${ctx.workspaceId}.`
      : `Found multiple ACTIVE profile versions for workspace_id=${ctx.workspaceId}; exactly one is required.`;
    throw new PipelineTaskDependencyBlockedError(
      "PROFILE_VERSION_ACTIVE",
      "IMPORT_OR_ACTIVATE_PROFILE_AND_REPAIR_EMBEDDINGS",
      detail,
    );
  }
  return rows[0].id;
}

async function enqueueStageTask(
  taskType: PipelineStageTaskType,
  id: string,
  payload: Record<string, unknown>,
  clientOrPool: pg.Pool | pg.PoolClient,
  context: WorkspaceContext,
  intentOptions?: {
    producer?: string;
    requestId?: string;
    triggerRevisionId?: string | null;
    mode?: "ENSURE_CURRENT" | "FORCE_RECOMPUTE";
  },
): Promise<boolean> {
  return (await enqueueStageTaskResult(taskType, id, payload, clientOrPool, context, intentOptions)).inserted;
}

/**
 * Queues the ONE forced re-extraction of a job version whose active requirement set an older extractor version made: the same
 * task the MATCH guard queues (`reprocess`, `repair_existing_state`, keyed `reextract-<stale set id>` by `buildStageTaskInput`),
 * so an earlier COMPLETED repair task of the same extractor version cannot suppress it and a repeat queues nothing more.
 * Used by `src/tasks/staleRequirementReextraction.ts` (the operator command `scripts/reextract_stale_requirements.ts`).
 */
export async function enqueueStaleRequirementReextraction(
  input: { jobVersionId: string; canonicalJobId: string; staleRequirementSetId: string },
  clientOrPool: pg.Pool | pg.PoolClient,
  context: WorkspaceContext,
  producer: string,
) {
  return enqueueStageTaskResult(
    "EXTRACT_DETERMINISTIC_REQUIREMENTS",
    input.jobVersionId,
    {
      canonical_job_id: input.canonicalJobId,
      job_version_id: input.jobVersionId,
      repair_existing_state: true,
      reprocess: true,
      stale_requirement_set_id: input.staleRequirementSetId,
    },
    clientOrPool,
    context,
    { producer },
  );
}

/**
 * A reassessment of a terminal job would change its stored outcome. Deterministic, so never retried and never an engine error:
 * the task is closed with a repair action, the job is untouched, and the terminal_outcome_conflict zero check keeps it visible.
 */
class TerminalOutcomeConflictError extends Error {
  constructor(readonly jobVersionId: string, readonly details: readonly unknown[]) {
    super(`${OUTCOME_CONFLICT_REPAIR_ACTION}: job_version_id=${jobVersionId}; the decider would change the stored outcome, so nothing was written.`);
  }
}

/** A DECIDE task for the current version of a HARD_REJECTED or UNMATCHED job whose version the decider cannot select. */
async function isAwaitingContentTerminalDecide(
  task: ClaimedPipelineTask,
  clientOrPool: pg.Pool | pg.PoolClient,
  ctx: WorkspaceContext,
): Promise<boolean> {
  const jobVersionId = optionalStringPayload(task, "job_version_id");
  if (!jobVersionId) return false;
  const state = await lookupJobState(clientOrPool, ctx, jobVersionId);
  if (state.latestJobVersionId !== jobVersionId) return false;
  if (!["HARD_REJECTED", "UNMATCHED"].includes(state.processingState || "")) return false;
  return !(await jobVersionIsDecidable(clientOrPool, ctx, jobVersionId));
}

/** The job's latest match run is `matchRunId` and it parked the job UNMATCHED under another matcher policy version. */
async function isUnmatchedParkedByOtherMatcher(
  clientOrPool: pg.Pool | pg.PoolClient,
  ctx: WorkspaceContext,
  jobVersionId: string,
  matchRunId: string,
): Promise<boolean> {
  const { rows } = await clientOrPool.query<{ parked: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM canonical_jobs c
         JOIN match_runs mr ON mr.workspace_id = c.workspace_id AND mr.id = c.latest_match_run_id
        WHERE c.workspace_id = $1 AND c.latest_job_version_id = $2::uuid AND mr.id = $3::uuid
          AND ${unmatchedParkedByOtherMatcherSql("c", "mr")}) AS parked`,
    [ctx.workspaceId, jobVersionId, matchRunId],
  );
  return Boolean(rows[0]?.parked);
}

async function jobVersionHasDecision(
  clientOrPool: pg.Pool | pg.PoolClient,
  ctx: WorkspaceContext,
  jobVersionId: string,
  /** Only a decision stamped under this decider version counts (a decider-version reassessment). */
  deciderVersion?: string,
): Promise<boolean> {
  const { rows } = await clientOrPool.query(
    `SELECT 1 FROM deterministic_decisions
      WHERE workspace_id = $1 AND job_version_id = $2 AND ($3::text IS NULL OR decider_version = $3) LIMIT 1`,
    [ctx.workspaceId, jobVersionId, deciderVersion ?? null],
  );
  return rows.length > 0;
}

/** True when the decider can select the version: a complete description with source content evidence. */
async function jobVersionIsDecidable(
  clientOrPool: pg.Pool | pg.PoolClient,
  ctx: WorkspaceContext,
  jobVersionId: string,
): Promise<boolean> {
  const { rows } = await clientOrPool.query<{ decidable: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM job_versions v JOIN canonical_jobs c ON c.workspace_id = v.workspace_id AND c.id = v.canonical_job_id
        WHERE v.workspace_id = $1 AND v.id = $2 AND ${decidableJobVersionSql("c", "v")}) AS decidable`,
    [ctx.workspaceId, jobVersionId],
  );
  return Boolean(rows[0]?.decidable);
}

async function enqueueStageTaskResult(
  taskType: PipelineStageTaskType,
  id: string,
  payload: Record<string, unknown>,
  clientOrPool: pg.Pool | pg.PoolClient,
  context: WorkspaceContext,
  intentOptions?: {
    producer?: string;
    requestId?: string;
    triggerRevisionId?: string | null;
    mode?: "ENSURE_CURRENT" | "FORCE_RECOMPUTE";
  },
) {
  // A lead never reaches the AI queue. No task is created, so none is left completed to suppress the enqueue once
  // the job has the employer's or the owner's posting and stops being a lead.
  if (taskType === AI_WORK_TASK_TYPE && (await isLeadJobVersion(clientOrPool, context.workspaceId, id))) {
    return { taskId: "", inserted: false, reactivated: false, skippedReason: "JOB_IS_LEAD" as const };
  }
  // The one place every AI enqueue task is created (successors, re-route and seed): nothing is created while the
  // owner's switch is closed or for a job not above the cut-off. The job keeps its state; the seed finds it later.
  if (taskType === AI_WORK_TASK_TYPE &&
    !(await jobVersionMayReceiveAiWork(clientOrPool, context.workspaceId, id, readAiWorkSettings()))) {
    return { taskId: "", inserted: false, reactivated: false, skippedReason: "AI_WORK_HELD" as const };
  }
  let taskPayload = payload;
  let profileVersionId: string | undefined;
  if (taskType === "MATCH_PROFILE_EVIDENCE") {
    profileVersionId = typeof payload.profile_version_id === "string" && payload.profile_version_id.trim() !== ""
      ? payload.profile_version_id
      : await resolveActiveProfileVersionId(clientOrPool, context);
    taskPayload = { ...payload, profile_version_id: profileVersionId };
  } else if (taskType === "DECIDE_RECOMMENDATION") {
    const activeProfileRes = await clientOrPool.query<{ id: string }>(
      `SELECT pv.id
       FROM profile_versions pv
       WHERE pv.workspace_id = $1
         AND pv.status = 'ACTIVE'
       ORDER BY pv.created_at DESC
       LIMIT 1`,
      [context.workspaceId]
    );
    profileVersionId = activeProfileRes.rows[0]?.id;
    if (profileVersionId) {
      taskPayload = { ...payload, profile_version_id: profileVersionId };
    }
  }

  // Task identity must include the artifact context that the task is meant to
  // consume. Otherwise a completed task created before a rematch/decision can
  // suppress the successor task created after the current artifact exists.
  const jobVersionId = typeof taskPayload.job_version_id === "string"
    ? taskPayload.job_version_id
    : null;
  if (jobVersionId && ARTIFACT_CONTEXT_TASK_TYPES.has(taskType)) {
    const currentContext = await clientOrPool.query<StageArtifactContext>(
      `SELECT jv.active_requirement_set_id,
              jv.content_hash,
              c.latest_match_run_id,
              c.latest_deterministic_decision_id
       FROM job_versions jv
       JOIN canonical_jobs c
         ON c.workspace_id = jv.workspace_id
        AND c.id = jv.canonical_job_id
       WHERE jv.workspace_id = $1
         AND jv.id = $2
       LIMIT 1`,
      [context.workspaceId, jobVersionId]
    );
    taskPayload = withArtifactContext(taskType, taskPayload, currentContext.rows[0]);
  }
  return enqueuePipelineTask(
    buildStageTaskInput(taskType, id, taskPayload, context, profileVersionId, intentOptions),
    clientOrPool,
    { context }
  );
}

const ARTIFACT_CONTEXT_TASK_TYPES = new Set<PipelineStageTaskType>([
  "MATCH_PROFILE_EVIDENCE",
  "DECIDE_RECOMMENDATION",
  "ENQUEUE_EXPLANATION",
]);

type StageArtifactContext = {
  active_requirement_set_id: string | null;
  content_hash: string | null;
  latest_match_run_id: string | null;
  latest_deterministic_decision_id: string | null;
};

function withArtifactContext(
  taskType: PipelineStageTaskType,
  payload: Record<string, unknown>,
  row: StageArtifactContext | undefined,
): Record<string, unknown> {
  if (!row || !ARTIFACT_CONTEXT_TASK_TYPES.has(taskType)) return payload;
  return {
    ...payload,
    content_hash: row.content_hash,
    active_requirement_set_id: row.active_requirement_set_id,
    ...(taskType === "DECIDE_RECOMMENDATION" || taskType === "ENQUEUE_EXPLANATION"
      ? {
          match_run_id: row.latest_match_run_id,
          deterministic_decision_id: row.latest_deterministic_decision_id,
        }
      : {}),
  };
}

/** The stored identity of a stage task (key, payload, intent), from a payload that already carries its context. */
function buildStageTaskInput(
  taskType: PipelineStageTaskType,
  id: string,
  taskPayload: Record<string, unknown>,
  context: WorkspaceContext,
  profileVersionId: string | undefined,
  intentOptions?: {
    producer?: string;
    requestId?: string;
    triggerRevisionId?: string | null;
    mode?: "ENSURE_CURRENT" | "FORCE_RECOMPUTE";
  },
): EnqueuePipelineTaskInput {
  const routingReplayVersion =
    taskType === "ROUTE_LANE" &&
    typeof taskPayload.routing_deferred_replay_version === "string" &&
    taskPayload.routing_deferred_replay_version.trim() !== ""
      ? taskPayload.routing_deferred_replay_version.trim()
      : null;
  const isRepairTask =
    taskPayload.reprocess === true ||
    taskPayload.force_policy_recalculation === true ||
    (typeof taskPayload.verification_answer_revision_id === "string" && taskPayload.verification_answer_revision_id.trim() !== "") ||
    (taskType === "EXTRACT_DETERMINISTIC_REQUIREMENTS" &&
      taskPayload.repair_existing_state === true) ||
    ((taskType === "PUBLISH_EMBEDDING" || taskType === "ROUTE_LANE") &&
      taskPayload.reprocess_existing_state === true) ||
    (taskType === "MATCH_PROFILE_EVIDENCE" &&
      taskPayload.reprocess_existing_state === true) ||
    (taskType === "DECIDE_RECOMMENDATION" &&
      taskPayload.repair_existing_state === true);
  const laneRoutingRerouteVersion =
    taskType === "ROUTE_LANE" &&
    typeof taskPayload.lane_routing_version === "string" &&
    taskPayload.lane_routing_version.trim() !== ""
      ? taskPayload.lane_routing_version.trim()
      : null;
  // A profile re-match is identified by the superseded match run it replaces, so a later
  // profile change (even back to an earlier version) gets its own re-match task.
  const supersededMatchRunId =
    taskType === "MATCH_PROFILE_EVIDENCE" &&
    typeof taskPayload.superseded_match_run_id === "string" &&
    taskPayload.superseded_match_run_id.trim() !== ""
      ? taskPayload.superseded_match_run_id.trim()
      : null;
  // One embedding task per requirement set: a new active set (a re-extraction) is a new task.
  const embeddingRequirementSetId =
    taskType === "PUBLISH_EMBEDDING" &&
    typeof taskPayload.embedding_requirement_set_id === "string" &&
    taskPayload.embedding_requirement_set_id.trim() !== ""
      ? taskPayload.embedding_requirement_set_id.trim()
      : null;
  // Each requirement-embedding repair round is its own task: a repeat repair of the same job version is not a no-op.
  const embeddingRepairSequence =
    taskType === "PUBLISH_EMBEDDING" && Number.isInteger(taskPayload.embedding_repair_seq) && Number(taskPayload.embedding_repair_seq) > 0
      ? Number(taskPayload.embedding_repair_seq)
      : null;
  // A gate rule change is a new task: the key carries the gate version the job was last gated under.
  const gateRuleVersion =
    taskType === "APPLY_HARD_GATES" &&
    typeof taskPayload.gate_rule_version === "string" &&
    taskPayload.gate_rule_version.trim() !== ""
      ? taskPayload.gate_rule_version.trim()
      : null;
  // A re-extraction of a version-stale active set is one task per stale set: a later stale set gets its own task.
  const staleRequirementSetId =
    taskType === "EXTRACT_DETERMINISTIC_REQUIREMENTS" &&
    typeof taskPayload.stale_requirement_set_id === "string" &&
    taskPayload.stale_requirement_set_id.trim() !== ""
      ? taskPayload.stale_requirement_set_id.trim()
      : null;
  const taskVariant = staleRequirementSetId
    ? `reextract-${staleRequirementSetId}`
    : embeddingRepairSequence !== null
    ? `repair-embedding-${embeddingRepairSequence}`
    : routingReplayVersion
    ? `repair-${routingReplayVersion}`
    : embeddingRequirementSetId
      ? `embed-${embeddingRequirementSetId}`
    : gateRuleVersion
      ? `gate-${gateRuleVersion}`
    : laneRoutingRerouteVersion
      ? `reroute-${laneRoutingRerouteVersion}`
      : supersededMatchRunId
        ? `rematch-${supersededMatchRunId}`
        : isRepairTask ? "repair" : undefined;
  const taskVersion = stageVersion(taskType);
  const taskKey = buildPipelineTaskKey(taskType, id, taskVersion, profileVersionId, taskVariant);
  const intent = createTaskIntentV2({
    workspaceId: context.workspaceId,
    taskType,
    stageVersion: taskVersion,
    producer: intentOptions?.producer ?? `stageTaskWorker:${taskType}`,
    requestId: intentOptions?.requestId ?? taskKey,
    triggerRevisionId: intentOptions?.triggerRevisionId,
    mode: intentOptions?.mode,
    payload: taskPayload,
  });
  const maxAttempts = MODEL_BACKED_STAGE_TASK_TYPES.has(taskType) ? 3 : 8;
  return { taskType, taskKey, payload: taskPayload, maxAttempts, intent };
}

/**
 * The seed's form of `enqueueStageTaskResult`: the same AI hold, archive guard, task identity and reopen paths, read
 * and written for the whole candidate list in a fixed number of round trips (the database is far from the worker).
 */
async function enqueueSeedCandidates(
  taskType: PipelineStageTaskType,
  candidates: ReadonlyArray<{ id: string; payload: Record<string, unknown> }>,
  client: QueryClient,
  context: WorkspaceContext,
  limit: number,
  includeTestFixtures: boolean,
): Promise<{ inserted: number; reopened: number; existing: number; skippedArchived: number }> {
  let eligible = candidates;
  // The job-lead rule of `enqueueStageTaskResult` for the whole list: a lead never reaches the AI queue and no task
  // is created for it. The seed query already filters leads before its cap; this holds even if it did not.
  if (taskType === AI_WORK_TASK_TYPE && eligible.length > 0) {
    const leads = new Set(await listLeadJobIds(client as any, context.workspaceId));
    eligible = eligible.filter((candidate) => !leads.has(String(candidate.payload.canonical_job_id)));
  }
  if (taskType === AI_WORK_TASK_TYPE && eligible.length > 0) {
    const allowed = await jobVersionsThatMayReceiveAiWork(
      client as any, context.workspaceId, eligible.map((candidate) => candidate.id), readAiWorkSettings());
    eligible = eligible.filter((candidate) => allowed.has(candidate.id));
  }

  const jobVersionIdOf = (payload: Record<string, unknown>) =>
    typeof payload.job_version_id === "string" ? payload.job_version_id : null;
  const jobVersionIds = [...new Set(eligible.map((candidate) => jobVersionIdOf(candidate.payload))
    .filter((value): value is string => value !== null))];
  type SeedTarget = StageArtifactContext & { job_version_id: string; archived_at: Date | string | null; is_test_fixture: boolean | null };
  const contexts = new Map<string, SeedTarget>();
  if (jobVersionIds.length > 0) {
    const { rows } = await client.query<SeedTarget>(
      `SELECT jv.id::text AS job_version_id,
              jv.active_requirement_set_id,
              jv.content_hash,
              c.latest_match_run_id,
              c.latest_deterministic_decision_id,
              c.archived_at,
              c.is_test_fixture
       FROM job_versions jv
       JOIN canonical_jobs c
         ON c.workspace_id = jv.workspace_id
        AND c.id = jv.canonical_job_id
       WHERE jv.workspace_id = $1
         AND jv.id = ANY($2::uuid[])`,
      [context.workspaceId, jobVersionIds],
    );
    for (const row of rows) contexts.set(row.job_version_id, row);
  }
  const archived = (payload: Record<string, unknown>) =>
    Boolean(contexts.get(jobVersionIdOf(payload) ?? "")?.archived_at);
  const notArchived = eligible.filter((candidate) => !archived(candidate.payload));
  const skippedArchived = eligible.length - notArchived.length;
  // The seed query already excludes fixtures; this holds even if one of them forgot to.
  const live = includeTestFixtures
    ? notArchived
    : notArchived.filter((candidate) => contexts.get(jobVersionIdOf(candidate.payload) ?? "")?.is_test_fixture !== true);
  if (live.length === 0) return { inserted: 0, reopened: 0, existing: 0, skippedArchived };

  let activeProfileId: string | undefined;
  if (taskType === "MATCH_PROFILE_EVIDENCE" &&
      live.some((candidate) => !optionalSeedString(candidate.payload.profile_version_id))) {
    activeProfileId = await resolveActiveProfileVersionId(client as any, context);
  } else if (taskType === "DECIDE_RECOMMENDATION") {
    const { rows } = await client.query<{ id: string }>(
      `SELECT pv.id FROM profile_versions pv
        WHERE pv.workspace_id = $1 AND pv.status = 'ACTIVE'
        ORDER BY pv.created_at DESC LIMIT 1`,
      [context.workspaceId],
    );
    activeProfileId = rows[0]?.id;
  }

  const inputs = live.map((candidate) => {
    let payload = candidate.payload;
    let profileVersionId: string | undefined;
    if (taskType === "MATCH_PROFILE_EVIDENCE") {
      profileVersionId = optionalSeedString(payload.profile_version_id) ?? activeProfileId;
      payload = { ...payload, profile_version_id: profileVersionId };
    } else if (taskType === "DECIDE_RECOMMENDATION" && activeProfileId) {
      profileVersionId = activeProfileId;
      payload = { ...payload, profile_version_id: profileVersionId };
    }
    payload = withArtifactContext(taskType, payload, contexts.get(jobVersionIdOf(payload) ?? ""));
    return buildStageTaskInput(taskType, candidate.id, payload, context, profileVersionId);
  });
  return { ...(await enqueuePipelineTasks(inputs, client as any, { context, limit })), skippedArchived };
}

function optionalSeedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function stageVersion(taskType: PipelineStageTaskType): string {
  const version = pipelineTaskStageVersion(taskType);
  if (!version) throw new Error(`Unsupported pipeline task type: ${taskType}`);
  return version;
}

function requiredSeedValue(row: Record<string, unknown>, field: string): string {
  const value = row[field];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`Seed query did not return required ${field} for a pipeline task.`);
  }
  return value;
}

/**
 * Excludes a job version whose task of this type is blocked on missing posting content. Such a
 * task resumes when the content is normalized into a new version; re-selecting it only fills a
 * bounded seed slot, so later stages (re-matching included) would never be reached.
 */
function notBlockedOnJobContentSql(taskType: PipelineStageTaskType): string {
  return `NOT EXISTS (
           SELECT 1
           FROM pipeline_tasks blocked
           WHERE blocked.workspace_id = c.workspace_id
             AND blocked.task_type = '${taskType}'
             AND blocked.status = 'BLOCKED_DEPENDENCY'
             AND blocked.blocked_on = 'JOB_CONTENT'
             AND blocked.payload->>'job_version_id' = jv.id::text
         )`;
}

/**
 * One seed step. It always runs, whatever the time already spent: every stage's share of the seeding is guaranteed,
 * and a step costs a fixed number of round trips. Work already stored under the same identity does not keep the
 * candidates behind it from being seeded (`seedPastQueuedWork`).
 */
async function selectAndEnqueue(
  client: QueryClient,
  ctx: WorkspaceContext,
  summary: SeedPipelineTasksSummary,
  taskType: PipelineStageTaskType,
  sql: string,
  params: unknown[],
  build: (row: Record<string, unknown>) => { id: string; payload: Record<string, unknown> },
  enabledTypes?: Set<PipelineStageTaskType>,
  includeTestFixtures = false,
  seedScope: { jobVersionIds?: readonly string[]; observationIds?: readonly string[] } = {},
  maxSeedPerType = 200,
): Promise<void> {
  if (enabledTypes && !enabledTypes.has(taskType)) return;
  // The live-job scope sits inside the query, before its LIMIT. Only the observation seed has no canonical job.
  const liveQuery = taskType === "NORMALIZE_OBSERVATION"
    ? { sql, params }
    : applyLiveJobScope(sql, params, { includeTestFixtures });
  if (summary.selectedCandidates) {
    // Select only: the same query, scope and builder as the real seed, read once and never enqueued.
    const readLimit = summary.selectOnlyReadLimit ?? SELECT_ONLY_READ_LIMIT;
    const limited = withSeedLimit(liveQuery.sql, liveQuery.params, readLimit);
    const scopedQuery = scopeSeedQuery(limited.sql, limited.params, seedScope, readLimit);
    const { rows } = await client.query<Record<string, unknown>>(scopedQuery.sql, scopedQuery.params);
    for (const row of rows) summary.selectedCandidates.push({ taskType, ...build(row) });
    if (rows.length >= readLimit && !(summary.selectLimitHits ??= []).includes(taskType)) summary.selectLimitHits.push(taskType);
    return;
  }
  let skippedArchived = 0;
  const result = await seedPastQueuedWork(maxSeedPerType, async (readLimit, slots) => {
    const limited = withSeedLimit(liveQuery.sql, liveQuery.params, readLimit);
    const scopedQuery = scopeSeedQuery(limited.sql, limited.params, seedScope, readLimit);
    const { rows } = await client.query<Record<string, unknown>>(scopedQuery.sql, scopedQuery.params);
    const look = await enqueueSeedCandidates(taskType, rows.map(build), client, ctx, slots, includeTestFixtures);
    skippedArchived = look.skippedArchived;
    return { ...look, read: rows.length };
  });
  if (result.inserted + result.existing + skippedArchived === 0) return;
  summary.byType[taskType] ??= { inserted: 0, existing: 0 };
  summary.byType[taskType].inserted += result.inserted;
  summary.byType[taskType].existing += result.existing;
  summary.inserted += result.inserted;
  summary.existing += result.existing;
  summary.skippedArchived += skippedArchived;
}

/** The identity of the work that follows a lift: one per gate decision since it, so a later answer or re-gate is new work. */
function liftGenerationSql(): string {
  return `(SELECT 'GATE_LIFT:' || latest.id::text FROM gate_decisions latest
            WHERE latest.workspace_id = c.workspace_id AND latest.canonical_job_id = c.id
            ORDER BY latest.created_at DESC, latest.id DESC LIMIT 1)`;
}

/** The generation a gate task gives its successors when the job waits because a re-gate lifted it; otherwise null. */
async function liftedRepairGeneration(
  clientOrPool: pg.Pool | pg.PoolClient,
  ctx: WorkspaceContext,
  jobVersionId: string,
): Promise<string | null> {
  const { rows } = await (clientOrPool as QueryClient).query<{ generation: string | null }>(
    `SELECT ${liftGenerationSql()} AS generation
       FROM canonical_jobs c
      WHERE c.workspace_id = $1 AND c.latest_job_version_id = $2::uuid AND ${liftedAwaitingRematchSql("c")}`,
    [ctx.workspaceId, jobVersionId],
  );
  return rows[0]?.generation ?? null;
}

/**
 * Open tasks that will themselves move a lifted job on towards its re-match. Any other open task (an AI step, blocked or
 * not, or an availability read that may not be due for days) does not hold the lift's own step back.
 */
const LIFT_MOVING_TASK_TYPES: readonly PipelineStageTaskType[] = [
  "APPLY_HARD_GATES", "EXTRACT_DETERMINISTIC_REQUIREMENTS", "PUBLISH_EMBEDDING", "ROUTE_LANE", "MATCH_PROFILE_EVIDENCE",
];

/**
 * The decision step (an unroutable verification) is also held by an open decision of its own. A blocked decision does not
 * hold it: it waits for a match this job will not get before the owner answers.
 */
function liftStepHeldBySql(step: PipelineStageTaskType, taskAlias: string): string {
  const moving = `(${taskAlias}.task_type IN (${LIFT_MOVING_TASK_TYPES.map((type) => `'${type}'`).join(", ")})
                AND ${taskAlias}.status IN ('PENDING', 'RUNNING', 'RETRY_WAIT', 'BLOCKED_DEPENDENCY'))`;
  if (step !== "DECIDE_RECOMMENDATION") return moving;
  return `(${moving} OR (${taskAlias}.task_type = 'DECIDE_RECOMMENDATION'
                AND ${taskAlias}.status IN ('PENDING', 'RUNNING', 'RETRY_WAIT')))`;
}

/**
 * A job a re-gate lifted out of rejection gets the step the gate task would have queued. The tasks of its earlier run can
 * suppress the ordinary seeds, so the identity is the lift's own. Not while a task that moves the job on is still open
 * (LIFT_MOVING_TASK_TYPES), so no second copy of a step is queued.
 */
async function seedLiftedNextSteps(
  client: QueryClient,
  ctx: WorkspaceContext,
  summary: SeedPipelineTasksSummary,
  options: {
    canonicalJobIds: readonly string[] | null;
    maxPerType: number;
    enabledTypes?: Set<PipelineStageTaskType>;
    includeTestFixtures?: boolean;
    seedScope?: { jobVersionIds?: readonly string[]; observationIds?: readonly string[] };
  },
): Promise<void> {
  const steps: Array<[PipelineStageTaskType, string]> = [
    ["PUBLISH_EMBEDDING", `(COALESCE(c.processing_state, c.processing_status) = 'PREQUALIFIED' OR ${ROUTABLE_VERIFICATION_SQL})`],
    ["DECIDE_RECOMMENDATION", `(COALESCE(c.processing_state, c.processing_status) = 'NEEDS_VERIFICATION' AND NOT COALESCE(${ROUTABLE_VERIFICATION_SQL}, FALSE))`],
  ];
  for (const [taskType, stateSql] of steps) {
    await selectAndEnqueue(
      client,
      ctx,
      summary,
      taskType,
      `SELECT c.id AS canonical_job_id, jv.id AS job_version_id, ${liftGenerationSql()} AS generation
       FROM canonical_jobs c
       JOIN job_versions jv ON jv.workspace_id = c.workspace_id AND jv.id = c.latest_job_version_id
       WHERE c.workspace_id = $1
         AND ($3::uuid[] IS NULL OR c.id = ANY($3::uuid[]))
         AND ${stateSql}
         AND ${liftedAwaitingRematchSql("c")}
         AND NOT EXISTS (
           SELECT 1 FROM pipeline_tasks open_task
            WHERE open_task.workspace_id = c.workspace_id
              AND open_task.payload->>'job_version_id' = jv.id::text
              AND ${liftStepHeldBySql(taskType, "open_task")})
         AND ${notBlockedOnJobContentSql(taskType)}
       ORDER BY jv.observed_at ASC
       LIMIT $2`,
      [ctx.workspaceId, options.maxPerType, options.canonicalJobIds],
      (row) => ({
        id: requiredSeedValue(row, "job_version_id"),
        payload: {
          canonical_job_id: requiredSeedValue(row, "canonical_job_id"),
          job_version_id: requiredSeedValue(row, "job_version_id"),
          reprocess_existing_state: true,
          repair_existing_state: true,
          repair_generation: requiredSeedValue(row, "generation"),
        },
      }),
      options.enabledTypes,
      options.includeTestFixtures,
      options.seedScope,
      options.maxPerType,
    );
  }
}

/**
 * For a re-gate run outside a worker pass (scripts/regate_job_ids.ts): queues the next step of those of the given jobs the
 * re-gate lifted out of rejection. Returns how many tasks were queued.
 */
export async function queueLiftedNextSteps(
  db: pg.Pool | pg.PoolClient,
  context: WorkspaceContext,
  canonicalJobIds: readonly string[],
): Promise<number> {
  if (canonicalJobIds.length === 0) return 0;
  const summary: SeedPipelineTasksSummary = {
    inserted: 0, existing: 0, deferredByBudget: 0, timeBudgetExceeded: false, byType: {}, skippedArchived: 0,
  };
  await seedLiftedNextSteps(db as unknown as QueryClient, context, summary, {
    canonicalJobIds, maxPerType: canonicalJobIds.length,
  });
  return summary.inserted;
}

export async function seedRecoverablePipelineTasks(
  clientOrPool?: pg.Pool | pg.PoolClient,
  options: {
    context?: WorkspaceContext;
    maxSeedPerType?: number;
    taskTypes?: PipelineStageTaskType[];
    jobVersionIds?: readonly string[];
    observationIds?: readonly string[];
    includeRoutingDeferred?: boolean;
    includeTestFixtures?: boolean;
    routingDeferredReplayVersion?: string;
    timeBudgetMs?: number;
    /**
     * Read what the seeds would select and enqueue nothing: no seed task, no reopened blocked decision, no availability
     * recheck. The candidates are returned in `summary.selectedCandidates`. Only the lane configuration read may seed an empty
     * registry, as in a real run.
     */
    selectOnly?: boolean;
    /** With `selectOnly`: a lower read limit per seed than SELECT_ONLY_READ_LIMIT (tests only). */
    selectOnlyReadLimit?: number;
    /** The running gate version; defaults to GATE_VERSION. Injectable so the unparseable-version path is testable. */
    gateVersion?: string;
  } = {}
): Promise<SeedPipelineTasksSummary> {
  const pool = clientOrPool || defaultPool;
  const ownsClient = isPool(pool);
  const client = ownsClient ? await pool.connect() : pool;
  const summary: SeedPipelineTasksSummary = {
    inserted: 0,
    existing: 0,
    deferredByBudget: 0,
    timeBudgetExceeded: false,
    skippedArchived: 0,
    byType: {},
    ...(options.selectOnly ? { selectedCandidates: [], selectOnlyReadLimit: options.selectOnlyReadLimit ?? SELECT_ONLY_READ_LIMIT } : {}),
  };
  const maxPerType = options.maxSeedPerType ?? 200;
  const timeBudgetMs = Math.max(1, Math.min(options.timeBudgetMs ?? 15_000, 60_000));
  const deadlineAt = Date.now() + timeBudgetMs;
  // Technical routing failures are machine-recoverable by default. Terminal
  // POLICY_NO_MATCH outcomes are excluded below unless a lane revision changed.
  const includeRoutingDeferred = options.includeRoutingDeferred !== false;
  const includeTestFixtures = options.includeTestFixtures === true;
  let routingDeferredReplayVersion = options.routingDeferredReplayVersion?.trim() || "";
  const enabledTypes: Set<PipelineStageTaskType> | undefined = options.taskTypes
    ? new Set<PipelineStageTaskType>(options.taskTypes)
    : undefined;
  const seedScope = {
    jobVersionIds: options.jobVersionIds,
    observationIds: options.observationIds,
  };

  try {
    const ctx = options.context ?? (await resolveWorkspaceContext(client as any));
    const laneRoutingSeedTypes: PipelineStageTaskType[] = ["ROUTE_LANE", "ENQUEUE_EXPLANATION"];
    const needsLaneRoutingVersion = !enabledTypes || laneRoutingSeedTypes.some((type) => enabledTypes.has(type));
    // Registry-backed routing version, independent of lane budgets. Null when lanes come from FILES.
    let laneRoutingVersion: string | null = null;
    if (!routingDeferredReplayVersion || needsLaneRoutingVersion) {
      // A select-only run never seeds the lane registry: seeding upserts lane revisions with their own BEGIN / COMMIT on this
      // connection, which would commit a caller's simulated transaction. Without registry lanes it refuses instead.
      const lanes = await loadWorkspaceLanesConfig(client as any, { context: ctx, seedIfEmpty: !options.selectOnly });
      if (options.selectOnly && lanes.source !== "LANE_REGISTRY_DB") {
        throw new Error("Refusing: the workspace has no active lanes in its lane registry, so the seeds cannot be read without seeding it; nothing was changed. Seed the registry first.");
      }
      if (!routingDeferredReplayVersion) {
        routingDeferredReplayVersion = lanes.config.version || "routing_deferred_replay_v1";
      }
      laneRoutingVersion = lanes.source === "LANE_REGISTRY_DB" ? lanes.routingVersion ?? null : null;
    }
    const readinessViewAvailable = !enabledTypes || enabledTypes.has("DECIDE_RECOMMENDATION")
      ? await applicationReadinessViewAvailable(client as pg.PoolClient)
      : false;
    const readinessRefreshPredicate = readinessViewAvailable
      ? `EXISTS (
          SELECT 1
          FROM v_application_readiness_current readiness_refresh
          WHERE readiness_refresh.workspace_id = c.workspace_id
            AND readiness_refresh.canonical_job_id = c.id
            AND readiness_refresh.job_version_id::text = COALESCE(c.latest_job_version_id, jv.id)::text
            AND (
              readiness_refresh.application_readiness IS NULL
              OR readiness_refresh.readiness_reason_codes && ARRAY[
                'READINESS_EVIDENCE_STALE',
                'READINESS_FINGERPRINT_STALE',
                'READINESS_CONTEXT_STALE'
              ]::text[]
              OR (
                'READINESS_EVIDENCE_EXPIRED' = ANY(readiness_refresh.readiness_reason_codes)
                AND readiness_refresh.readiness_expires_at IS NOT NULL
                AND NULLIF(readiness_refresh.application_readiness->>'evaluated_at', '')::timestamptz
                  < readiness_refresh.readiness_expires_at
              )
            )
        )`
      : "FALSE";

    // Leads are filtered before the cap, so they take no seed slot.
    const leadIds = await listLeadJobIds(client as any, ctx.workspaceId);
    // The seed leaves out jobs hidden by a passed closing date, so they take none of its slots.
    const closingDatePassedIds = await listClosingDatePassedJobIds(client as any, ctx.workspaceId);

    const aiWork = readAiWorkSettings();
    // Seed AI enqueue first. Jobs matched and decided outside the task chain (rematch and replay
    // scripts) reach the AI queue only through this seed, and it is the last stage before Apply Now.
    // Every step runs even after the time budget is spent; the order still decides which tasks are created first.
    // Nothing is seeded while AI work is held. The cut-off filters before the cap, so jobs below it take no slot.
    if (aiWork.mode === "OPEN") await selectAndEnqueue(
      client as any,
      ctx,
      summary,
      "ENQUEUE_EXPLANATION",
      `SELECT c.id AS canonical_job_id,
              COALESCE(c.latest_job_version_id, jv.id) AS job_version_id,
              last_deferral.budget_run_id::text AS deferred_budget_run_id,
              last_lead_row.id::text AS lead_superseded_queue_id
       FROM canonical_jobs c
       LEFT JOIN LATERAL (
         SELECT id
         FROM job_versions
         WHERE workspace_id = c.workspace_id AND canonical_job_id = c.id
         ORDER BY observed_at DESC
         LIMIT 1
       ) jv ON TRUE
       LEFT JOIN LATERAL (
         SELECT deferral.budget_run_id
         FROM evaluation_budget_deferrals deferral
         WHERE deferral.workspace_id = c.workspace_id
           AND deferral.canonical_job_id = c.id
           AND deferral.job_version_id = COALESCE(c.latest_job_version_id, jv.id)
         ORDER BY deferral.created_at DESC, deferral.id DESC
         LIMIT 1
       ) last_deferral ON TRUE
       LEFT JOIN LATERAL (
         SELECT queue.id
         FROM evaluation_queue queue
         WHERE queue.workspace_id = c.workspace_id
           AND queue.canonical_job_id = c.id
           AND queue.job_version_id = COALESCE(c.latest_job_version_id, jv.id)
           AND queue.status = 'SUPERSEDED'
           AND strpos(queue.last_error, $6::text) > 0
         ORDER BY queue.enqueued_at DESC, queue.id DESC
         LIMIT 1
       ) last_lead_row ON TRUE
       WHERE c.workspace_id = $1
         AND COALESCE(c.processing_state, c.processing_status) IN ('LANE_ROUTED', 'MATCHED', 'QUEUED_FOR_AI', 'DEFERRED_BUDGET')
         AND COALESCE(c.recommendation_eligibility, 'VERIFY') = 'ELIGIBLE'
         -- AI evaluation is for Apply Now outcomes only; TRACK is excluded by design.
         AND c.recommendation_outcome IN (${AI_EVALUATION_OUTCOMES_SQL})
         AND c.recommendation_requirement_score > $3::numeric
         AND c.recommendation_score_policy = $4::text
         AND NOT (c.id = ANY($5::uuid[]))
         AND COALESCE(c.latest_job_version_id, jv.id) IS NOT NULL
         AND EXISTS (
           SELECT 1
           FROM job_versions target_jv
           JOIN profile_versions current_profile
             ON current_profile.workspace_id = target_jv.workspace_id
            AND current_profile.status = 'ACTIVE'
           JOIN match_runs current_match
             ON current_match.workspace_id = c.workspace_id
            AND current_match.canonical_job_id = c.id
            AND current_match.id = c.latest_match_run_id
            AND current_match.job_version_id = target_jv.id
            AND current_match.profile_version_id = current_profile.id
            AND current_match.requirement_set_id = target_jv.active_requirement_set_id
            AND current_match.job_content_hash = target_jv.content_hash
            AND current_match.context_fingerprint IS NOT NULL
            AND current_match.status = 'COMPLETED'
           -- A decision that predates the current match is allowed: the ENQUEUE task queues a
           -- DECIDE_RECOMMENDATION and waits for it instead of enqueueing nothing.
           WHERE target_jv.workspace_id = c.workspace_id
             AND target_jv.id = COALESCE(c.latest_job_version_id, jv.id)
         )
         AND NOT EXISTS (
           SELECT 1
           FROM ai_evaluations ae
           WHERE ae.workspace_id = c.workspace_id
             AND ae.canonical_job_id = c.id
             AND ae.job_version_id = COALESCE(c.latest_job_version_id, jv.id)
             AND ae.profile_version_id IS NOT DISTINCT FROM (
               SELECT pv.id
               FROM profile_versions pv
               WHERE pv.workspace_id = c.workspace_id
                 AND pv.status = 'ACTIVE'
               ORDER BY pv.created_at DESC
               LIMIT 1
             )
             AND ae.match_run_id = c.latest_match_run_id
             AND ae.deterministic_decision_id = c.latest_deterministic_decision_id
             AND ae.job_content_hash IS NOT DISTINCT FROM (
               SELECT target_jv.content_hash
               FROM job_versions target_jv
               WHERE target_jv.workspace_id = c.workspace_id
                 AND target_jv.id = COALESCE(c.latest_job_version_id, jv.id)
             )
             AND ae.context_fingerprint IS NOT NULL
         )
       ORDER BY c.updated_at ASC
       LIMIT $2`,
      [
        ctx.workspaceId,
        maxPerType,
        ...(aiWork.mode === "OPEN" ? [aiWork.scoreCutoff, aiWork.scorePolicy] : [null, null]),
        [...leadIds, ...closingDatePassedIds],
        LEAD_QUEUE_NOTE,
      ],
      (row) => ({
        id: requiredSeedValue(row, "job_version_id"),
        payload: {
          canonical_job_id: requiredSeedValue(row, "canonical_job_id"),
          job_version_id: requiredSeedValue(row, "job_version_id"),
          // The routing version is part of the task identity, so enqueue is retried once per
          // lane routing content and never after a budget-only lane revision.
          ...(laneRoutingVersion ? { lane_routing_version: laneRoutingVersion } : {}),
          // The job's latest AI budget deferral is part of the task context (queue_budget_run_id
          // is a context-fingerprint key): a job deferred for budget gets one new enqueue attempt
          // in a later pass (a new budget run) instead of being stranded behind its completed
          // task. The enqueuer still applies the lane budget to that attempt.
          ...(typeof row.deferred_budget_run_id === "string" && row.deferred_budget_run_id !== ""
            ? { queue_budget_run_id: row.deferred_budget_run_id }
            : {}),
          // A queue row superseded because the job was a lead: once it is not one, the same context must run again.
          ...(typeof row.lead_superseded_queue_id === "string"
            ? { lead_superseded_queue_id: row.lead_superseded_queue_id }
            : {}),
        },
      }),
      enabledTypes,
      includeTestFixtures,
    seedScope,
    maxPerType,
    );

    await selectAndEnqueue(
      client as any,
      ctx,
      summary,
      "NORMALIZE_OBSERVATION",
      `SELECT obs.id AS observation_id,
              obs.job_version_id AS job_version_id
       FROM raw_job_observations obs
       WHERE obs.workspace_id = $1
         AND obs.job_version_id IS NULL
         AND COALESCE(obs.processing_status, 'PENDING') = 'PENDING'
       ORDER BY obs.retrieved_at ASC, obs.id ASC
       LIMIT $2`,
      [ctx.workspaceId, maxPerType],
      (row) => ({
        id: requiredSeedValue(row, "observation_id"),
        payload: { observation_id: requiredSeedValue(row, "observation_id") },
      }),
      enabledTypes,
      includeTestFixtures,
    seedScope,
    maxPerType,
    );

    await selectAndEnqueue(
      client as any,
      ctx,
      summary,
      "EXTRACT_DETERMINISTIC_REQUIREMENTS",
      `SELECT c.id AS canonical_job_id,
              jv.id AS job_version_id,
              COALESCE(c.processing_state, c.processing_status) <> 'RAW_STAGED' AS repair_existing_state,
              -- The completed extraction was made by an older extractor version: re-extract (reprocess).
              EXISTS (
                SELECT 1
                FROM job_version_pipeline_state stale_ps
                WHERE stale_ps.workspace_id = c.workspace_id AND stale_ps.job_version_id = jv.id
                  AND stale_ps.current_stage = 'REQUIREMENTS_EXTRACTED' AND stale_ps.stage_status = 'COMPLETED'
              ) AS extractor_version_stale
       FROM canonical_jobs c
       JOIN job_versions jv
         ON jv.workspace_id = c.workspace_id
        AND jv.id = COALESCE(c.latest_job_version_id, (
          SELECT jv2.id
          FROM job_versions jv2
          WHERE jv2.workspace_id = c.workspace_id
            AND jv2.canonical_job_id = c.id
          ORDER BY jv2.observed_at DESC
          LIMIT 1
        ))
       WHERE c.workspace_id = $1
         AND COALESCE(c.processing_state, c.processing_status) IN (
           'RAW_STAGED', 'PREQUALIFIED', 'LANE_ROUTED', 'ROUTING_DEFERRED', 'MATCHED',
           'QUEUED_FOR_AI', 'EVALUATING', 'AI_EVALUATED', 'EVALUATED'
         )
         AND NOT EXISTS (
           SELECT 1
           FROM job_version_pipeline_state ps
           JOIN requirement_extraction_runs rer
             ON rer.workspace_id = ps.workspace_id
            AND rer.job_version_id = ps.job_version_id
            AND rer.run_type = 'DETERMINISTIC'
            AND rer.status = 'COMPLETED'
            AND jv.active_requirement_set_id IS NOT NULL
            AND rer.requirement_set_id = jv.active_requirement_set_id
           JOIN requirement_sets active_set
             ON active_set.workspace_id = rer.workspace_id AND active_set.id = rer.requirement_set_id
           JOIN requirement_set_identities active_identity
             ON active_identity.workspace_id = active_set.workspace_id AND active_identity.id = active_set.requirement_identity_id
            -- A completed extraction counts only if the current extractor version made it.
            AND active_identity.deterministic_extractor_version = $3
           WHERE ps.workspace_id = c.workspace_id
             AND ps.job_version_id = jv.id
             AND ps.current_stage = 'REQUIREMENTS_EXTRACTED'
             AND ps.stage_status = 'COMPLETED'
         )
         -- A version blocked on missing posting content is resumed when that content is
         -- normalized; re-seeding it would only re-block it and repeat its error history.
         AND NOT EXISTS (
           SELECT 1
           FROM pipeline_tasks blocked
           WHERE blocked.workspace_id = c.workspace_id
             AND blocked.task_type = 'EXTRACT_DETERMINISTIC_REQUIREMENTS'
             AND blocked.status = 'BLOCKED_DEPENDENCY'
             AND blocked.blocked_on = 'JOB_CONTENT'
             AND blocked.payload->>'job_version_id' = jv.id::text
         )
       ORDER BY jv.observed_at ASC
       LIMIT $2`,
      [ctx.workspaceId, maxPerType, DETERMINISTIC_EXTRACTOR_VERSION],
      (row) => ({
        id: requiredSeedValue(row, "job_version_id"),
        payload: {
          canonical_job_id: requiredSeedValue(row, "canonical_job_id"),
          job_version_id: requiredSeedValue(row, "job_version_id"),
          ...(row.repair_existing_state === true ? { repair_existing_state: true } : {}),
          // Task key carries the extractor version, so a new version is a new task; it must recompute.
          ...(row.extractor_version_stale === true ? { reprocess: true } : {}),
        },
      }),
      enabledTypes,
      includeTestFixtures,
    seedScope,
    maxPerType,
    );

    await selectAndEnqueue(
      client as any,
      ctx,
      summary,
      "APPLY_HARD_GATES",
      `SELECT c.id AS canonical_job_id, jv.id AS job_version_id
       FROM canonical_jobs c
       JOIN job_versions jv
         ON jv.workspace_id = c.workspace_id
        AND jv.id = COALESCE(c.latest_job_version_id, (
          SELECT jv2.id
          FROM job_versions jv2
          WHERE jv2.workspace_id = c.workspace_id
            AND jv2.canonical_job_id = c.id
          ORDER BY jv2.observed_at DESC
          LIMIT 1
        ))
       WHERE c.workspace_id = $1
         AND COALESCE(c.processing_state, c.processing_status) = 'RAW_STAGED'
         AND EXISTS (
           SELECT 1
           FROM job_version_pipeline_state ps
           JOIN requirement_extraction_runs rer
             ON rer.workspace_id = ps.workspace_id
            AND rer.job_version_id = ps.job_version_id
            AND rer.run_type = 'DETERMINISTIC'
            AND rer.status = 'COMPLETED'
            AND jv.active_requirement_set_id IS NOT NULL
            AND rer.requirement_set_id = jv.active_requirement_set_id
           WHERE ps.workspace_id = c.workspace_id
             AND ps.job_version_id = jv.id
             AND ps.current_stage = 'REQUIREMENTS_EXTRACTED'
             AND ps.stage_status = 'COMPLETED'
         )
       ORDER BY jv.observed_at ASC
       LIMIT $2`,
      [ctx.workspaceId, maxPerType],
      (row) => ({
        id: requiredSeedValue(row, "job_version_id"),
        payload: {
          canonical_job_id: requiredSeedValue(row, "canonical_job_id"),
          job_version_id: requiredSeedValue(row, "job_version_id"),
          ...(row.reprocess_existing_state === true ? { reprocess_existing_state: true } : {}),
        },
      }),
      enabledTypes,
      includeTestFixtures,
    seedScope,
    maxPerType,
    );

    // The running gate version is parsed here, not in SQL: Postgres does not guarantee AND short-circuit, so a
    // bad running version could make the cast error instead of selecting nothing. Unparseable: no query at all
    // (an empty type set makes selectAndEnqueue return before querying).
    const runningGateVersion = options.gateVersion ?? GATE_VERSION;
    const runningGateVersionParses = /^(gate-)?[0-9]{1,17}([-.][0-9]{1,17})*$/.test(runningGateVersion);
    if (!runningGateVersionParses) console.warn("APPLY_HARD_GATES version seed skipped: the running gate version does not parse as a dotted number.");
    const gateVersionSeedTypes = runningGateVersionParses ? enabledTypes : new Set<PipelineStageTaskType>();
    // Jobs last gated under an older gate version get a stamp-only version refresh, bounded by
    // the per-type cap. The task key carries the gate version, so an unchanged version enqueues nothing.
    await selectAndEnqueue(
      client as any,
      ctx,
      summary,
      "APPLY_HARD_GATES",
      `SELECT c.id AS canonical_job_id, jv.id AS job_version_id
       FROM canonical_jobs c
       JOIN job_versions jv
         ON jv.workspace_id = c.workspace_id
        AND jv.id = COALESCE(c.latest_job_version_id, (
          SELECT jv2.id FROM job_versions jv2
           WHERE jv2.workspace_id = c.workspace_id AND jv2.canonical_job_id = c.id
           ORDER BY jv2.observed_at DESC LIMIT 1))
       JOIN LATERAL (
         SELECT gate.gate_version
         FROM gate_decisions gate
         WHERE gate.workspace_id = c.workspace_id AND gate.job_version_id = jv.id
         ORDER BY gate.created_at DESC, gate.id DESC
         LIMIT 1
       ) latest_gate ON TRUE
       WHERE c.workspace_id = $1
         AND c.archived_at IS NULL
         AND ($4::boolean OR c.is_test_fixture IS NOT TRUE)
         AND COALESCE(c.processing_state, c.processing_status) NOT IN ('RAW_STAGED', 'MANUALLY_REMOVED')
         -- The gate skips a job whose posting is incomplete or has no source content; selecting it would only
         -- refill the cap every run.
         AND c.description_quality_status = 'COMPLETE'
         AND ${sourceContentEvidencePredicate("c.workspace_id", "jv.id")}
         -- "Older than", not "different from": a job a newer worker (desktop, rollback target) gated under a
         -- newer version is never reopened. A stored version that does not parse as a dotted number (segments of
         -- 1 to 17 digits, so the bigint cast cannot overflow) counts as older. The running version ($3) is
         -- parsed in JS before this query is issued; an unparseable one selects nothing.
         AND CASE WHEN latest_gate.gate_version ~ '^(gate-)?[0-9]{1,17}([-.][0-9]{1,17})*$'
             THEN regexp_split_to_array(regexp_replace(latest_gate.gate_version, '^gate-', ''), '[-.]')::bigint[]
                  < regexp_split_to_array(regexp_replace($3::text, '^gate-', ''), '[-.]')::bigint[]
             ELSE TRUE END
         -- One forced gate per job version: skip a job that already has a gate task in flight (for example the
         -- successor of a forced re-extraction).
         AND NOT EXISTS (
           SELECT 1 FROM pipeline_tasks inflight
            WHERE inflight.workspace_id = c.workspace_id AND inflight.task_type = 'APPLY_HARD_GATES'
              AND inflight.status IN ('PENDING', 'RUNNING', 'RETRY_WAIT', 'BLOCKED_DEPENDENCY')
              AND inflight.payload->>'job_version_id' = jv.id::text)
       ORDER BY jv.observed_at ASC
       LIMIT $2`,
      [ctx.workspaceId, maxPerType, runningGateVersion, includeTestFixtures],
      (row) => ({
        id: requiredSeedValue(row, "job_version_id"),
        payload: {
          canonical_job_id: requiredSeedValue(row, "canonical_job_id"),
          job_version_id: requiredSeedValue(row, "job_version_id"),
          // Stamp-only refresh: the handler (gate 11.6, #275) records the new gate version without clearing
          // lane, match, decision or ranking state. Never force_policy_recalculation here.
          version_refresh: true,
          gate_rule_version: runningGateVersion,
        },
      }),
      gateVersionSeedTypes,
      includeTestFixtures,
      seedScope,
      maxPerType,
    );

    await selectAndEnqueue(
      client as any,
      ctx,
      summary,
      "EXTRACT_QUOTED_REQUIREMENTS",
      `SELECT c.id AS canonical_job_id, jv.id AS job_version_id
       FROM canonical_jobs c
       JOIN job_versions jv ON jv.workspace_id = c.workspace_id AND jv.id = c.latest_job_version_id
       WHERE c.workspace_id = $1
          AND COALESCE(c.processing_state, c.processing_status) IN ('PREQUALIFIED', 'ROUTING_DEFERRED')
         AND NOT EXISTS (
           SELECT 1
           FROM job_version_pipeline_state ps
           JOIN requirement_extraction_runs rer
             ON rer.workspace_id = ps.workspace_id
            AND rer.job_version_id = ps.job_version_id
            AND rer.run_type = 'LLM_QUOTED'
            AND rer.status = 'COMPLETED'
            AND jv.active_requirement_set_id IS NOT NULL
            AND rer.requirement_set_id = jv.active_requirement_set_id
           WHERE ps.workspace_id = c.workspace_id
             AND ps.job_version_id = jv.id
             AND ps.current_stage = 'REQUIREMENTS_EXTRACTED'
             AND ps.stage_status = 'COMPLETED'
         )
         AND ${notBlockedOnJobContentSql("EXTRACT_QUOTED_REQUIREMENTS")}
       ORDER BY jv.observed_at ASC
       LIMIT $2`,
      [ctx.workspaceId, maxPerType],
      (row) => ({
        id: requiredSeedValue(row, "job_version_id"),
        payload: { canonical_job_id: requiredSeedValue(row, "canonical_job_id"), job_version_id: requiredSeedValue(row, "job_version_id") },
      }),
      enabledTypes,
      includeTestFixtures,
    seedScope,
    maxPerType,
    );

    // A job whose ACTIVE requirement set has a requirement with no embedding input, or an input with no
    // published embedding in the configured primary space, gets its embeddings published (one task per set,
    // idempotent). Without this, a re-extraction (new requirement set) leaves the new texts without vectors.
    const embeddingConfiguration = getEmbeddingSpaceRegistryConfiguration();
    await selectAndEnqueue(
      client as any,
      ctx,
      summary,
      "PUBLISH_EMBEDDING",
      `SELECT c.id AS canonical_job_id, jv.id AS job_version_id, jv.active_requirement_set_id AS requirement_set_id
       FROM canonical_jobs c
       JOIN job_versions jv ON jv.workspace_id = c.workspace_id AND jv.id = c.latest_job_version_id
       WHERE c.workspace_id = $1
         AND c.archived_at IS NULL
         AND ($6::boolean OR c.is_test_fixture IS NOT TRUE)
         AND jv.active_requirement_set_id IS NOT NULL
         AND COALESCE(c.processing_state, c.processing_status) NOT IN ('RAW_STAGED', 'HARD_REJECTED', 'MANUALLY_REMOVED')
         -- One attempt per requirement set: a task for this set in ANY state (completed or failed included)
         -- ends the candidacy, so attempted jobs cannot sit ahead of fresh ones under the cap.
         AND NOT EXISTS (
           SELECT 1 FROM pipeline_tasks attempted
            WHERE attempted.workspace_id = c.workspace_id AND attempted.task_type = 'PUBLISH_EMBEDDING'
              AND attempted.task_key LIKE 'PUBLISH_EMBEDDING:' || jv.id::text || ':%:embed-' || jv.active_requirement_set_id::text)
         AND EXISTS (
           SELECT 1 FROM job_requirements r
            WHERE r.workspace_id = c.workspace_id AND r.requirement_set_id = jv.active_requirement_set_id
              -- The embedding builder embeds only VALIDATED requirements; others can never be published.
              AND r.status = 'VALIDATED'
              AND NOT EXISTS (
                SELECT 1 FROM embedding_inputs ei
                 WHERE ei.workspace_id = r.workspace_id AND ei.source_type = 'JOB_REQUIREMENT' AND ei.source_id = r.id AND ei.is_current
                   AND EXISTS (
                     SELECT 1 FROM v_published_semantic_embeddings se
                       JOIN embedding_spaces sp ON sp.workspace_id = se.workspace_id AND sp.id = se.embedding_space_id
                      WHERE se.workspace_id = ei.workspace_id AND se.embedding_input_id = ei.id
                        AND sp.active = TRUE AND sp.is_fallback_space = FALSE AND LOWER(sp.provider) = LOWER($3)
                        AND sp.model = $4 AND sp.dimensions = $5)))
         AND NOT EXISTS (
           SELECT 1 FROM pipeline_tasks inflight
            WHERE inflight.workspace_id = c.workspace_id AND inflight.task_type = 'PUBLISH_EMBEDDING'
              AND inflight.status IN ('PENDING', 'RUNNING', 'RETRY_WAIT', 'BLOCKED_DEPENDENCY')
              AND inflight.payload->>'job_version_id' = jv.id::text)
       ORDER BY jv.observed_at ASC
       LIMIT $2`,
      [ctx.workspaceId, maxPerType, embeddingConfiguration.primary.provider, embeddingConfiguration.primary.model, embeddingConfiguration.primary.dimensions, includeTestFixtures],
      (row) => ({
        id: requiredSeedValue(row, "job_version_id"),
        payload: {
          canonical_job_id: requiredSeedValue(row, "canonical_job_id"),
          job_version_id: requiredSeedValue(row, "job_version_id"),
          embedding_requirement_set_id: requiredSeedValue(row, "requirement_set_id"),
        },
      }),
      enabledTypes,
      includeTestFixtures,
      seedScope,
      maxPerType,
    );

    await selectAndEnqueue(
      client as any,
      ctx,
      summary,
      "PUBLISH_EMBEDDING",
      `SELECT c.id AS canonical_job_id,
              jv.id AS job_version_id,
              c.latest_match_run_id AS repair_match_run_id
       FROM canonical_jobs c
       JOIN job_versions jv
         ON jv.workspace_id = c.workspace_id
        AND jv.id = c.latest_job_version_id
       JOIN match_runs mr
         ON mr.workspace_id = c.workspace_id
        AND mr.id = c.latest_match_run_id
        AND mr.canonical_job_id = c.id
        AND mr.job_version_id = jv.id
       WHERE c.workspace_id = $1
         AND COALESCE(c.processing_state, c.processing_status) = 'LANE_ROUTED'
         AND c.profile_match_status = 'UNKNOWN'
         AND (
           mr.status <> 'COMPLETED'
           OR mr.embedding_space_id IS NULL
         )
         AND EXISTS (
           SELECT 1
           FROM job_version_pipeline_state ps
           JOIN requirement_extraction_runs rer
             ON rer.workspace_id = ps.workspace_id
            AND rer.job_version_id = ps.job_version_id
            AND rer.run_type = 'DETERMINISTIC'
            AND rer.status = 'COMPLETED'
            AND jv.active_requirement_set_id IS NOT NULL
            AND rer.requirement_set_id = jv.active_requirement_set_id
           WHERE ps.workspace_id = c.workspace_id
             AND ps.job_version_id = jv.id
             AND ps.current_stage = 'REQUIREMENTS_EXTRACTED'
             AND ps.stage_status = 'COMPLETED'
         )
       ORDER BY c.updated_at ASC
       LIMIT $2`,
      [ctx.workspaceId, maxPerType],
      (row) => ({
        id: requiredSeedValue(row, "job_version_id"),
        payload: {
          canonical_job_id: requiredSeedValue(row, "canonical_job_id"),
          job_version_id: requiredSeedValue(row, "job_version_id"),
          repair_dependency: "SEMANTIC_MATCH_EMBEDDING_INCOMPLETE",
          repair_generation: SEMANTIC_MATCH_REPAIR_GENERATION,
          repair_match_run_id: requiredSeedValue(row, "repair_match_run_id"),
          reprocess_existing_state: true,
        },
      }),
      enabledTypes,
      includeTestFixtures,
    seedScope,
    maxPerType,
    );

    await seedLiftedNextSteps(client as any, ctx, summary, {
      canonicalJobIds: null, maxPerType, enabledTypes, includeTestFixtures, seedScope,
    });

    await selectAndEnqueue(
      client as any,
      ctx,
      summary,
      "PUBLISH_EMBEDDING",
      `SELECT c.id AS canonical_job_id, jv.id AS job_version_id,
              TRUE AS reprocess_existing_state
       FROM canonical_jobs c
       JOIN job_versions jv ON jv.workspace_id = c.workspace_id AND jv.id = c.latest_job_version_id
       WHERE c.workspace_id = $1
          AND (
            COALESCE(c.processing_state, c.processing_status) = 'PREQUALIFIED'
            OR ${ROUTABLE_VERIFICATION_SQL}
            OR (
              COALESCE(c.processing_state, c.processing_status) = 'ROUTING_DEFERRED'
              AND COALESCE(c.routing_disposition, 'TECHNICAL_DEFERRED') = 'TECHNICAL_DEFERRED'
            )
          )
         AND EXISTS (
           SELECT 1
           FROM job_version_pipeline_state ps
           JOIN requirement_extraction_runs rer
             ON rer.workspace_id = ps.workspace_id
            AND rer.job_version_id = ps.job_version_id
            AND rer.run_type = 'DETERMINISTIC'
            AND rer.status = 'COMPLETED'
            AND jv.active_requirement_set_id IS NOT NULL
            AND rer.requirement_set_id = jv.active_requirement_set_id
           WHERE ps.workspace_id = c.workspace_id
             AND ps.job_version_id = jv.id
             AND ps.current_stage = 'REQUIREMENTS_EXTRACTED'
             AND ps.stage_status = 'COMPLETED'
         )
         AND NOT EXISTS (
           SELECT 1
           FROM embedding_inputs ei
           JOIN v_published_semantic_embeddings se
             ON se.workspace_id = ei.workspace_id
            AND se.embedding_input_id = ei.id
           JOIN embedding_spaces es
             ON es.workspace_id = se.workspace_id
            AND es.id = se.embedding_space_id
           WHERE ei.workspace_id = c.workspace_id
             AND ei.source_type = 'JOB_VERSION'
             AND ei.source_id = jv.id
             AND es.is_fallback_space = FALSE
             AND LOWER(es.provider) = LOWER($3)
             AND es.model = $4
         )
         AND ${notBlockedOnJobContentSql("PUBLISH_EMBEDDING")}
       ORDER BY jv.observed_at ASC
       LIMIT $2`,
      [
        ctx.workspaceId,
        maxPerType,
        process.env.EMBEDDING_PRIMARY_PROVIDER || 'gemini',
        process.env.EMBEDDING_PRIMARY_MODEL || 'gemini-embedding-001',
      ],
      (row) => ({
        id: requiredSeedValue(row, "job_version_id"),
        payload: {
          canonical_job_id: requiredSeedValue(row, "canonical_job_id"),
          job_version_id: requiredSeedValue(row, "job_version_id"),
          ...(row.reprocess_existing_state === true ? { reprocess_existing_state: true } : {}),
        },
      }),
      enabledTypes,
      includeTestFixtures,
    seedScope,
    maxPerType,
    );

    const routeSeedVariant = `${routingDeferredReplayVersion}@${LANE_ROUTER_RULE_VERSION}`;
    await selectAndEnqueue(
      client as any,
      ctx,
      summary,
      "ROUTE_LANE",
      `SELECT c.id AS canonical_job_id, jv.id AS job_version_id,
              COALESCE(c.processing_state, c.processing_status) AS processing_state,
              TRUE AS reprocess_existing_state
       FROM canonical_jobs c
       JOIN job_versions jv ON jv.workspace_id = c.workspace_id AND jv.id = c.latest_job_version_id
       WHERE c.workspace_id = $1
         AND (
           COALESCE(c.processing_state, c.processing_status) = 'PREQUALIFIED'
           OR ${ROUTABLE_VERIFICATION_SQL}
           OR (
            $2::boolean
             AND (
               (
                 COALESCE(c.processing_state, c.processing_status) = 'ROUTING_DEFERRED'
                 AND COALESCE(c.routing_disposition, 'TECHNICAL_DEFERRED') = 'TECHNICAL_DEFERRED'
               )
               OR (
                 COALESCE(c.processing_state, c.processing_status) = 'UNMATCHED'
                 AND c.routing_disposition = 'POLICY_NO_MATCH'
               )
             )
             AND NOT EXISTS (
               SELECT 1
                 FROM pipeline_tasks replay_task
                WHERE replay_task.workspace_id = c.workspace_id
                  AND replay_task.task_type = 'ROUTE_LANE'
                  AND replay_task.task_key =
                    'ROUTE_LANE:' || jv.id || ':lane_router_v1:repair-' || $3::text
             )
           )
         )
         AND EXISTS (
           SELECT 1
           FROM embedding_inputs ei
           JOIN v_published_semantic_embeddings se
             ON se.workspace_id = ei.workspace_id
            AND se.embedding_input_id = ei.id
           WHERE ei.workspace_id = c.workspace_id
             AND ei.source_type = 'JOB_VERSION'
             AND ei.source_id = jv.id
         )
         AND ${notBlockedOnJobContentSql("ROUTE_LANE")}
       ORDER BY jv.observed_at ASC
       LIMIT $4`,
      [ctx.workspaceId, includeRoutingDeferred, routeSeedVariant, maxPerType],
      (row) => ({
        id: requiredSeedValue(row, "job_version_id"),
        payload: {
          canonical_job_id: requiredSeedValue(row, "canonical_job_id"),
          job_version_id: requiredSeedValue(row, "job_version_id"),
          ...(row.reprocess_existing_state === true ? { reprocess_existing_state: true } : {}),
          // Every routed state carries the router rule version in its task key, so a rule change
          // reopens jobs whose earlier ROUTE_LANE task is COMPLETED; an unchanged version enqueues nothing.
          routing_deferred_replay_version: routeSeedVariant,
        },
      }),
      enabledTypes,
      includeTestFixtures,
    seedScope,
    maxPerType,
    );

    if (laneRoutingVersion) {
      // Eligible jobs routed under superseded lane routing content are re-routed, so a
      // routing-content change never leaves them stranded before AI enqueue. Budget-only lane
      // revisions keep routing current and seed nothing here.
      const routeCountsBefore = summary.byType.ROUTE_LANE ?? { inserted: 0, existing: 0 };
      const routeSeenBefore = routeCountsBefore.inserted + routeCountsBefore.existing;
      const rerouteVersion = laneRoutingVersion;
      await selectAndEnqueue(
        client as any,
        ctx,
        summary,
        "ROUTE_LANE",
        `SELECT c.id AS canonical_job_id, jv.id AS job_version_id
         FROM canonical_jobs c
         JOIN job_versions jv
           ON jv.workspace_id = c.workspace_id
          AND jv.id = c.latest_job_version_id
         LEFT JOIN lane_decisions ld
           ON ld.workspace_id = c.workspace_id
          AND ld.id = c.latest_lane_decision_id
          AND ld.job_version_id = jv.id
         WHERE c.workspace_id = $1
           AND ${SUPERSEDED_LANE_ROUTING_SQL}
         ORDER BY c.updated_at ASC, c.id ASC
         LIMIT $2`,
        [ctx.workspaceId, maxPerType],
        (row) => ({
          id: requiredSeedValue(row, "job_version_id"),
          payload: {
            canonical_job_id: requiredSeedValue(row, "canonical_job_id"),
            job_version_id: requiredSeedValue(row, "job_version_id"),
            reprocess_existing_state: true,
            lane_routing_version: rerouteVersion,
          },
        }),
        enabledTypes,
        includeTestFixtures,
        seedScope,
        maxPerType,
      );
      const routeCountsAfter = summary.byType.ROUTE_LANE ?? { inserted: 0, existing: 0 };
      summary.supersededLaneRouting = routeCountsAfter.inserted + routeCountsAfter.existing - routeSeenBefore;
      if (summary.supersededLaneRouting > 0) {
        console.warn(
          `Lane routing superseded for ${summary.supersededLaneRouting} eligible job(s); ` +
            `ROUTE_LANE re-routes queued for ${rerouteVersion}.`
        );
      }
    }

    // Eligible jobs whose latest match used a superseded profile version are re-matched against
    // the active profile, PRIORITY and REVIEW first, then the strongest previous matches. The
    // re-match is ENSURE_CURRENT and keyed by the superseded match run, so it runs once per profile
    // change and is bounded per pass. A re-match for that run that is no longer outstanding, or that is
    // blocked on job content which is still incomplete, is skipped: re-selecting it cannot progress it
    // and would take a bounded seed slot from a job that can. A re-match blocked on JOB_CONTENT whose
    // version has since become complete (description COMPLETE and source-content evidence, the same
    // predicates the matcher and requireCompleteJobContent use) is selected: the enqueue reopens the
    // blocked row to PENDING, so the drain re-matches it and the matcher stale-stage check can reach zero.
    const matchCountsBefore = summary.byType.MATCH_PROFILE_EVIDENCE ?? { inserted: 0, existing: 0 };
    const matchSeenBefore = matchCountsBefore.inserted + matchCountsBefore.existing;
    await selectAndEnqueue(
      client as any,
      ctx,
      summary,
      "MATCH_PROFILE_EVIDENCE",
      `SELECT c.id AS canonical_job_id,
              c.latest_job_version_id AS job_version_id,
              mr.id AS superseded_match_run_id
       FROM canonical_jobs c
       JOIN match_runs mr
         ON mr.workspace_id = c.workspace_id
        AND mr.id = c.latest_match_run_id
       WHERE c.workspace_id = $1
         AND ${supersededProfileMatchSql()}
         AND NOT EXISTS (
           SELECT 1
           FROM pipeline_tasks rematch
           WHERE rematch.workspace_id = c.workspace_id
             AND rematch.task_type = 'MATCH_PROFILE_EVIDENCE'
             AND rematch.task_key LIKE 'MATCH_PROFILE_EVIDENCE:%:rematch-' || mr.id::text || ':%'
             AND rematch.status <> ALL (${RESELECTABLE_TASK_STATUSES_SQL})
             AND NOT (
               rematch.status = 'BLOCKED_DEPENDENCY'
               AND rematch.blocked_on = 'JOB_CONTENT'
               AND ${jobContentCompleteSql("c")}
             )
         )
       ORDER BY CASE c.recommendation_outcome WHEN 'PRIORITY' THEN 0 WHEN 'REVIEW' THEN 1 ELSE 2 END,
                mr.overall_match_score DESC NULLS LAST,
                c.updated_at ASC,
                c.id ASC
       LIMIT $2`,
      [ctx.workspaceId, maxPerType],
      (row) => ({
        id: requiredSeedValue(row, "job_version_id"),
        payload: {
          canonical_job_id: requiredSeedValue(row, "canonical_job_id"),
          job_version_id: requiredSeedValue(row, "job_version_id"),
          superseded_match_run_id: requiredSeedValue(row, "superseded_match_run_id"),
        },
      }),
      enabledTypes,
      includeTestFixtures,
      seedScope,
      maxPerType,
    );
    if (!enabledTypes || enabledTypes.has("MATCH_PROFILE_EVIDENCE")) {
      const matchCountsAfter = summary.byType.MATCH_PROFILE_EVIDENCE ?? { inserted: 0, existing: 0 };
      summary.supersededProfileMatch = matchCountsAfter.inserted + matchCountsAfter.existing - matchSeenBefore;
      if (summary.supersededProfileMatch > 0) {
        console.warn(
          `Profile match superseded for ${summary.supersededProfileMatch} eligible job(s); ` +
            "MATCH_PROFILE_EVIDENCE re-matches queued for the active profile version."
        );
      }
    }

    await selectAndEnqueue(
      client as any,
      ctx,
      summary,
      "MATCH_PROFILE_EVIDENCE",
      `SELECT c.id AS canonical_job_id,
              COALESCE(c.latest_job_version_id, jv.id) AS job_version_id,
              active_profile.id AS profile_version_id,
              ${strandedAfterMatchRunSql("c", "target_jv")} AS superseded_match_run_id,
              TRUE AS reprocess_existing_state
       FROM canonical_jobs c
       CROSS JOIN LATERAL (
         SELECT pv.id
         FROM profile_versions pv
         WHERE pv.workspace_id = c.workspace_id
           AND pv.status = 'ACTIVE'
         ORDER BY pv.created_at DESC
         LIMIT 1
       ) active_profile
       LEFT JOIN LATERAL (
         SELECT id
         FROM job_versions
         WHERE workspace_id = c.workspace_id AND canonical_job_id = c.id
         ORDER BY observed_at DESC
         LIMIT 1
       ) jv ON TRUE
       JOIN job_versions target_jv
         ON target_jv.workspace_id = c.workspace_id
        AND target_jv.id = COALESCE(c.latest_job_version_id, jv.id)
       WHERE c.workspace_id = $1
         AND COALESCE(c.processing_state, c.processing_status) IN (
           'LANE_ROUTED', 'MATCHED', 'QUEUED_FOR_AI', 'EVALUATING', 'AI_EVALUATED', 'EVALUATED'
         )
         AND c.primary_lane IS NOT NULL
         AND c.primary_lane <> 'UNCLASSIFIED'
         AND COALESCE(c.latest_job_version_id, jv.id) IS NOT NULL
         AND EXISTS (
           SELECT 1
           FROM job_version_pipeline_state ps
           JOIN requirement_extraction_runs rer
             ON rer.workspace_id = ps.workspace_id
            AND rer.job_version_id = ps.job_version_id
            AND rer.run_type = 'DETERMINISTIC'
            AND rer.status = 'COMPLETED'
            AND target_jv.active_requirement_set_id IS NOT NULL
            AND rer.requirement_set_id = target_jv.active_requirement_set_id
           WHERE ps.workspace_id = c.workspace_id
             AND ps.job_version_id = target_jv.id
             AND ps.current_stage = 'REQUIREMENTS_EXTRACTED'
             AND ps.stage_status = 'COMPLETED'
         )
         AND NOT EXISTS (
           SELECT 1
           FROM match_runs mr
           WHERE mr.workspace_id = c.workspace_id
             AND mr.id = c.latest_match_run_id
             AND ${supersededProfileMatchSql()}
         )
         AND (
           COALESCE(c.processing_state, c.processing_status) = 'LANE_ROUTED'
           OR NOT EXISTS (
             SELECT 1
             FROM match_runs mr
             WHERE mr.workspace_id = c.workspace_id
               AND mr.id = c.latest_match_run_id
               AND mr.canonical_job_id = c.id
               AND mr.job_version_id = target_jv.id
               AND mr.profile_version_id = active_profile.id
               AND mr.requirement_set_id = target_jv.active_requirement_set_id
               AND mr.job_content_hash = target_jv.content_hash
               AND mr.status = 'COMPLETED'
               AND mr.context_fingerprint IS NOT NULL
               AND (
                 mr.requirement_count = 0
                 OR mr.embedding_space_id IS NOT NULL
               )
           )
         )
       ORDER BY c.updated_at ASC
       LIMIT $2`,
      [ctx.workspaceId, maxPerType],
      (row) => ({
        id: requiredSeedValue(row, "job_version_id"),
        payload: {
          canonical_job_id: requiredSeedValue(row, "canonical_job_id"),
          job_version_id: requiredSeedValue(row, "job_version_id"),
          profile_version_id: row.profile_version_id,
          ...(row.reprocess_existing_state === true ? { reprocess_existing_state: true } : {}),
          // A stranded job's re-match is named after the run it replaces, so the completed first match cannot suppress it.
          ...(typeof row.superseded_match_run_id === "string" ? { superseded_match_run_id: row.superseded_match_run_id } : {}),
        },
      }),
      enabledTypes,
      includeTestFixtures,
    seedScope,
    maxPerType,
    );

    // Before the seed: a blocked decision counts as outstanding and holds later work for its job version back.
    if (!options.selectOnly && (!enabledTypes || enabledTypes.has("DECIDE_RECOMMENDATION"))) {
      summary.reopenedBlockedDecisions = await reopenBlockedDecisionTasks(client as any, ctx, { includeTestFixtures, jobVersionIds: seedScope.jobVersionIds });
    }

    await selectAndEnqueue(
      client as any,
      ctx,
      summary,
      "DECIDE_RECOMMENDATION",
      `SELECT c.id AS canonical_job_id,
              COALESCE(c.latest_job_version_id, jv.id) AS job_version_id,
              jv.content_hash,
              jv.active_requirement_set_id,
              c.latest_match_run_id AS match_run_id,
              c.latest_deterministic_decision_id AS deterministic_decision_id,
              active_profile.id AS profile_version_id,
              TRUE AS repair_existing_state,
              (${readinessRefreshPredicate} AND c.recommendation_outcome IS NOT NULL) AS readiness_reassessment_required,
              (${deciderVersionRefreshSql("c", { includeTestFixtures })} AND c.recommendation_outcome IS NOT NULL) AS decider_reassessment_required
       FROM canonical_jobs c
       LEFT JOIN LATERAL (
         SELECT pv.id
         FROM profile_versions pv
         WHERE pv.workspace_id = c.workspace_id
           AND pv.status = 'ACTIVE'
         ORDER BY pv.created_at DESC
         LIMIT 1
       ) active_profile ON TRUE
       LEFT JOIN LATERAL (
         SELECT id, content_hash, active_requirement_set_id
         FROM job_versions
         WHERE workspace_id = c.workspace_id AND canonical_job_id = c.id
         ORDER BY observed_at DESC
         LIMIT 1
       ) jv ON TRUE
       WHERE c.workspace_id = $1
         -- Only what the decider will process (it skips an incomplete posting and one without source content): a skipped job
         -- would keep the oldest updated_at and fill the cap on every pass.
         AND c.description_quality_status = 'COMPLETE'
         -- The states the handler can stamp, shared with the decider zero check (RAW_STAGED and PREQUALIFIED are no-ops there).
         AND ${deciderSeedableSql("c")}
         AND EXISTS (
           SELECT 1 FROM job_versions decidable_version
            WHERE decidable_version.workspace_id = c.workspace_id
              AND decidable_version.id = COALESCE(c.latest_job_version_id, jv.id)
              AND ${sourceContentEvidencePredicate("decidable_version.workspace_id", "decidable_version.id")}
         )
         AND (
           COALESCE(c.processing_state, c.processing_status) IN (
             'HARD_REJECTED', 'NEEDS_VERIFICATION', 'ROUTING_DEFERRED',
             'MATCHED', 'QUEUED_FOR_AI', 'NEEDS_MANUAL_REVIEW'
           )
           OR ${readinessRefreshPredicate}
           OR ${deciderVersionRefreshSql("c", { includeTestFixtures })}
         )
         AND COALESCE(c.latest_job_version_id, jv.id) IS NOT NULL
         AND (
           c.recommendation_outcome IS NULL
           OR ${readinessRefreshPredicate}
           OR ${deciderVersionRefreshSql("c", { includeTestFixtures })}
         )
         AND (
           COALESCE(c.processing_state, c.processing_status) IN (
             'HARD_REJECTED', 'NEEDS_VERIFICATION', 'ROUTING_DEFERRED'
           )
           OR EXISTS (
             SELECT 1
             FROM job_versions target_jv
             JOIN profile_versions current_profile
               ON current_profile.workspace_id = target_jv.workspace_id
              AND current_profile.status = 'ACTIVE'
             JOIN match_runs current_match
               ON current_match.workspace_id = c.workspace_id
              AND current_match.canonical_job_id = c.id
              AND current_match.id = c.latest_match_run_id
              AND current_match.job_version_id = target_jv.id
              AND current_match.profile_version_id = current_profile.id
              AND current_match.requirement_set_id = target_jv.active_requirement_set_id
              AND current_match.job_content_hash = target_jv.content_hash
              AND current_match.context_fingerprint IS NOT NULL
              AND current_match.status = 'COMPLETED'
             WHERE target_jv.workspace_id = c.workspace_id
               AND target_jv.id = COALESCE(c.latest_job_version_id, jv.id)
           )
         )
       ORDER BY c.updated_at ASC
       LIMIT $2`,
      [ctx.workspaceId, maxPerType],
      (row) => ({
        id: requiredSeedValue(row, "job_version_id"),
        payload: {
          canonical_job_id: requiredSeedValue(row, "canonical_job_id"),
          job_version_id: requiredSeedValue(row, "job_version_id"),
          content_hash: row.content_hash ?? null,
          active_requirement_set_id: row.active_requirement_set_id ?? null,
          match_run_id: row.match_run_id ?? null,
          deterministic_decision_id: row.deterministic_decision_id ?? null,
          ...(row.profile_version_id ? { profile_version_id: row.profile_version_id } : {}),
          ...(row.repair_existing_state === true ? { repair_existing_state: true } : {}),
          // A decider version change wins over a readiness refresh: its reason carries the version, so the task key is new
          // once per version (existing tasks of that version are not inserted again).
          ...(row.decider_reassessment_required === true
            ? { reprocess_existing_state: true, reassessment_reason: deciderVersionReassessmentReason() }
            : row.readiness_reassessment_required === true
              ? { reprocess_existing_state: true, reassessment_reason: "APPLICATION_READINESS_REFRESH" }
              : {}),
        },
      }),
      enabledTypes,
      includeTestFixtures,
    seedScope,
    maxPerType,
    );

    // Postings whose verified-open window ran out are re-read through the normal queue.
    if (!options.selectOnly && (!enabledTypes || enabledTypes.has("RECHECK_AVAILABILITY"))) {
      const rechecks = await seedAvailabilityRechecks(client as pg.PoolClient, ctx, {
        limit: maxPerType,
        jobVersionIds: options.jobVersionIds,
        includeTestFixtures,
      });
      summary.byType.RECHECK_AVAILABILITY = { inserted: rechecks.inserted, existing: rechecks.existing };
      summary.inserted += rechecks.inserted;
      summary.existing += rechecks.existing;
    }

    // Reported only: no step is skipped when the budget is spent.
    summary.timeBudgetExceeded = Date.now() >= deadlineAt;
    return summary;
  } finally {
    if (ownsClient && typeof (client as any).release === "function") {
      (client as pg.PoolClient).release();
    }
  }
}

async function lookupObservationVersion(
  clientOrPool: pg.Pool | pg.PoolClient,
  ctx: WorkspaceContext,
  observationId: string
): Promise<{ canonicalJobId: string | null; jobVersionId: string | null }> {
  const { rows } = await (clientOrPool as QueryClient).query<{
    canonical_job_id: string | null;
    job_version_id: string | null;
  }>(
    `SELECT jv.canonical_job_id, obs.job_version_id
     FROM raw_job_observations obs
     LEFT JOIN job_versions jv
       ON jv.workspace_id = obs.workspace_id
      AND jv.id = obs.job_version_id
     WHERE obs.workspace_id = $1
       AND obs.id = $2
     LIMIT 1`,
    [ctx.workspaceId, observationId]
  );
  return {
    canonicalJobId: rows[0]?.canonical_job_id ?? null,
    jobVersionId: rows[0]?.job_version_id ?? null,
  };
}

async function taskTargetsTestFixture(
  task: ClaimedPipelineTask,
  clientOrPool: pg.Pool | pg.PoolClient,
  ctx: WorkspaceContext,
): Promise<boolean> {
  const canonicalJobId = optionalStringPayload(task, "canonical_job_id");
  const jobVersionId = optionalStringPayload(task, "job_version_id");
  const observationId = optionalStringPayload(task, "observation_id");
  if (!canonicalJobId && !jobVersionId && !observationId) return false;

  const { rows } = await (clientOrPool as QueryClient).query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1
       FROM canonical_jobs c
       LEFT JOIN job_versions jv
         ON jv.workspace_id = c.workspace_id
        AND jv.canonical_job_id = c.id
       LEFT JOIN raw_job_observations observation
         ON observation.workspace_id = c.workspace_id
        AND observation.job_version_id = jv.id
       WHERE c.workspace_id = $1
         AND c.is_test_fixture = TRUE
         AND (
           c.id::text = $2
           OR jv.id::text = $3
           OR observation.id::text = $4
         )
     ) AS exists`,
    [ctx.workspaceId, canonicalJobId ?? "", jobVersionId ?? "", observationId ?? ""],
  );
  return Boolean(rows[0]?.exists);
}

async function lookupJobState(
  clientOrPool: pg.Pool | pg.PoolClient,
  ctx: WorkspaceContext,
  jobVersionId: string
): Promise<{
  canonicalJobId: string | null;
  processingState: string | null;
  primaryLane: string | null;
  laneEvidence: string | null;
  routingDisposition: string | null;
  profileMatchStatus: string | null;
  recommendationEligibility: string | null;
  recommendationOutcome: string | null;
  gateDecision: string | null;
  gateRejectionCodes: string[];
  latestJobVersionId: string | null;
}> {
  const { rows } = await (clientOrPool as QueryClient).query<{
    canonical_job_id: string | null;
    processing_state: string | null;
    primary_lane: string | null;
    lane_evidence: string | null;
    routing_disposition: string | null;
    profile_match_status: string | null;
    gate_decision: string | null;
    gate_rejection_reason: string | null;
    recommendation_eligibility: string | null;
    recommendation_outcome: string | null;
    latest_job_version_id: string | null;
  }>(
    `SELECT c.id AS canonical_job_id,
            COALESCE(c.processing_state, c.processing_status) AS processing_state,
            c.primary_lane,
            c.lane_evidence,
            c.routing_disposition,
            c.profile_match_status,
            c.gate_decision,
            c.rejection_reason AS gate_rejection_reason,
            c.recommendation_eligibility,
            c.recommendation_outcome,
            c.latest_job_version_id
     FROM job_versions jv
     JOIN canonical_jobs c
       ON c.workspace_id = jv.workspace_id
      AND c.id = jv.canonical_job_id
     WHERE jv.workspace_id = $1
       AND jv.id = $2
     LIMIT 1`,
    [ctx.workspaceId, jobVersionId]
  );
  const row = rows[0];
  return {
    canonicalJobId: row?.canonical_job_id ?? null,
    processingState: row?.processing_state ?? null,
    primaryLane: row?.primary_lane ?? null,
    laneEvidence: row?.lane_evidence ?? null,
    routingDisposition: row?.routing_disposition ?? null,
    profileMatchStatus: row?.profile_match_status ?? null,
    gateDecision: row?.gate_decision ?? null,
    gateRejectionCodes: typeof row?.gate_rejection_reason === "string"
      ? row.gate_rejection_reason.split(",").map((code) => code.trim()).filter(Boolean)
      : [],
    recommendationEligibility: row?.recommendation_eligibility ?? null,
    recommendationOutcome: row?.recommendation_outcome ?? null,
    latestJobVersionId: row?.latest_job_version_id ?? null,
  };
}

/**
 * Whether the job version's latest match is current for the active profile.
 *
 * With requireCurrentMatcherRules, a match scored under superseded matcher rules
 * (DETERMINISTIC_MATCHER_POLICY_VERSION) is not current, so a MATCH_PROFILE_EVIDENCE re-match task
 * recomputes it instead of returning early. The DECIDE_RECOMMENDATION gate does not require it: an
 * older-rules match is still a complete, persisted match for this job and profile, and blocking the
 * decision on it would wait for a match task whose key (unchanged across matcher rules) may already
 * be completed. Older-rules matches are re-matched by the superseded-match seeder instead.
 */
async function jobVersionHasCurrentMatch(
  clientOrPool: pg.Pool | pg.PoolClient,
  ctx: WorkspaceContext,
  jobVersionId: string,
  options: { requireCurrentMatcherRules: boolean },
): Promise<boolean> {
  const matcherRulesPredicate = options.requireCurrentMatcherRules
    ? `AND ${currentMatcherPolicySql("mr")}`
    : "";
  const { rows } = await (clientOrPool as QueryClient).query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM canonical_jobs c
        WHERE c.workspace_id = $1 AND ${currentMatchForVersionSql("c", "$2::uuid", matcherRulesPredicate)}
     ) AS exists`,
    [ctx.workspaceId, jobVersionId]
  );
  return Boolean(rows[0]?.exists);
}

async function jobVersionHasEmbedding(
  clientOrPool: pg.Pool | pg.PoolClient,
  ctx: WorkspaceContext,
  jobVersionId: string,
  embeddingSpaceIds: string[]
): Promise<boolean> {
  const { rows } = await (clientOrPool as QueryClient).query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1
       FROM embedding_inputs ei
       JOIN v_published_semantic_embeddings se
         ON se.workspace_id = ei.workspace_id
        AND se.embedding_input_id = ei.id
       WHERE ei.workspace_id = $1
         AND ei.source_type = 'JOB_VERSION'
         AND ei.source_id = $2
         AND se.embedding_space_id = ANY($3::uuid[])
     ) AS exists`,
    [ctx.workspaceId, jobVersionId, embeddingSpaceIds]
  );
  return Boolean(rows[0]?.exists);
}

async function jobVersionHasCompletedRequirementsExtraction(
  clientOrPool: pg.Pool | pg.PoolClient,
  ctx: WorkspaceContext,
  jobVersionId: string,
  runType: "DETERMINISTIC" | "LLM_QUOTED",
  /** When set, the active requirement set must have been made by this deterministic extractor version. */
  extractorVersion?: string,
): Promise<boolean> {
  const { rows } = await (clientOrPool as QueryClient).query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1
       FROM job_version_pipeline_state ps
       JOIN job_versions jv
         ON jv.workspace_id = ps.workspace_id
        AND jv.id = ps.job_version_id
       JOIN requirement_extraction_runs rer
         ON rer.workspace_id = jv.workspace_id
        AND rer.job_version_id = jv.id
        AND rer.run_type = $3
        AND rer.status = 'COMPLETED'
        AND jv.active_requirement_set_id IS NOT NULL
        AND rer.requirement_set_id = jv.active_requirement_set_id
       WHERE jv.workspace_id = $1
         AND jv.id = $2
         AND ps.current_stage = 'REQUIREMENTS_EXTRACTED'
         AND ps.stage_status = 'COMPLETED'
         AND ($4::text IS NULL OR EXISTS (
           SELECT 1 FROM requirement_sets active_set
             JOIN requirement_set_identities active_identity
               ON active_identity.workspace_id = active_set.workspace_id AND active_identity.id = active_set.requirement_identity_id
            WHERE active_set.workspace_id = jv.workspace_id AND active_set.id = jv.active_requirement_set_id
              AND active_identity.deterministic_extractor_version = $4))
       ) AS exists`,
    [ctx.workspaceId, jobVersionId, runType, extractorVersion ?? null]
  );
  return Boolean(rows[0]?.exists);
}

function isTechnicalRoutingDeferral(state: {
  processingState: string | null;
  laneEvidence: string | null;
  routingDisposition?: string | null;
}): boolean {
  if (state.processingState !== "ROUTING_DEFERRED") return false;
  if (state.routingDisposition === "POLICY_NO_MATCH") return false;
  if (state.routingDisposition === "TECHNICAL_DEFERRED") return true;
  const evidence = String(state.laneEvidence || "");
  return [
    "ROUTING_ERROR",
    "EMBEDDING_UNAVAILABLE",
    "ZERO_VECTOR_EMBEDDING",
    "EMBEDDING_DIM_MISMATCH",
  ].some((marker) => evidence.includes(marker));
}

interface AutomaticDependency {
  code:
    | "JOB_EMBEDDING_MISSING"
    | "REQUIREMENT_EMBEDDING_MISSING"
    | "PROFILE_FACT_EMBEDDING_MISSING"
    | "LANE_PROTOTYPE_EMBEDDING_MISSING"
    | "EMBEDDING_SPACE_INCOMPATIBLE"
    | "PROVIDER_TEMPORARILY_UNAVAILABLE"
    | "REQUIREMENT_EXTRACTION_INCOMPLETE";
  repairTaskType: "EXTRACT_DETERMINISTIC_REQUIREMENTS" | "PUBLISH_EMBEDDING";
}

function classifyRoutingDependency(laneEvidence: string | null): AutomaticDependency {
  const evidence = String(laneEvidence || "").toUpperCase();
  if (evidence.includes("EMBEDDING_DIM_MISMATCH")) {
    return { code: "EMBEDDING_SPACE_INCOMPATIBLE", repairTaskType: "PUBLISH_EMBEDDING" };
  }
  if (evidence.includes("PROTOTYPE") || evidence.includes("LANE_PROTOTYPE")) {
    return { code: "LANE_PROTOTYPE_EMBEDDING_MISSING", repairTaskType: "PUBLISH_EMBEDDING" };
  }
  if (evidence.includes("ROUTING_ERROR") || evidence.includes("PROVIDER") || evidence.includes("UNAVAILABLE")) {
    return { code: "PROVIDER_TEMPORARILY_UNAVAILABLE", repairTaskType: "PUBLISH_EMBEDDING" };
  }
  return { code: "JOB_EMBEDDING_MISSING", repairTaskType: "PUBLISH_EMBEDDING" };
}

// NOTE: the space and fact filters here are written independently of the matcher's listSemanticEmbeddingSpaceCandidates, so for a
// job the matcher blocked this can name EMBEDDING_SPACE_INCOMPATIBLE instead of REQUIREMENT_EMBEDDING_MISSING; both repair with
// PUBLISH_EMBEDDING. Aligning the two selections is tracked as follow-up work.
async function classifySemanticMatchDependency(
  clientOrPool: pg.Pool | pg.PoolClient,
  ctx: WorkspaceContext,
  jobVersionId: string,
): Promise<AutomaticDependency> {
  const configuration = getEmbeddingSpaceRegistryConfiguration();
  const { rows } = await (clientOrPool as QueryClient).query<{
    has_active_space: boolean;
    requirements_complete: boolean;
    profile_facts_complete: boolean;
    complete_cohort: boolean;
  }>(
    `WITH configured_spaces AS (
       SELECT id,
              COUNT(*) OVER (PARTITION BY is_fallback_space) AS matching_space_count
       FROM embedding_spaces
       WHERE workspace_id = $1
         AND active = TRUE
         AND normalization = $6
         AND distance_metric = $7
         AND (
           (is_fallback_space = FALSE
             AND LOWER(provider) = LOWER($3)
             AND model = $4
             AND dimensions = $5)
           OR
           (is_fallback_space = TRUE
             AND LOWER(provider) = LOWER($8)
             AND model = $9
             AND dimensions = $10)
         )
     ),
     active_spaces AS (
       SELECT id
       FROM configured_spaces
       WHERE matching_space_count = 1
     ),
     requirements AS (
       SELECT requirement.id::text AS node_id
       FROM job_versions version
       JOIN job_requirements requirement
         ON requirement.workspace_id = version.workspace_id
        AND requirement.requirement_set_id = version.active_requirement_set_id
        AND requirement.status = 'VALIDATED'
       WHERE version.workspace_id = $1
         AND version.id = $2
     ),
     profile_facts AS (
       SELECT COALESCE(fact.fact_revision_id, fact.id)::text AS node_id
       FROM profile_versions profile
       JOIN profile_facts fact
         ON fact.workspace_id = profile.workspace_id
        AND fact.profile_version_id = profile.id
       WHERE profile.workspace_id = $1
         AND profile.status = 'ACTIVE'
         AND fact.fact_type <> 'CONTACT'
         AND fact.confidentiality IN ('PUBLIC', 'PRIVATE_REUSABLE')
     )
     SELECT
       EXISTS (SELECT 1 FROM active_spaces) AS has_active_space,
       EXISTS (
         SELECT 1
         FROM active_spaces space
         WHERE NOT EXISTS (
           SELECT 1
           FROM requirements requirement
           WHERE NOT EXISTS (
             SELECT 1
             FROM v_matchable_nodes node
             WHERE node.workspace_id = $1
               AND node.embedding_space_id = space.id
               AND node.node_type = 'JOB_REQUIREMENT'
               AND node.node_id::text = requirement.node_id
           )
         )
       ) AS requirements_complete,
       EXISTS (
         SELECT 1
         FROM active_spaces space
         WHERE NOT EXISTS (
           SELECT 1
           FROM profile_facts fact
           WHERE NOT EXISTS (
             SELECT 1
             FROM v_matchable_nodes node
             WHERE node.workspace_id = $1
               AND node.embedding_space_id = space.id
               AND node.node_type = 'PROFILE_FACT'
               AND node.node_id::text = fact.node_id
           )
         )
       ) AS profile_facts_complete,
       EXISTS (
         SELECT 1
         FROM active_spaces space
         WHERE NOT EXISTS (
           SELECT 1
           FROM requirements requirement
           WHERE NOT EXISTS (
             SELECT 1
             FROM v_matchable_nodes node
             WHERE node.workspace_id = $1
               AND node.embedding_space_id = space.id
               AND node.node_type = 'JOB_REQUIREMENT'
               AND node.node_id::text = requirement.node_id
           )
         )
         AND NOT EXISTS (
           SELECT 1
           FROM profile_facts fact
           WHERE NOT EXISTS (
             SELECT 1
             FROM v_matchable_nodes node
             WHERE node.workspace_id = $1
               AND node.embedding_space_id = space.id
               AND node.node_type = 'PROFILE_FACT'
               AND node.node_id::text = fact.node_id
           )
         )
       ) AS complete_cohort`,
    [
      ctx.workspaceId,
      jobVersionId,
      configuration.primary.provider,
      configuration.primary.model,
      configuration.primary.dimensions,
      configuration.normalization,
      configuration.distanceMetric,
      configuration.fallback.provider,
      configuration.fallback.model,
      configuration.fallback.dimensions,
    ],
  );
  const result = rows[0];
  if (!result?.has_active_space || result.complete_cohort) {
    return { code: "EMBEDDING_SPACE_INCOMPATIBLE", repairTaskType: "PUBLISH_EMBEDDING" };
  }
  if (!result.requirements_complete) {
    return { code: "REQUIREMENT_EMBEDDING_MISSING", repairTaskType: "PUBLISH_EMBEDDING" };
  }
  if (!result.profile_facts_complete) {
    return { code: "PROFILE_FACT_EMBEDDING_MISSING", repairTaskType: "PUBLISH_EMBEDDING" };
  }
  return { code: "EMBEDDING_SPACE_INCOMPATIBLE", repairTaskType: "PUBLISH_EMBEDDING" };
}

/**
 * Requirements the matcher would score (VALIDATED, in the active requirement set) that have no published embedding in the best
 * single space (a space of this workspace; the guard needs ONE space that holds them all). With no active space every
 * requirement counts as missing.
 */
async function countRequirementsWithoutEmbedding(
  clientOrPool: pg.Pool | pg.PoolClient,
  ctx: WorkspaceContext,
  jobVersionId: string,
): Promise<{ missing: number; validated: number }> {
  const { rows } = await (clientOrPool as QueryClient).query<{ validated: number; missing: number | null }>(
    `WITH requirements AS (
       SELECT jr.id
         FROM job_versions jv
         JOIN job_requirements jr ON jr.workspace_id = jv.workspace_id AND jr.requirement_set_id = jv.active_requirement_set_id
        WHERE jv.workspace_id = $1 AND jv.id = $2::uuid AND jv.active_requirement_set_id IS NOT NULL AND jr.status = 'VALIDATED'
     ),
     spaces AS (SELECT id FROM embedding_spaces WHERE workspace_id = $1 AND active = TRUE),
     per_space AS (
       SELECT s.id,
              (SELECT COUNT(*) FROM requirements r
                WHERE NOT EXISTS (
                  SELECT 1 FROM embedding_inputs ei
                    JOIN v_published_semantic_embeddings se ON se.embedding_input_id = ei.id AND se.embedding_space_id = s.id
                   WHERE ei.source_type = 'JOB_REQUIREMENT' AND ei.source_id = r.id AND ei.is_current = TRUE)) AS missing
         FROM spaces s
     )
     SELECT (SELECT COUNT(*)::int FROM requirements) AS validated,
            COALESCE((SELECT MIN(missing)::int FROM per_space), (SELECT COUNT(*)::int FROM requirements)) AS missing`,
    [ctx.workspaceId, jobVersionId],
  );
  return { missing: rows[0]?.missing ?? 0, validated: rows[0]?.validated ?? 0 };
}

interface EmbeddingRepairPlan {
  exhausted: boolean;
  /** Rounds without progress so far, including the one about to be queued. */
  round: number;
  /** Total repair tasks queued for this job version: the unique part of each task key. */
  sequence: number;
  missing: number;
}

/**
 * A repair round that embedded at least one more requirement than the previous block saw is progress and resets the round
 * counter, so a job with many requirements finishes; MAX_REQUIREMENT_EMBEDDING_REPAIR_ROUNDS rounds in a row without progress
 * exhaust the repair.
 */
async function planRequirementEmbeddingRepair(
  clientOrPool: pg.Pool | pg.PoolClient,
  ctx: WorkspaceContext,
  jobVersionId: string,
): Promise<EmbeddingRepairPlan> {
  const { missing, validated } = await countRequirementsWithoutEmbedding(clientOrPool, ctx, jobVersionId);
  // Absolute bound on the total number of repair tasks, whatever the progress reading says (the missing count is not monotonic).
  const maxSequence = Math.min(MAX_REQUIREMENT_EMBEDDING_REPAIR_SEQUENCE, Math.ceil(validated / 200) + MAX_REQUIREMENT_EMBEDDING_REPAIR_ROUNDS);
  const { rows } = await (clientOrPool as QueryClient).query<{ payload: Record<string, unknown> | null }>(
    `SELECT payload
       FROM pipeline_tasks
      WHERE workspace_id = $1 AND task_type = 'PUBLISH_EMBEDDING'
        AND payload->>'job_version_id' = $2 AND payload ? 'embedding_repair_seq'
      ORDER BY (payload->>'embedding_repair_seq')::int DESC
      LIMIT 1`,
    [ctx.workspaceId, jobVersionId],
  );
  const previous = rows[0]?.payload ?? null;
  if (!previous) return { exhausted: false, round: 1, sequence: 1, missing };
  const previousMissing = Number(previous.missing_requirements);
  const previousRound = Number(previous.embedding_repair_round);
  const previousSequence = Number(previous.embedding_repair_seq);
  const progressed = Number.isFinite(previousMissing) && missing < previousMissing;
  const round = progressed ? 1 : previousRound + 1;
  return {
    exhausted: round > MAX_REQUIREMENT_EMBEDDING_REPAIR_ROUNDS || previousSequence >= maxSequence,
    round,
    sequence: previousSequence + 1,
    missing,
  };
}

export async function moveJobToManualReviewForEmbeddings(
  clientOrPool: pg.Pool | pg.PoolClient,
  ctx: WorkspaceContext,
  jobVersionId: string,
  rounds: number,
): Promise<void> {
  // Only states from which the matcher runs: never a job that is queued for, in, or past AI evaluation, never a hard rejection.
  const reason = `${EMBEDDING_REPAIR_EXHAUSTED_REASON}: requirement embeddings still missing after ${rounds} repair round(s) without progress (infrastructure failure, not a career outcome)`;
  await (clientOrPool as QueryClient).query(
    `UPDATE canonical_jobs
        SET processing_state = 'NEEDS_MANUAL_REVIEW', processing_status = 'NEEDS_MANUAL_REVIEW', rejection_reason = $3, updated_at = NOW()
      WHERE workspace_id = $1 AND latest_job_version_id = $2::uuid AND archived_at IS NULL
        AND COALESCE(processing_state, processing_status) IN ('LANE_ROUTED', 'MATCHED')`,
    [ctx.workspaceId, jobVersionId, reason],
  );
  console.error(`Requirement embeddings still missing for job_version_id=${jobVersionId} after ${rounds} repair round(s): NEEDS_MANUAL_REVIEW (${EMBEDDING_REPAIR_EXHAUSTED_REASON}).`);
}

async function enqueueDependencyRepair(
  dependency: AutomaticDependency,
  task: ClaimedPipelineTask,
  jobVersionId: string,
  clientOrPool: pg.Pool | pg.PoolClient,
  ctx: WorkspaceContext,
  extraPayload: Record<string, unknown> = {},
): Promise<boolean> {
  const payload = task.payload as Record<string, unknown> | null;
  const repairPayload = {
    canonical_job_id: payload?.canonical_job_id,
    job_version_id: jobVersionId,
    repair_dependency: dependency.code,
    repair_generation: SEMANTIC_MATCH_REPAIR_GENERATION,
    repair_attempt: task.attemptNumber,
    ...extraPayload,
    ...(dependency.repairTaskType === "EXTRACT_DETERMINISTIC_REQUIREMENTS"
      ? { repair_existing_state: true }
      : { reprocess_existing_state: true }),
  };
  return enqueueStageTask(dependency.repairTaskType, jobVersionId, repairPayload, clientOrPool, ctx);
}

async function findSupersededLaneRouting(
  clientOrPool: pg.Pool | pg.PoolClient,
  ctx: WorkspaceContext,
  jobVersionId: string,
): Promise<string | null> {
  const { rows } = await (clientOrPool as QueryClient).query<{ canonical_job_id: string }>(
    `SELECT c.id::text AS canonical_job_id
     FROM canonical_jobs c
     LEFT JOIN lane_decisions ld
       ON ld.workspace_id = c.workspace_id
      AND ld.id = c.latest_lane_decision_id
      AND ld.job_version_id = c.latest_job_version_id
     WHERE c.workspace_id = $1
       AND c.latest_job_version_id = $2::uuid
       AND ${SUPERSEDED_LANE_ROUTING_SQL}
     LIMIT 1`,
    [ctx.workspaceId, jobVersionId],
  );
  return rows[0]?.canonical_job_id ?? null;
}

/**
 * Before AI enqueue, a job whose lane decision predates the active lane routing content is sent
 * back to ROUTE_LANE instead of failing or being silently skipped. Budget-only lane revisions
 * keep the routing current and pass straight through.
 */
async function requireCurrentLaneRouting(
  jobVersionId: string,
  clientOrPool: pg.Pool | pg.PoolClient,
  ctx: WorkspaceContext,
): Promise<void> {
  const lanes = await loadWorkspaceLanesConfig(clientOrPool, { context: ctx, seedIfEmpty: false });
  if (lanes.source !== "LANE_REGISTRY_DB" || !lanes.routingVersion) return;
  const canonicalJobId = await findSupersededLaneRouting(clientOrPool, ctx, jobVersionId);
  if (!canonicalJobId) return;
  await enqueueStageTask(
    "ROUTE_LANE",
    jobVersionId,
    {
      canonical_job_id: canonicalJobId,
      job_version_id: jobVersionId,
      reprocess_existing_state: true,
      lane_routing_version: lanes.routingVersion,
    },
    clientOrPool,
    ctx,
  );
  throw new LaneRoutingSupersededError(jobVersionId, lanes.routingVersion);
}

const OUTSTANDING_TASK_STATUSES = ["PENDING", "RUNNING", "RETRY_WAIT", "BLOCKED_DEPENDENCY"] as const;
/** Outstanding statuses a re-seed can still progress; a BLOCKED_DEPENDENCY task waits on its blocker. */
const RESELECTABLE_TASK_STATUSES_SQL = `ARRAY[${OUTSTANDING_TASK_STATUSES
  .filter((status) => status !== "BLOCKED_DEPENDENCY")
  .map((status) => `'${status}'`)
  .join(", ")}]::text[]`;

async function hasOutstandingStageTask(
  clientOrPool: pg.Pool | pg.PoolClient,
  ctx: WorkspaceContext,
  taskType: PipelineStageTaskType,
  jobVersionId: string,
): Promise<boolean> {
  const { rows } = await (clientOrPool as QueryClient).query<{ outstanding: boolean }>(
    `SELECT EXISTS (
       SELECT 1
       FROM pipeline_tasks
       WHERE workspace_id = $1
         AND task_type = $2
         AND payload->>'job_version_id' = $3
         AND status = ANY($4::text[])
     ) AS outstanding`,
    [ctx.workspaceId, taskType, jobVersionId, [...OUTSTANDING_TASK_STATUSES]],
  );
  return rows[0]?.outstanding === true;
}

interface ProfileMatchCurrencyRow {
  canonical_job_id: string;
  match_run_id: string | null;
  match_profile_version_id: string | null;
  active_profile_version_id: string | null;
  profile_superseded: boolean;
  match_current: boolean;
  decision_current: boolean;
}

async function findProfileMatchCurrency(
  clientOrPool: pg.Pool | pg.PoolClient,
  ctx: WorkspaceContext,
  jobVersionId: string,
): Promise<ProfileMatchCurrencyRow | null> {
  const { rows } = await (clientOrPool as QueryClient).query<ProfileMatchCurrencyRow>(
    `SELECT c.id::text AS canonical_job_id,
            mr.id::text AS match_run_id,
            mr.profile_version_id::text AS match_profile_version_id,
            ${uniqueActiveProfileSql("c")}::text AS active_profile_version_id,
            COALESCE(${profileMatchSupersededSql("c", "mr")}, FALSE) AS profile_superseded,
            COALESCE(${currentProfileMatchSql("c", "mr", "jv")}, FALSE) AS match_current,
            COALESCE(${decisionOnLatestMatchSql("c", "dd")}, FALSE) AS decision_current
     FROM canonical_jobs c
     JOIN job_versions jv
       ON jv.workspace_id = c.workspace_id
      AND jv.id = c.latest_job_version_id
     LEFT JOIN match_runs mr
       ON mr.workspace_id = c.workspace_id
      AND mr.id = c.latest_match_run_id
     LEFT JOIN deterministic_decisions dd
       ON dd.workspace_id = c.workspace_id
      AND dd.id = c.latest_deterministic_decision_id
     WHERE c.workspace_id = $1
       AND c.latest_job_version_id = $2::uuid
       AND ${eligibleRoutedJobSql("c")}
     LIMIT 1`,
    [ctx.workspaceId, jobVersionId],
  );
  return rows[0] ?? null;
}

/**
 * Before AI enqueue, a PRIORITY/REVIEW job whose latest match used a superseded profile version
 * is sent back to MATCH_PROFILE_EVIDENCE for the active profile, and a job whose decision predates
 * its current match is sent back to DECIDE_RECOMMENDATION, instead of the enqueuer silently
 * selecting nothing. Hard gates and lane routing are never replayed here; the deterministic
 * decider, not this guard, sets the outcome.
 */
async function requireCurrentProfileMatchAndDecision(
  jobVersionId: string,
  clientOrPool: pg.Pool | pg.PoolClient,
  ctx: WorkspaceContext,
): Promise<void> {
  const currency = await findProfileMatchCurrency(clientOrPool, ctx, jobVersionId);
  if (!currency) return;
  if (currency.profile_superseded && currency.match_run_id) {
    await enqueueStageTask(
      "MATCH_PROFILE_EVIDENCE",
      jobVersionId,
      {
        canonical_job_id: currency.canonical_job_id,
        job_version_id: jobVersionId,
        superseded_match_run_id: currency.match_run_id,
      },
      clientOrPool,
      ctx,
    );
    if (!(await hasOutstandingStageTask(clientOrPool, ctx, "MATCH_PROFILE_EVIDENCE", jobVersionId))) {
      throw new Error(
        `Profile re-match for job_version_id=${jobVersionId} already ran without replacing match_run_id=` +
          `${currency.match_run_id}; inspect its MATCH_PROFILE_EVIDENCE task before AI enqueue.`
      );
    }
    throw new ProfileMatchSupersededError(
      jobVersionId,
      currency.match_profile_version_id ?? "unknown",
      currency.active_profile_version_id ?? "unknown",
    );
  }
  if (currency.match_current && !currency.decision_current && currency.match_run_id) {
    await enqueueStageTask(
      "DECIDE_RECOMMENDATION",
      jobVersionId,
      { canonical_job_id: currency.canonical_job_id, job_version_id: jobVersionId },
      clientOrPool,
      ctx,
    );
    if (!(await hasOutstandingStageTask(clientOrPool, ctx, "DECIDE_RECOMMENDATION", jobVersionId))) {
      throw new Error(
        `Recommendation decision for job_version_id=${jobVersionId} already ran without using the current ` +
          `match_run_id=${currency.match_run_id}; inspect its DECIDE_RECOMMENDATION task before AI enqueue.`
      );
    }
    throw new DecisionSupersededError(jobVersionId, currency.match_run_id);
  }
}

async function reactivateBlockedDependencyTasks(
  repairTaskType:
    | AutomaticDependency["repairTaskType"]
    | "ROUTE_LANE"
    | "MATCH_PROFILE_EVIDENCE"
    | "DECIDE_RECOMMENDATION",
  jobVersionId: string,
  clientOrPool: pg.Pool | pg.PoolClient,
  ctx: WorkspaceContext,
  /** Wake only tasks of this type; by default every task waiting for that repair. */
  blockedTaskType?: PipelineStageTaskType,
): Promise<void> {
  await (clientOrPool as QueryClient).query(
    `UPDATE pipeline_tasks
     SET status = 'PENDING',
         available_at = NOW(),
         lease_id = NULL,
         lease_expires_at = NULL,
         heartbeat_at = NULL,
         claimed_by = NULL,
         last_error = NULL,
         blocked_on = NULL,
         blocked_reason = NULL,
         repair_action = NULL,
         completed_at = NULL,
         updated_at = NOW()
     WHERE workspace_id = $1
       AND status = 'BLOCKED_DEPENDENCY'
       AND repair_action = $2
       AND payload->>'job_version_id' = $3
       AND ($4::text IS NULL OR task_type = $4)`,
    [ctx.workspaceId, repairTaskType, jobVersionId, blockedTaskType ?? null],
  );
}

/**
 * Decision tasks that wait for a match, including rows stored with a sentence as their repair_action. Each such row is
 * given the value the unblock step looks for, and is woken when its handler would no longer block: the job has a current
 * match, no longer needs one, or has moved to a newer version. A row that still has to wait stays blocked.
 */
async function reopenBlockedDecisionTasks(
  client: QueryClient,
  ctx: WorkspaceContext,
  options: {
    includeTestFixtures: boolean;
    /** The pass's job-version scope. An observation scope never gets here: the canonical seeds cannot be scoped by one. */
    jobVersionIds?: readonly string[];
  },
): Promise<number> {
  const waiting = `blocked.workspace_id = $1
       AND blocked.task_type = 'DECIDE_RECOMMENDATION'
       AND blocked.status = 'BLOCKED_DEPENDENCY'
       AND blocked.blocked_on = 'MATCH_PROFILE_EVIDENCE:' || (blocked.payload->>'job_version_id')
       AND ($2::text[] IS NULL OR blocked.payload->>'job_version_id' = ANY($2::text[]))`;
  const params = [ctx.workspaceId, options.jobVersionIds ? [...options.jobVersionIds] : null];
  await client.query(
    `UPDATE pipeline_tasks blocked
        SET repair_action = 'MATCH_PROFILE_EVIDENCE', updated_at = NOW()
      WHERE ${waiting}
        AND blocked.repair_action IS DISTINCT FROM 'MATCH_PROFILE_EVIDENCE'`,
    params,
  );
  const woken = await client.query<{ id: string }>(
    `UPDATE pipeline_tasks blocked
        SET status = 'PENDING', available_at = NOW(), lease_id = NULL, lease_expires_at = NULL, heartbeat_at = NULL,
            claimed_by = NULL, last_error = NULL, blocked_on = NULL, blocked_reason = NULL, repair_action = NULL,
            completed_at = NULL, updated_at = NOW()
       FROM job_versions blocked_version
       JOIN canonical_jobs c
         ON c.workspace_id = blocked_version.workspace_id AND c.id = blocked_version.canonical_job_id
      WHERE ${waiting}
        AND blocked_version.workspace_id = blocked.workspace_id
        AND blocked_version.id::text = blocked.payload->>'job_version_id'
        AND c.archived_at IS NULL
        ${options.includeTestFixtures ? "" : "AND c.is_test_fixture IS NOT TRUE"}
        AND (
          c.latest_job_version_id IS DISTINCT FROM blocked_version.id
          OR NOT ${decisionRequiresMatchSql("c")}
          OR ${currentMatchForVersionSql("c", "blocked_version.id")}
        )
      RETURNING blocked.id`,
    params,
  );
  return woken.rows.length;
}

/**
 * A posting host that is stopped for the rest of this run. Read as a rate limit by isRateLimitedFailure, so the
 * task returns to RETRY_WAIT with no attempt used, at least 15 minutes later unless the host asked for longer.
 */
class PostingHostPausedError extends Error {
  readonly rateLimited = true;
  readonly retryAfterMs: number;
  constructor(readonly host: string, reason: string, retryAfterMs: number | null) {
    super(`Posting host ${host} paused for this run: ${reason}`);
    this.name = "PostingHostPausedError";
    this.retryAfterMs = Math.max(retryAfterMs ?? 0, 15 * 60_000);
  }
}

class PipelineTaskRetryAtError extends Error {
  constructor(message: string, readonly retryAt: Date | null) {
    super(message);
    this.name = "PipelineTaskRetryAtError";
  }
}

async function markGmailFetchOutcome(
  observationId: string,
  clientOrPool: pg.Pool | pg.PoolClient,
  ctx: WorkspaceContext,
  processingStatus: "FETCH_PENDING" | "FETCH_BLOCKED" | "FETCH_FAILED",
  lifecycleStatus: "SOURCE_PENDING" | "SOURCE_BLOCKED",
  errorMessage: string,
): Promise<void> {
  const client = clientOrPool as QueryClient;
  const { rows } = await client.query<{ raw_email_alert_id: string | null; gmail_message_id: string | null }>(
    `SELECT raw_email_alert_id::text AS raw_email_alert_id, gmail_message_id
     FROM raw_job_observations
     WHERE workspace_id = $1 AND id = $2::uuid AND source_name = 'GMAIL_ALERT'
     LIMIT 1`,
    [ctx.workspaceId, observationId],
  );
  const alertId = rows[0]?.raw_email_alert_id ?? null;
  const gmailMessageId = rows[0]?.gmail_message_id ?? null;
  if (!rows[0]) throw new Error(`Gmail fetch target ${observationId} is missing or belongs to another source.`);

  await client.query(
    `UPDATE raw_job_observations
     SET processing_status = $3,
         error_history = COALESCE(error_history, '[]'::jsonb) || jsonb_build_array($4::jsonb)
     WHERE workspace_id = $1 AND id = $2::uuid`,
    [ctx.workspaceId, observationId, processingStatus, JSON.stringify({
      stage: "FETCH_JOB_CONTENT",
      processing_status: processingStatus,
      error: errorMessage,
      occurred_at: new Date().toISOString(),
    })],
  );
  if (alertId || gmailMessageId) {
    await client.query(
      `UPDATE raw_email_alerts
       SET lifecycle_status = $4, last_error = $5
       WHERE workspace_id = $1
         AND (($2::uuid IS NOT NULL AND id = $2::uuid)
           OR ($3::text IS NOT NULL AND gmail_message_id = $3::text))`,
      [ctx.workspaceId, alertId, gmailMessageId, lifecycleStatus, errorMessage],
    );
  }
}

async function lockCurrentFetchTarget(
  task: ClaimedPipelineTask,
  observationId: string,
  snapshot: { sourceUrl: string; title: string; companyName: string },
  client: QueryClient,
  ctx: WorkspaceContext,
): Promise<void> {
  const lease = await client.query(
    `SELECT id
     FROM pipeline_tasks
     WHERE workspace_id = $1
       AND id = $2::uuid
       AND status = 'RUNNING'
       AND lease_id = $3::uuid
       AND lease_expires_at > NOW()
     FOR UPDATE`,
    [ctx.workspaceId, task.taskId, task.leaseId],
  );
  if (lease.rows.length === 0) {
    throw new Error(`Posting fetch task ${task.taskKey} lost its lease before source persistence.`);
  }

  const current = await client.query<{
    source_name: string;
    source_url: string | null;
    title: string;
    company_name: string;
  }>(
    `SELECT source_name, source_url, title, company_name
     FROM raw_job_observations
     WHERE workspace_id = $1 AND id = $2::uuid
     FOR UPDATE`,
    [ctx.workspaceId, observationId],
  );
  const row = current.rows[0];
  if (
    !row
    || row.source_name !== "GMAIL_ALERT"
    || row.source_url !== snapshot.sourceUrl
    || row.title !== snapshot.title
    || row.company_name !== snapshot.companyName
  ) {
    throw new PipelineTaskDependencyBlockedError(
      "JOB_CONTENT",
      "REVIEW_UPDATED_GMAIL_DISCOVERY",
      `Gmail discovery observation ${observationId} changed while its posting was being fetched.`,
    );
  }
}

/**
 * Persists a posting retrieved for a Gmail discovery card as its derived source
 * observation and marks the card FETCH_COMPLETE, all in one transaction under
 * the fetch task's lease. Shared by network retrieval and stored saved exports.
 */
async function persistRetrievedPostingObservation(
  task: ClaimedPipelineTask,
  observationId: string,
  snapshot: { sourceUrl: string; title: string; companyName: string },
  runStatus: string,
  observation: Omit<RawJobObservation, "sourceRunId" | "rawPayloadHash">,
  sourcePayload: unknown,
  clientOrPool: pg.Pool | pg.PoolClient,
  ctx: WorkspaceContext,
): Promise<string> {
  const client = clientOrPool as QueryClient;
  const broker = new SourceBroker(clientOrPool, ctx);
  let runStarted = false;
  let derivedObservationId: string | null = null;
  await client.query("BEGIN");
  try {
    await lockCurrentFetchTarget(task, observationId, snapshot, client, ctx);
    await broker.startRun(runStatus);
    runStarted = true;
    const staged = await broker.processObservation(observation, sourcePayload, clientOrPool);
    if (!staged.observationId) throw new Error("Retrieved posting did not receive a durable source observation id.");
    derivedObservationId = staged.observationId;
    await client.query(
      `UPDATE raw_job_observations
       SET processing_status = 'FETCH_STAGED'
       WHERE workspace_id = $1 AND id = $2::uuid AND derived_from_observation_id = $3::uuid`,
      [ctx.workspaceId, derivedObservationId, observationId],
    );
    await client.query(
      `UPDATE raw_job_observations SET processing_status = 'FETCH_COMPLETE'
       WHERE workspace_id = $1 AND id = $2::uuid AND source_name = 'GMAIL_ALERT'`,
      [ctx.workspaceId, observationId],
    );
    await client.query(
      `UPDATE raw_email_alerts
       SET lifecycle_status = 'SOURCE_PENDING', last_error = NULL
       WHERE workspace_id = $1
         AND EXISTS (
           SELECT 1 FROM raw_job_observations observation
           WHERE observation.workspace_id = $1 AND observation.id = $2::uuid
             AND (
               observation.raw_email_alert_id = raw_email_alerts.id
               OR (raw_email_alerts.gmail_message_id IS NOT NULL AND observation.gmail_message_id = raw_email_alerts.gmail_message_id)
             )
         )`,
      [ctx.workspaceId, observationId],
    );
    await broker.endRun("COMPLETED");
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    if (runStarted) {
      broker.recordError(error instanceof Error ? error.message : String(error));
    }
    throw error;
  }
  return derivedObservationId;
}

async function markTerminalGmailAlertsForJob(
  jobVersionId: string,
  clientOrPool: pg.Pool | pg.PoolClient,
  ctx: WorkspaceContext,
): Promise<void> {
  await (clientOrPool as QueryClient).query(
    `UPDATE raw_email_alerts alert
     SET lifecycle_status = 'PROCESSED', last_error = NULL
     WHERE alert.workspace_id = $1
       AND alert.lifecycle_status IN ('SOURCE_PENDING', 'ASSESSMENT_PENDING')
       AND EXISTS (
         SELECT 1
         FROM raw_job_observations target
         JOIN job_versions target_version
           ON target_version.workspace_id = target.workspace_id
          AND target_version.id = target.job_version_id
         WHERE target.workspace_id = alert.workspace_id
           AND (
             target.raw_email_alert_id = alert.id
             OR (alert.gmail_message_id IS NOT NULL AND target.gmail_message_id = alert.gmail_message_id)
             OR (alert.gmail_message_id IS NOT NULL AND target.source_external_id LIKE 'gmail-' || alert.gmail_message_id || '-%')
           )
           AND target_version.id = $2::uuid
       )
       AND NOT EXISTS (
         SELECT 1
         FROM raw_job_observations observation
         LEFT JOIN job_versions version
           ON version.workspace_id = observation.workspace_id
          AND version.id = observation.job_version_id
         LEFT JOIN canonical_jobs job
           ON job.workspace_id = observation.workspace_id
          AND job.id = version.canonical_job_id
         WHERE observation.workspace_id = alert.workspace_id
           AND (
             observation.raw_email_alert_id = alert.id
             OR (alert.gmail_message_id IS NOT NULL AND observation.gmail_message_id = alert.gmail_message_id)
             OR (alert.gmail_message_id IS NOT NULL AND observation.source_external_id LIKE 'gmail-' || alert.gmail_message_id || '-%')
           )
           AND (
             job.id IS NULL
             OR NOT (
               COALESCE(job.processing_state, job.processing_status) IN ('HARD_REJECTED', 'UNMATCHED', 'AI_EVALUATED')
               OR job.recommendation_outcome IS NOT NULL
             )
           )
       )`,
    [ctx.workspaceId, jobVersionId],
  );
}

async function requireCompleteJobContent(
  jobVersionId: string,
  clientOrPool: pg.Pool | pg.PoolClient,
  ctx: WorkspaceContext,
): Promise<boolean> {
  const client = clientOrPool as QueryClient;
  const { rows } = await client.query<{
    latest_job_version_id: string | null;
    description_text: string | null;
    has_source_content_evidence: boolean;
  }>(
    `SELECT canonical.latest_job_version_id::text AS latest_job_version_id,
            version.description_text,
            ${sourceContentEvidencePredicate("version.workspace_id", "version.id")} AS has_source_content_evidence
     FROM job_versions version
     JOIN canonical_jobs canonical
       ON canonical.workspace_id = version.workspace_id
      AND canonical.id = version.canonical_job_id
     WHERE version.workspace_id = $1 AND version.id = $2::uuid
     LIMIT 1`,
    [ctx.workspaceId, jobVersionId],
  );
  const job = rows[0];
  if (!job) throw new Error(`Pipeline task references missing job version ${jobVersionId}.`);
  if (job.latest_job_version_id !== jobVersionId) return true;

  const quality = classifyDescriptionQuality(job.description_text);
  if (quality.status === "COMPLETE" && job.has_source_content_evidence) return true;

  const qualityReason = quality.status !== "COMPLETE"
    ? quality.reason ?? "DESCRIPTION_NEEDS_SOURCE_VERIFICATION"
    : "SOURCE_CONTENT_EVIDENCE_MISSING";
  const reason = `DESCRIPTION_CONTENT_INCOMPLETE: ${qualityReason}`;
  await client.query(
    `UPDATE raw_job_observations observation
     SET error_history = COALESCE(observation.error_history, '[]'::jsonb) || jsonb_build_array($3::jsonb)
     WHERE observation.workspace_id = $1
       AND observation.source_name = 'GMAIL_ALERT'
       AND observation.job_version_id = $2::uuid`,
    [ctx.workspaceId, jobVersionId, JSON.stringify({
      stage: "SOURCE_CONTENT_QUALITY_GATE",
      reason_code: qualityReason,
      error: reason,
      occurred_at: new Date().toISOString(),
    })],
  );
  await client.query(
    `UPDATE raw_email_alerts alert
     SET lifecycle_status = 'SOURCE_BLOCKED', last_error = $3
     WHERE alert.workspace_id = $1
       AND EXISTS (
         SELECT 1
         FROM raw_job_observations observation
         WHERE observation.workspace_id = $1
           AND observation.source_name = 'GMAIL_ALERT'
           AND observation.job_version_id = $2::uuid
           AND (
             observation.raw_email_alert_id = alert.id
             OR (alert.gmail_message_id IS NOT NULL AND observation.gmail_message_id = alert.gmail_message_id)
             OR (alert.gmail_message_id IS NOT NULL AND observation.source_external_id LIKE 'gmail-' || alert.gmail_message_id || '-%')
           )
       )`,
    [ctx.workspaceId, jobVersionId, reason],
  );
  throw new PipelineTaskDependencyBlockedError(
    "JOB_CONTENT",
    "FETCH_OR_PROVIDE_FULL_POSTING",
    reason,
  );
}

async function markTaskTargetProcessingError(
  task: ClaimedPipelineTask,
  clientOrPool: pg.Pool | pg.PoolClient,
  ctx: WorkspaceContext,
  errorMessage: string
): Promise<void> {
  const payload = (task.payload || {}) as Record<string, unknown>;
  // A failed availability read is an operational failure, not a fact about the job.
  if (task.taskType === "RECHECK_AVAILABILITY") return;
  if (task.taskType === "FETCH_JOB_CONTENT") {
    const observationId = requireStringPayload(task, "observation_id");
    await markGmailFetchOutcome(
      observationId,
      clientOrPool,
      ctx,
      "FETCH_FAILED",
      "SOURCE_BLOCKED",
      `Posting retrieval exhausted automatic retries: ${errorMessage}`,
    );
    return;
  }
  let canonicalJobId = typeof payload.canonical_job_id === "string" ? payload.canonical_job_id : null;
  const jobVersionId = typeof payload.job_version_id === "string" ? payload.job_version_id : null;
  if (!canonicalJobId && jobVersionId) {
    const state = await lookupJobState(clientOrPool, ctx, jobVersionId);
    canonicalJobId = state.canonicalJobId;
  }
  if (!canonicalJobId) return;

  await (clientOrPool as QueryClient).query(
    `UPDATE canonical_jobs
     SET processing_state = 'PROCESSING_ERROR',
         processing_status = 'PROCESSING_ERROR',
         rejection_reason = COALESCE(rejection_reason, $3),
         updated_at = NOW()
     WHERE workspace_id = $1
       AND id = $2
       AND COALESCE(processing_state, processing_status) <> 'MANUALLY_REMOVED'`,
    [ctx.workspaceId, canonicalJobId, `ENGINE_ERROR: task ${task.taskKey} exhausted automatic retries: ${errorMessage}`]
  );
}

async function latestDecisionCarriesStoredScore(
  clientOrPool: pg.Pool | pg.PoolClient,
  ctx: WorkspaceContext,
  jobVersionId: string,
): Promise<boolean> {
  const { rows } = await (clientOrPool as QueryClient).query<{ carried: boolean }>(
    `SELECT ${carriedScoreDecisionSql("dd")} AS carried
       FROM canonical_jobs c
       JOIN deterministic_decisions dd ON dd.workspace_id = c.workspace_id AND dd.id = c.latest_deterministic_decision_id
      WHERE c.workspace_id = $1 AND c.latest_job_version_id = $2::uuid`,
    [ctx.workspaceId, jobVersionId],
  );
  return rows[0]?.carried === true;
}

async function maybeEnqueueAfterTask(
  taskType: PipelineStageTaskType,
  task: ClaimedPipelineTask,
  clientOrPool: pg.Pool | pg.PoolClient,
  ctx: WorkspaceContext,
  retrievedObservationId?: string,
): Promise<number> {
  let insertedSuccessors = 0;
  const enqueueSuccessor = async (
    successorType: PipelineStageTaskType,
    id: string,
    payload: Record<string, unknown>,
  ): Promise<void> => {
    if (await enqueueStageTask(successorType, id, payload, clientOrPool, ctx)) insertedSuccessors += 1;
  };
  const payload = (task.payload || {}) as Record<string, unknown>;
  const jobVersionId = typeof payload.job_version_id === "string" ? payload.job_version_id : null;

  if (taskType === "FETCH_JOB_CONTENT") {
    if (!retrievedObservationId) {
      throw new Error(`Posting fetch task ${task.taskKey} completed without a derived source observation.`);
    }
    await (clientOrPool as QueryClient).query(
      `UPDATE raw_job_observations
       SET processing_status = 'PENDING'
       WHERE workspace_id = $1 AND id = $2::uuid AND processing_status = 'FETCH_STAGED'`,
      [ctx.workspaceId, retrievedObservationId],
    );
    await enqueueSuccessor("NORMALIZE_OBSERVATION", retrievedObservationId, {
      observation_id: retrievedObservationId,
    });
    return insertedSuccessors;
  }

  if (taskType === "NORMALIZE_OBSERVATION") {
    const observationId = requireStringPayload(task, "observation_id");
    const mapping = await lookupObservationVersion(clientOrPool, ctx, observationId);
    if (mapping.jobVersionId) {
      await enqueueSuccessor(
        "EXTRACT_DETERMINISTIC_REQUIREMENTS",
        mapping.jobVersionId,
        { canonical_job_id: mapping.canonicalJobId, job_version_id: mapping.jobVersionId },
      );
    }
    return insertedSuccessors;
  }

  if (!jobVersionId) return insertedSuccessors;

  if (taskType === "EXTRACT_DETERMINISTIC_REQUIREMENTS") {
    await reactivateBlockedDependencyTasks(
      "EXTRACT_DETERMINISTIC_REQUIREMENTS",
      jobVersionId,
      clientOrPool,
      ctx,
    );
    const state = await lookupJobState(clientOrPool, ctx, jobVersionId);
    const repairExistingState = payload.repair_existing_state === true;
    const rematchableStates = new Set([
      "LANE_ROUTED",
      "MATCHED",
      "QUEUED_FOR_AI",
      "EVALUATING",
      "AI_EVALUATED",
      "EVALUATED",
    ]);
    if (
      repairExistingState &&
      rematchableStates.has(state.processingState || "") &&
      state.primaryLane &&
      state.primaryLane !== "UNCLASSIFIED"
    ) {
      await enqueueSuccessor(
        "MATCH_PROFILE_EVIDENCE",
        jobVersionId,
        {
          canonical_job_id: state.canonicalJobId ?? payload.canonical_job_id,
          job_version_id: jobVersionId,
        },
      );
      return insertedSuccessors;
    }
    if (repairExistingState && state.processingState === "PREQUALIFIED") {
      await enqueueSuccessor("PUBLISH_EMBEDDING", jobVersionId, {
        canonical_job_id: state.canonicalJobId ?? payload.canonical_job_id,
        job_version_id: jobVersionId,
      });
      return insertedSuccessors;
    }
    const gatePayload = { ...payload };
    delete gatePayload.task_intent;
    await enqueueSuccessor("APPLY_HARD_GATES", jobVersionId, gatePayload);
    return insertedSuccessors;
  }

  const state = await lookupJobState(clientOrPool, ctx, jobVersionId);
  // The re-gate of a restored job re-runs the same job version too. Without its own successor identities the completed
  // tasks of the first run suppress them, and the restored job would never be re-matched.
  const restoreReason = taskType === "APPLY_HARD_GATES" && typeof payload.reassessment_reason === "string"
    && payload.reassessment_reason.startsWith("ARCHIVE_RESTORE:")
    ? payload.reassessment_reason
    : null;
  // A gate task that left a job lifted out of rejection gives its successors the lift's identity, so completed tasks of
  // an earlier run cannot suppress them and the re-match is queued in the pass that changed the gate outcome.
  const liftGeneration = taskType === "APPLY_HARD_GATES" && restoreReason === null
    ? await liftedRepairGeneration(clientOrPool, ctx, jobVersionId)
    : null;
  const stagePayload = {
    canonical_job_id: state.canonicalJobId ?? payload.canonical_job_id,
    job_version_id: jobVersionId,
    // A gate-version refresh whose outcome changed re-runs the downstream stages for the SAME job version: its successors need
    // repair-variant task keys, or the completed tasks of the first run would suppress them and the job would wait forever.
    ...(payload.reprocess_existing_state === true || restoreReason !== null || (taskType === "APPLY_HARD_GATES" && payload.version_refresh === true)
      ? { reprocess_existing_state: true }
      : {}),
    ...(payload.repair_existing_state === true || restoreReason !== null || (taskType === "APPLY_HARD_GATES" && payload.version_refresh === true)
      ? { repair_existing_state: true }
      : {}),
    ...(typeof payload.repair_dependency === "string" ? { repair_dependency: payload.repair_dependency } : {}),
    ...(typeof payload.repair_generation === "string" ? { repair_generation: payload.repair_generation } : {}),
    ...(typeof payload.repair_match_run_id === "string" ? { repair_match_run_id: payload.repair_match_run_id } : {}),
    // Each gate version gets its own successor identities: a COMPLETED repair-variant task of the same job version (an earlier
    // repair seed, or an earlier gate-version flip) must not turn this changed-outcome successor into a silent no-op.
    // repair_generation is whitelisted into the task context and propagates down the chain.
    ...(taskType === "APPLY_HARD_GATES" && payload.version_refresh === true
      ? { repair_generation: typeof payload.gate_rule_version === "string" && payload.gate_rule_version.trim() !== "" ? payload.gate_rule_version.trim() : GATE_VERSION }
      : {}),
    ...(restoreReason !== null ? { repair_generation: restoreReason } : {}),
    ...(liftGeneration !== null
      ? { reprocess_existing_state: true, repair_existing_state: true, repair_generation: liftGeneration }
      : {}),
  };

  if (taskType === "APPLY_HARD_GATES") {
    if (
      state.processingState === "PREQUALIFIED" ||
      isRoutableWorkabilityVerification(state.gateDecision, state.gateRejectionCodes)
    ) {
      // Quoted requirements are advisory enrichment and must be explicitly
      // drained after the mandatory pipeline. Publish deterministic
      // requirement embeddings immediately so quote-provider latency/failure
      // cannot hold a gate-passed job before lane routing.
      await enqueueSuccessor("PUBLISH_EMBEDDING", jobVersionId, stagePayload);
    } else if (state.processingState === "HARD_REJECTED" || state.processingState === "NEEDS_VERIFICATION") {
      await enqueueSuccessor("DECIDE_RECOMMENDATION", jobVersionId, stagePayload);
    }
    return insertedSuccessors;
  }

  if (taskType === "EXTRACT_QUOTED_REQUIREMENTS") {
    await enqueueSuccessor("PUBLISH_EMBEDDING", jobVersionId, stagePayload);
    return insertedSuccessors;
  }

  if (taskType === "PUBLISH_EMBEDDING") {
    await reactivateBlockedDependencyTasks("PUBLISH_EMBEDDING", jobVersionId, clientOrPool, ctx);
    // A gate-version refresh can move the job to HARD_REJECTED/NEEDS_VERIFICATION while an embedding repair is queued;
    // lane routing has nothing to do for such a job, so no ROUTE_LANE task is created for it.
    if (!gateOutcomeEndsRouting(state)) {
      await enqueueSuccessor("ROUTE_LANE", jobVersionId, stagePayload);
    }
    return insertedSuccessors;
  }

  if (taskType === "ROUTE_LANE") {
    await reactivateBlockedDependencyTasks("ROUTE_LANE", jobVersionId, clientOrPool, ctx);
    const laneRoutingVersion = typeof payload.lane_routing_version === "string" && payload.lane_routing_version.trim() !== ""
      ? payload.lane_routing_version.trim()
      : null;
    if (laneRoutingVersion) {
      // Re-routing under new lane routing content does not change the match or decision
      // inputs, so the current match and decision stay authoritative. Resume AI enqueue for an
      // eligible job; the payload's routing version gives the task a fresh identity.
      if (
        // The re-route leaves a matched job in its state, so these are the states the supersession seed selects.
        ["LANE_ROUTED", "MATCHED", "DEFERRED_BUDGET"].includes(state.processingState || "") &&
        state.recommendationEligibility === "ELIGIBLE" &&
        isAiEvaluationOutcome(state.recommendationOutcome)
      ) {
        await enqueueSuccessor("ENQUEUE_EXPLANATION", jobVersionId, {
          canonical_job_id: state.canonicalJobId ?? payload.canonical_job_id,
          job_version_id: jobVersionId,
          lane_routing_version: laneRoutingVersion,
        });
      } else if (state.processingState === "ROUTING_DEFERRED") {
        await enqueueSuccessor("DECIDE_RECOMMENDATION", jobVersionId, stagePayload);
      }
      return insertedSuccessors;
    }
    if (state.processingState === "LANE_ROUTED") {
      await enqueueSuccessor("MATCH_PROFILE_EVIDENCE", jobVersionId, stagePayload);
    } else if (state.processingState === "ROUTING_DEFERRED") {
      await enqueueSuccessor("DECIDE_RECOMMENDATION", jobVersionId, stagePayload);
    }
    return insertedSuccessors;
  }

  if (taskType === "MATCH_PROFILE_EVIDENCE") {
    if (
      ![
        "LANE_ROUTED",
        "MATCHED",
        "QUEUED_FOR_AI",
        "EVALUATING",
        "AI_EVALUATED",
        "EVALUATED",
      ].includes(state.processingState || "")
    ) {
      // A match is meaningful only after semantic lane routing has produced a
      // lane. Deferred and gate-verification states are valid terminal/holding
      // outcomes for this stage; stale matcher tasks must not retry or create
      // manual review noise for them. No decision follows, so an AI enqueue
      // waiting on this re-match resumes now and re-checks the job.
      await reactivateBlockedDependencyTasks("MATCH_PROFILE_EVIDENCE", jobVersionId, clientOrPool, ctx);
      return insertedSuccessors;
    }
    await enqueueSuccessor("DECIDE_RECOMMENDATION", jobVersionId, stagePayload);
    // A decision that blocked for want of this match has another identity than that successor, so it is woken here.
    // An AI enqueue waiting on the same match stays blocked until a decision completes.
    await reactivateBlockedDependencyTasks("MATCH_PROFILE_EVIDENCE", jobVersionId, clientOrPool, ctx, "DECIDE_RECOMMENDATION");
    return insertedSuccessors;
  }

  if (
    taskType === "DECIDE_RECOMMENDATION" &&
    // A restored job is still to be re-gated; the decide at the end of that chain queues it for AI.
    !String(payload.reassessment_reason ?? "").startsWith("ARCHIVE_RESTORE:") &&
    state.recommendationEligibility === "ELIGIBLE" &&
    isAiEvaluationOutcome(state.recommendationOutcome) &&
    // An old score never sends a job to AI: a kept result waits for its re-match, whose own decide queues it.
    !(await latestDecisionCarriesStoredScore(clientOrPool, ctx, jobVersionId))
  ) {
    await enqueueSuccessor("ENQUEUE_EXPLANATION", jobVersionId, stagePayload);
  }
  if (taskType === "DECIDE_RECOMMENDATION") {
    // AI enqueue tasks blocked on a profile re-match or a re-decision resume now; they re-check
    // the job and enqueue it only if the new deterministic outcome is PRIORITY or REVIEW.
    await reactivateBlockedDependencyTasks("MATCH_PROFILE_EVIDENCE", jobVersionId, clientOrPool, ctx);
    await reactivateBlockedDependencyTasks("DECIDE_RECOMMENDATION", jobVersionId, clientOrPool, ctx);
    await markTerminalGmailAlertsForJob(jobVersionId, clientOrPool, ctx);
  }
  return insertedSuccessors;
}

async function executeStageTask(
  taskType: PipelineStageTaskType,
  task: ClaimedPipelineTask,
  clientOrPool: pg.Pool | pg.PoolClient,
  ctx: WorkspaceContext,
  dependencies: PipelineStageWorkerDependencies,
  budgetRunId: string,
  onSuccessorTaskCreated: () => void,
  onTaskRerouted: () => void,
  onStampOnly: () => void = () => undefined,
  onDesignedNoOp: (repairAction: string) => void = () => undefined,
): Promise<string | void> {
  if (taskType === "RECHECK_AVAILABILITY") {
    // The read result (verdict, counters, next read) is recorded by the task itself; it has no successor stage.
    const ownsClient = isPool(clientOrPool);
    const recheckClient = ownsClient ? await clientOrPool.connect() : (clientOrPool as pg.PoolClient);
    try {
      const outcome = await runAvailabilityRecheck(recheckClient, ctx, task.payload, task.taskId, dependencies.availabilityRecheck);
      if (outcome.status === "SKIPPED" && outcome.reason === "LINK_NOT_READ") onDesignedNoOp(RECHECK_LINK_NOT_READ);
      if (outcome.status === "SKIPPED") return;
    } finally {
      if (ownsClient) recheckClient.release();
    }
    return;
  }
  if (taskType === "FETCH_JOB_CONTENT") {
    const observationId = requireStringPayload(task, "observation_id");
    const { rows } = await (clientOrPool as QueryClient).query<{
      source_name: string;
      source_url: string | null;
      company_name: string;
      title: string;
      location_raw: string | null;
      processing_status: string | null;
    }>(
      `SELECT source_name, source_url, company_name, title, location_raw, processing_status
       FROM raw_job_observations
       WHERE workspace_id = $1 AND id = $2::uuid
       LIMIT 1`,
      [ctx.workspaceId, observationId],
    );
    const discovery = rows[0];
    if (!discovery || discovery.source_name !== "GMAIL_ALERT" || !discovery.source_url) {
      throw new Error(`Posting fetch target ${observationId} is not a valid Gmail discovery observation.`);
    }
    if (discovery.processing_status === "FETCH_COMPLETE" && (task.payload as Record<string, unknown> | null)?.force_refetch !== true) {
      const existing = await (clientOrPool as QueryClient).query<{ id: string }>(
        `SELECT derived.id::text AS id
         FROM raw_job_observations derived
         WHERE derived.workspace_id = $1
           AND derived.derived_from_observation_id = $2::uuid
           AND ${completeRetrievedPostingPredicate("derived")}
         ORDER BY retrieved_at DESC, id ASC
         LIMIT 1`,
        [ctx.workspaceId, observationId],
      );
      if (existing.rows[0]?.id) return existing.rows[0].id;
    }

    const discoverySnapshot = {
      sourceUrl: discovery.source_url,
      title: discovery.title,
      companyName: discovery.company_name,
    };
    // A LinkedIn saved-jobs export of the same job id is the posting content; no
    // network or SearchAPI call is made for it.
    const savedPosting = await findStoredLinkedInSavedPosting(
      clientOrPool as QueryClient,
      ctx.workspaceId,
      discoverySnapshot,
    );
    if (savedPosting.kind === "FOUND") {
      const derived = savedPostingDerivedObservation(observationId, savedPosting.posting);
      return persistRetrievedPostingObservation(
        task,
        observationId,
        discoverySnapshot,
        "LINKEDIN_SAVED_CONTENT_ATTACH",
        derived,
        derived.rawPayload,
        clientOrPool,
        ctx,
      );
    }
    // Likewise a MyCareersFuture saved-jobs export of the same MCF job UUID; MCF
    // pages are not fetched for it.
    const mcfSavedPosting = await findStoredMcfSavedPosting(
      clientOrPool as QueryClient,
      ctx.workspaceId,
      discoverySnapshot,
    );
    if (mcfSavedPosting.kind === "FOUND") {
      const derived = mcfSavedPostingDerivedObservation(observationId, mcfSavedPosting.posting);
      return persistRetrievedPostingObservation(
        task,
        observationId,
        discoverySnapshot,
        "MCF_SAVED_CONTENT_ATTACH",
        derived,
        derived.rawPayload,
        clientOrPool,
        ctx,
      );
    }

    const expectedPosting = {
      title: discovery.title,
      companyName: discovery.company_name,
      location: discovery.location_raw,
    };
    const linkedInJobDetails = searchApiLinkedInDetailsFromEnv(process.env, clientOrPool as QueryClient);
    // Without SearchAPI, a blocked LinkedIn page is looked up on the employer's public ATS board.
    const employerBoardFallback = linkedInJobDetails
      ? undefined
      : employerBoardFallbackFromEnv(process.env, clientOrPool as QueryClient);
    const result = linkedInJobDetails
      ? await dependencies.fetchJobContent(discovery.source_url, expectedPosting, { linkedInJobDetails })
      : employerBoardFallback
        ? await dependencies.fetchJobContent(discovery.source_url, expectedPosting, { employerBoardFallback })
        : await dependencies.fetchJobContent(discovery.source_url, expectedPosting);
    if (result.kind === "RETRYABLE_FAILURE" && result.hostPause) {
      // The host refused, rate limited or was already stopped for this run: capacity, not a job outcome. The task
      // waits without using an attempt (like a rate-limited model call) and is never failed or dead-lettered.
      throw new PostingHostPausedError(result.hostPause.host, result.reason, result.hostPause.retryAfterMs);
    }
    if (result.kind === "RETRYABLE_FAILURE") {
      throw new PipelineTaskRetryAtError(
        `Posting retrieval is retryable: ${result.reason}`,
        result.retryAfter ? new Date(result.retryAfter) : null,
      );
    }
    if (result.kind !== "COMPLETE") {
      const reason = result.kind === "IDENTITY_CONFLICT"
        ? "POSTING_IDENTITY_CONFLICT: " + result.reason
        : result.kind === "UNAVAILABLE"
          ? "POSTING_CONTENT_UNAVAILABLE: " + result.reason
          : "POSTING_CONTENT_BLOCKED: " + result.reason + (result.detail ? ` (${result.detail})` : "");
      const client = clientOrPool as QueryClient;
      await client.query("BEGIN");
      try {
        await lockCurrentFetchTarget(task, observationId, {
          sourceUrl: discovery.source_url,
          title: discovery.title,
          companyName: discovery.company_name,
        }, client, ctx);
        await markGmailFetchOutcome(
          observationId,
          clientOrPool,
          ctx,
          "FETCH_BLOCKED",
          "SOURCE_BLOCKED",
          reason,
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
      const repairAction = result.kind === "IDENTITY_CONFLICT"
        ? "VERIFY_POSTING_IDENTITY"
        : result.kind === "UNAVAILABLE"
          ? "VERIFY_SOURCE_AVAILABILITY"
          : "PROVIDE_EMPLOYER_URL_OR_FULL_JD";
      throw new PipelineTaskDependencyBlockedError("JOB_CONTENT", repairAction, reason);
    }

    const sourcePayload = {
      source_content_status: "COMPLETE",
      discovery_observation_id: observationId,
      source_provider: result.provider.key,
      requested_url: result.evidence.requestedUrl,
      canonical_url: result.provider.canonicalUrl,
      retrieved_at: result.evidence.retrievedAt,
      source_evidence: result.evidence,
      posting: result.posting,
      content_hash: result.contentHash,
      ...(result.employerBoardLookup ? {
        employer_board_lookup: {
          linkedin_job_id: result.employerBoardLookup.linkedInJobId,
          provider: result.employerBoardLookup.provider,
          board_token: result.employerBoardLookup.boardToken,
          employer_key: result.employerBoardLookup.employerKey,
          resolution_method: result.employerBoardLookup.resolutionMethod,
          resolution_cached: result.employerBoardLookup.resolutionCached,
        },
      } : {}),
    };
    return persistRetrievedPostingObservation(
      task,
      observationId,
      discoverySnapshot,
      "POSTING_CONTENT_FETCH",
      {
        sourceName: result.provider.key,
        sourceExternalId: result.posting.requisitionId
          ? `${result.provider.key.toLowerCase()}-${result.posting.requisitionId}`
          : `${result.provider.key.toLowerCase()}-${crypto.createHash("sha256").update(result.provider.canonicalUrl).digest("hex").slice(0, 32)}`,
        sourceUrl: result.provider.canonicalUrl,
        canonicalApplyUrl: result.posting.applyUrl ?? result.provider.canonicalUrl,
        retrievedAt: result.evidence.retrievedAt,
        publishedAt: result.posting.publishedAt ?? undefined,
        expiresAt: result.posting.expiresAt ?? undefined,
        companyName: result.posting.companyName,
        title: result.posting.title,
        descriptionRaw: result.posting.description,
        locationRaw: result.posting.location ?? "Unknown",
        workplaceTypeRaw: result.posting.workplaceType,
        employmentTypeRaw: result.posting.employmentType ?? "UNKNOWN",
        compensationRaw: result.posting.compensationRaw ?? "UNKNOWN",
        sourceLane: "UNKNOWN",
        searchPlanVersion: "posting_fetch_v1",
        derivedFromObservationId: observationId,
        rawPayload: sourcePayload,
      },
      sourcePayload,
      clientOrPool,
      ctx,
    );
  }

  if (taskType === "NORMALIZE_OBSERVATION") {
    const observationId = requireStringPayload(task, "observation_id");
    const summary = await dependencies.runNormalization(clientOrPool, {
      context: ctx,
      observationIds: [observationId],
      limit: 1,
    });
    if (summary.totalErrors > 0) {
      throw new Error(`Normalization failed for observation ${observationId}.`);
    }
    const mapping = await lookupObservationVersion(clientOrPool, ctx, observationId);
    if (!mapping.jobVersionId) {
      throw new Error(`Observation ${observationId} still has no job_version_id after normalization.`);
    }
    return;
  }

  const jobVersionId = requireStringPayload(task, "job_version_id");
  if (!(await requireCompleteJobContent(jobVersionId, clientOrPool, ctx))) return;

  if (taskType === "EXTRACT_DETERMINISTIC_REQUIREMENTS") {
    const payload = (task.payload || {}) as Record<string, unknown>;
    const reprocess = payload.reprocess === true;
    const currentState = await lookupJobState(clientOrPool, ctx, jobVersionId);
    if (currentState.latestJobVersionId && currentState.latestJobVersionId !== jobVersionId) {
      if (!reprocess) return;
      const canonicalJobId = currentState.canonicalJobId ?? optionalStringPayload(task, "canonical_job_id");
      if (!canonicalJobId) throw new Error(`Forced extraction task ${task.taskKey} has no canonical job identity.`);
      const payload = forcedTaskReroutePayload(task, canonicalJobId, currentState.latestJobVersionId);
      const reroute = forcedTaskRerouteIntent(task);
      if (await enqueueStageTask(
        "EXTRACT_DETERMINISTIC_REQUIREMENTS",
        currentState.latestJobVersionId,
        payload,
        clientOrPool,
        ctx,
        reroute,
      )) onSuccessorTaskCreated();
      onTaskRerouted();
      return;
    }
    // An UNMATCHED job the matcher parked (routing_disposition other than POLICY_NO_MATCH) can be re-matched later, and the
    // re-match reads its active requirement set. Extraction writes no job state, so it runs for that job: a no-op here left a
    // version-stale set behind a completed task. A POLICY_NO_MATCH job is owned by the lane router and never matches.
    const rematchableUnmatched = currentState.processingState === "UNMATCHED" &&
      currentState.routingDisposition !== "POLICY_NO_MATCH";
    if (!rematchableUnmatched && ["HARD_REJECTED", "MANUALLY_REMOVED", "UNMATCHED"].includes(currentState.processingState || "")) {
      // Deterministic requirements are not a prerequisite for a terminal
      // hard rejection. Old extraction tasks can remain queued after a gate
      // recalculation; complete them as harmless no-ops rather than creating
      // retry/manual-review noise for a job that cannot advance.
      return;
    }
    // A version-stale active set with a completed run is treated as cached by the extractor unless it is told to reprocess, so a
    // plain task (a state outside the stale seed's list) would leave the old set in place: force the re-extraction.
    const staleActiveSet = !reprocess && !(await jobVersionHasCompletedRequirementsExtraction(
      clientOrPool, ctx, jobVersionId, "DETERMINISTIC", DETERMINISTIC_EXTRACTOR_VERSION,
    )) && (await jobVersionHasCompletedRequirementsExtraction(clientOrPool, ctx, jobVersionId, "DETERMINISTIC"));
    const summary = await dependencies.runRequirementsExtraction(clientOrPool, {
      context: ctx,
      jobVersionIds: [jobVersionId],
      limit: 1,
      quotedMode: "deterministic_only",
      failFastOnQuotedProviderFailure: false,
      ignoreRetryWindow: true,
      reprocess: reprocess || staleActiveSet,
    });
    if (summary.errors > 0) {
      throw new Error(`Deterministic requirement extraction failed for job_version_id=${jobVersionId}.`);
    }
    // The task is done only when the CURRENT extractor version made the active requirement set: an older-version run that the
    // extractor left in place is not a result of this task (it would hide a stale extraction behind a completed task).
    const hasCompletedDeterministicRun = await jobVersionHasCompletedRequirementsExtraction(
      clientOrPool,
      ctx,
      jobVersionId,
      "DETERMINISTIC",
      DETERMINISTIC_EXTRACTOR_VERSION,
    );
    if (!hasCompletedDeterministicRun) {
      throw new Error(
        `No completed deterministic requirement extraction by extractor ${DETERMINISTIC_EXTRACTOR_VERSION} found for job_version_id=${jobVersionId}.`,
      );
    }
    return;
  }

  if (taskType === "APPLY_HARD_GATES") {
    const payload = (task.payload || {}) as Record<string, unknown>;
    const verificationAnswerRevisionId = optionalStringPayload(task, "verification_answer_revision_id");
    // A gate-version refresh: re-evaluate, and when the outcome is unchanged only stamp the audit row (see runHardGates).
    const versionRefresh = payload.version_refresh === true;
    const reprocess = payload.force_policy_recalculation === true ||
      payload.reprocess === true ||
      versionRefresh ||
      verificationAnswerRevisionId !== undefined;
    const currentState = await lookupJobState(clientOrPool, ctx, jobVersionId);

    if (currentState.latestJobVersionId && currentState.latestJobVersionId !== jobVersionId) {
      if (!reprocess) return;
      if (isPlainGateVersionRefresh(task)) {
        // An ENSURE_CURRENT refresh is not a forced task: the job has a newer version, which the version seed keeps current.
        // Record the designed no-op; nothing is rerouted, written or cleared, and the job keeps its state.
        onDesignedNoOp(GATE_REFRESH_SUPERSEDED_VERSION);
        return;
      }
      const canonicalJobId = currentState.canonicalJobId ?? optionalStringPayload(task, "canonical_job_id");
      if (!canonicalJobId) throw new Error(`Forced hard-gate task ${task.taskKey} has no canonical job identity.`);
      const payload = forcedTaskReroutePayload(task, canonicalJobId, currentState.latestJobVersionId);
      const reroute = forcedTaskRerouteIntent(task);
      if (await enqueueStageTask(
        "APPLY_HARD_GATES",
        currentState.latestJobVersionId,
        payload,
        clientOrPool,
        ctx,
        reroute,
      )) onSuccessorTaskCreated();
      onTaskRerouted();
      return;
    }

    // A durable gate task can outlive the job state that created it. This is
    // expected when a prior worker advanced the job before a duplicate/stale
    // task was claimed. Do not turn that stale task into a retry storm. A
    // forced policy recalculation is the explicit exception and must rerun.
    if (!reprocess && currentState.processingState && currentState.processingState !== "RAW_STAGED") {
      return;
    }

    const summary = await dependencies.runHardGates(clientOrPool, {
      context: ctx,
      jobVersionIds: [jobVersionId],
      limit: 1,
      reprocess,
      pageReadHosts: approvedPageReadHostsFromEnv(process.env),
      ...(versionRefresh ? { versionRefresh: true } : {}),
      verificationJobVersionId: jobVersionId,
      ...(verificationAnswerRevisionId
        ? { verificationAnswerRevisionId }
        : {}),
    });
    if (summary.errors > 0) {
      throw new Error(`Hard gate failed for job_version_id=${jobVersionId}.`);
    }
    if (versionRefresh && (summary.stamped ?? 0) > 0) {
      // Stamp-only re-gate: the job keeps its state and its downstream work. Nothing to enqueue and nothing to verify; the
      // after-complete successor logic is skipped too (it would enqueue PUBLISH_EMBEDDING / DECIDE_RECOMMENDATION from the state).
      onStampOnly();
      return;
    }
    const state = await lookupJobState(clientOrPool, ctx, jobVersionId);
    if (!["PREQUALIFIED", "HARD_REJECTED", "NEEDS_VERIFICATION"].includes(state.processingState || "")) {
      throw new Error(`Hard gate left job_version_id=${jobVersionId} in unexpected state ${state.processingState}.`);
    }

    const policyRecheckRequestId = optionalStringPayload(task, "policy_recheck_request_id");
    if (policyRecheckRequestId) {
      const canonicalJobId = state.canonicalJobId ?? optionalStringPayload(task, "canonical_job_id");
      if (!canonicalJobId) {
        throw new Error(`Policy recheck task is missing canonical_job_id for request ${policyRecheckRequestId}.`);
      }
      const resolved = await clientOrPool.query(
        `UPDATE policy_recheck_requests
         SET status = 'RESOLVED',
             resolution_outcome = $5,
             resolved_at = NOW()
         WHERE workspace_id = $1
           AND id = $2::uuid
           AND canonical_job_id = $3::uuid
           AND job_version_id = $4::uuid
           AND status = 'PENDING'
         RETURNING id`,
        [
          ctx.workspaceId,
          policyRecheckRequestId,
          canonicalJobId,
          jobVersionId,
          `DETERMINISTIC_GATE_RECHECK_COMPLETED:${state.processingState}`,
        ]
      );
      if ((resolved.rowCount ?? 0) === 0) {
        const existing = await clientOrPool.query<{ status: string }>(
          `SELECT status FROM policy_recheck_requests WHERE workspace_id = $1 AND id = $2::uuid LIMIT 1`,
          [ctx.workspaceId, policyRecheckRequestId]
        );
        if (!existing.rows[0]) {
          throw new Error(`Policy recheck request ${policyRecheckRequestId} disappeared before resolution.`);
        }
      }
    }
    return;
  }

  if (taskType === "EXTRACT_QUOTED_REQUIREMENTS") {
    const quotedSummary = await dependencies.runRequirementsExtraction(clientOrPool, {
      context: ctx,
      jobVersionIds: [jobVersionId],
      limit: 1,
      quotedMode: "with_quoted",
      ignoreRetryWindow: true,
    });
    // A rate-limited (429) quoted run is capacity, not a result: reschedule the enrichment.
    if ((quotedSummary?.metrics?.quotedRateLimited ?? 0) > 0) {
      throw new ModelRateLimitedError(
        `Quoted requirement extraction was rate limited for job_version_id=${jobVersionId}; rescheduling.`,
        { provider: "model", model: null, retryAfterMs: null, attempts: 1 },
      );
    }
    // Quoted extraction is optional enrichment. The deterministic run is the
    // gate for continuing the pipeline; quoted provider/validation failures
    // remain in the extraction audit and do not create manual-review state.
    // A missing/failed LLM_QUOTED run is expected to be recoverable enrichment
    // debt, not a blocker for embeddings, lane routing, or deterministic match.
    return;
  }

  if (taskType === "PUBLISH_EMBEDDING") {
    const maxItems = Number.parseInt(String(process.env.PIPELINE_TASK_EMBEDDING_BATCH_SIZE || "500"), 10);
    const summary = await dependencies.runEmbeddingBatchWithFallback(
      Number.isFinite(maxItems) && maxItems > 0 ? maxItems : 500,
      clientOrPool,
      {
        context: ctx,
        jobVersionIds: [jobVersionId],
        includeProfileFacts: true,
        includeLanePrototypes: true,
      }
    );
    const fallbackFailed = summary.fallback?.failed ?? 0;
    const onlyRateLimited = (batch: { failed: number; rateLimited?: number } | undefined) =>
      !batch || batch.failed === 0 || (batch.rateLimited ?? 0) === batch.failed;
    if (
      summary.primary.failed > 0 &&
      (summary.primary.rateLimited ?? 0) > 0 &&
      onlyRateLimited(summary.primary) &&
      onlyRateLimited(summary.fallback) &&
      (fallbackFailed > 0 || !summary.fallback)
    ) {
      throw new ModelRateLimitedError(
        `Embedding publication was rate limited for ${summary.primary.failed + fallbackFailed} input(s); rescheduling.`,
        { provider: "embedding", model: null, retryAfterMs: null, attempts: 1 },
      );
    }
    if (summary.primary.failed > 0 && fallbackFailed > 0) {
      throw new Error(
        `Embedding publication failed for ${summary.primary.failed + fallbackFailed} input(s).`
      );
    }
    const usableSpaceIds = [
      summary.seededSpaces.primarySpaceId,
      ...(summary.primary.failed > 0 && summary.fallback
        ? [summary.seededSpaces.fallbackSpaceId]
        : []),
    ];
    const embedded = await jobVersionHasEmbedding(clientOrPool, ctx, jobVersionId, usableSpaceIds);
    if (!embedded) {
      throw new Error(`No published JOB_VERSION embedding found for job_version_id=${jobVersionId}.`);
    }
    return;
  }

  if (taskType === "ROUTE_LANE") {
    const routeState = await lookupJobState(clientOrPool, ctx, jobVersionId);
    if (
      routeState.latestJobVersionId &&
      routeState.latestJobVersionId !== jobVersionId
    ) {
      return;
    }
    // A re-route of a job routed under superseded lane routing content must replay the existing
    // lane decision; the router only replays decisions made under an older lanes version.
    const rerouteSupersededLaneRouting = optionalStringPayload(task, "lane_routing_version") !== undefined;
    const summary = await dependencies.runLaneRouting(clientOrPool, {
      context: ctx,
      jobVersionIds: [jobVersionId],
      limit: 1,
      ...(rerouteSupersededLaneRouting ? { reprocessExisting: true } : {}),
    });
    const state = await lookupJobState(clientOrPool, ctx, jobVersionId);
    // A duplicate or late route task can arrive after a concurrent worker has
    // already completed matching. Treat all downstream states as an
    // idempotent no-op; retrying this task must not create a false failure or
    // dead-letter an already-successful job.
    const processingState = state.processingState;
    if (
      [
        "LANE_ROUTED",
        "UNMATCHED",
        "MATCHED",
        "QUEUED_FOR_AI",
        "DEFERRED_BUDGET",
        "EVALUATING",
        "AI_EVALUATED",
        "EVALUATED",
        "NEEDS_MANUAL_REVIEW",
      ].includes(processingState ?? "")
    ) {
      if (rerouteSupersededLaneRouting && await findSupersededLaneRouting(clientOrPool, ctx, jobVersionId)) {
        // The router selected nothing (for example the posting lost its source-content
        // evidence), so the job would stay blocked from AI enqueue. Fail visibly instead.
        throw new Error(
          `Lane re-route left job_version_id=${jobVersionId} on superseded lane routing content; state=${processingState}.`
        );
      }
      return;
    }
    if (isTechnicalRoutingDeferral(state)) {
      const dependency = classifyRoutingDependency(state.laneEvidence);
      await enqueueDependencyRepair(dependency, task, jobVersionId, clientOrPool, ctx);
      throw new PipelineTaskDependencyBlockedError(
        `${dependency.code}:${jobVersionId}`,
        dependency.repairTaskType,
        `Lane routing is blocked by ${dependency.code} for job_version_id=${jobVersionId}.`,
      );
    }
    if (state.processingState === "ROUTING_DEFERRED" && summary.deferred >= 0) return;
    throw new Error(`Lane routing did not advance job_version_id=${jobVersionId}; state=${state.processingState}.`);
  }

  if (taskType === "MATCH_PROFILE_EVIDENCE") {
    const matchState = await lookupJobState(clientOrPool, ctx, jobVersionId);
    if (
      matchState.latestJobVersionId &&
      matchState.latestJobVersionId !== jobVersionId
    ) {
      return;
    }
    if (matchState.processingState === "NEEDS_MANUAL_REVIEW") {
      const exhausted = await (clientOrPool as QueryClient).query<{ rejection_reason: string | null }>(
        `SELECT rejection_reason FROM canonical_jobs WHERE workspace_id = $1 AND latest_job_version_id = $2::uuid LIMIT 1`,
        [ctx.workspaceId, jobVersionId],
      );
      if ((exhausted.rows[0]?.rejection_reason ?? "").startsWith(EMBEDDING_REPAIR_EXHAUSTED_REASON)) {
        // A retry of an exhausted match must not complete silently: fail with the explicit reason until a person re-opens the repair.
        throw new Error(`${EMBEDDING_REPAIR_EXHAUSTED_REASON}: job_version_id=${jobVersionId} is waiting for manual review of its requirement embeddings.`);
      }
    }
    if (
      ![
        "LANE_ROUTED",
        "MATCHED",
        "UNMATCHED",
        "QUEUED_FOR_AI",
        "DEFERRED_BUDGET",
        "EVALUATING",
        "AI_EVALUATED",
        "EVALUATED",
      ].includes(matchState.processingState || "")
    ) {
      // ROUTING_DEFERRED and NEEDS_VERIFICATION intentionally have no profile
      // match to perform. Complete stale tasks without converting a holding or
      // verification state into a retry/manual-review failure.
      onDesignedNoOp(matchNotApplicable(matchState.processingState || "UNKNOWN_STATE"));
      return;
    }
    const unmatchedSupersededMatchRunId = matchState.processingState === "UNMATCHED"
      ? optionalStringPayload(task, "superseded_match_run_id")
      : undefined;
    if (matchState.processingState === "UNMATCHED") {
      // An UNMATCHED job is re-matched only for an explicit re-match of a run the matcher made under an older policy version
      // (the seed's superseded_match_run_id) while that run is still the job's latest. Any other UNMATCHED job (parked by the
      // current matcher, or a POLICY_NO_MATCH job the lane router owns) has no match to perform.
      if (!unmatchedSupersededMatchRunId || !(await isUnmatchedParkedByOtherMatcher(clientOrPool, ctx, jobVersionId, unmatchedSupersededMatchRunId))) {
        onDesignedNoOp(matchNotApplicable("UNMATCHED"));
        return;
      }
    }
    // A MATCHED job is done only when its latest match is current for the active profile. After
    // the active profile changes, a MATCHED job still points at the superseded profile's match and
    // must be re-matched; returning here made every re-match a silent no-op.
    if (
      matchState.processingState === "MATCHED" &&
      (await jobVersionHasCurrentMatch(clientOrPool, ctx, jobVersionId, { requireCurrentMatcherRules: true }))
    ) {
      return;
    }
    const supersededMatchRunId = optionalStringPayload(task, "superseded_match_run_id");
    // Matching reads only a requirement set the CURRENT extractor version made. An older-version set is refused and a forced
    // re-extraction is queued, keyed by the stale set (a completed repair task of the same extractor version cannot suppress it).
    const hasCompletedDeterministicRun = await jobVersionHasCompletedRequirementsExtraction(
      clientOrPool,
      ctx,
      jobVersionId,
      "DETERMINISTIC",
      DETERMINISTIC_EXTRACTOR_VERSION,
    );
    if (!hasCompletedDeterministicRun) {
      const staleSetId = (await jobVersionHasCompletedRequirementsExtraction(clientOrPool, ctx, jobVersionId, "DETERMINISTIC"))
        ? (await clientOrPool.query<{ active_requirement_set_id: string | null }>(
          `SELECT active_requirement_set_id FROM job_versions WHERE workspace_id = $1 AND id = $2`,
          [ctx.workspaceId, jobVersionId],
        )).rows[0]?.active_requirement_set_id ?? null
        : null;
      const repairInserted = await enqueueStageTask(
        "EXTRACT_DETERMINISTIC_REQUIREMENTS",
        jobVersionId,
        {
          canonical_job_id: (task.payload as Record<string, unknown> | null)?.canonical_job_id,
          job_version_id: jobVersionId,
          repair_existing_state: true,
          ...(staleSetId ? { reprocess: true, stale_requirement_set_id: staleSetId } : {}),
        },
        clientOrPool,
        ctx
      );
      if (repairInserted) onSuccessorTaskCreated();
      throw new PipelineTaskDependencyBlockedError(
        `EXTRACT_DETERMINISTIC_REQUIREMENTS:${jobVersionId}`,
        "EXTRACT_DETERMINISTIC_REQUIREMENTS",
        `Matching is blocked until deterministic requirements are current for job_version_id=${jobVersionId}.`
      );
    }
    const summary = await dependencies.runDeterministicMatcher(clientOrPool, {
      context: ctx,
      jobVersionIds: [jobVersionId],
      limit: 1,
    });
    if (summary.errors > 0) {
      throw new Error(`Deterministic matching reported ${summary.errors} error(s).`);
    }
    if ((summary.blockedOnRequirementEmbeddings ?? []).length > 0) {
      // The matcher stored no match run: a requirement of this job has no published embedding. Queue the embedding repair and
      // wait on it; the match runs once the embeddings exist (never on partial embeddings).
      const dependency = await classifySemanticMatchDependency(clientOrPool, ctx, jobVersionId);
      // Bounded repair: each round is a new PUBLISH_EMBEDDING task (the round is part of its key). A repair task that
      // completed and left a requirement unembedded cannot stall the job forever: after the bound the job goes to
      // NEEDS_MANUAL_REVIEW (an infrastructure failure, never a rejection or a career outcome).
      const plan = await planRequirementEmbeddingRepair(clientOrPool, ctx, jobVersionId);
      if (plan.exhausted) {
        await moveJobToManualReviewForEmbeddings(clientOrPool, ctx, jobVersionId, MAX_REQUIREMENT_EMBEDDING_REPAIR_ROUNDS);
        throw new Error(
          `${EMBEDDING_REPAIR_EXHAUSTED_REASON}: job_version_id=${jobVersionId} still has ${plan.missing} requirement(s) without an embedding after ` +
            `${MAX_REQUIREMENT_EMBEDDING_REPAIR_ROUNDS} repair round(s) without progress; the job is NEEDS_MANUAL_REVIEW.`,
        );
      }
      if (await enqueueDependencyRepair(dependency, task, jobVersionId, clientOrPool, ctx, {
        embedding_repair_round: plan.round,
        embedding_repair_seq: plan.sequence,
        missing_requirements: plan.missing,
      })) {
        onSuccessorTaskCreated();
      }
      throw new PipelineTaskDependencyBlockedError(
        `${dependency.code}:${jobVersionId}`,
        dependency.repairTaskType,
        `Matching is blocked by ${dependency.code} for job_version_id=${jobVersionId} (embedding repair round ${plan.round} of ${MAX_REQUIREMENT_EMBEDDING_REPAIR_ROUNDS}, ${plan.missing} requirement(s) missing).`,
      );
    }
    const state = await lookupJobState(clientOrPool, ctx, jobVersionId);
    if (state.processingState === "UNMATCHED") {
      if (unmatchedSupersededMatchRunId && await isUnmatchedParkedByOtherMatcher(clientOrPool, ctx, jobVersionId, unmatchedSupersededMatchRunId)) {
        // The matcher select equals the seed predicate (unmatchedParkedByOtherMatcherSql), so it can skip the job only if it
        // changed between the seed and the run. The job was UNMATCHED and stays so: a recorded close, never a failure of a
        // job that carries a valid outcome.
        onDesignedNoOp(matchNotApplicable("UNMATCHED_NOT_SELECTABLE"));
        return;
      }
      return;
    }
    if (state.processingState === "MATCHED") {
      if (supersededMatchRunId && !(await jobVersionHasCurrentMatch(clientOrPool, ctx, jobVersionId, { requireCurrentMatcherRules: true }))) {
        // The matcher selected nothing (for example the posting lost its source-content
        // evidence), so the job would keep its superseded-profile match. Fail visibly instead.
        throw new Error(
          `Profile re-match left job_version_id=${jobVersionId} without a current match for the active profile ` +
            `(superseded match_run_id=${supersededMatchRunId}).`
        );
      }
      return;
    }
    if (state.processingState === "LANE_ROUTED" && state.profileMatchStatus === "UNKNOWN") {
      const dependency = await classifySemanticMatchDependency(clientOrPool, ctx, jobVersionId);
      if (await enqueueDependencyRepair(dependency, task, jobVersionId, clientOrPool, ctx)) {
        onSuccessorTaskCreated();
      }
      throw new PipelineTaskDependencyBlockedError(
        `${dependency.code}:${jobVersionId}`,
        dependency.repairTaskType,
        `Matching is blocked by ${dependency.code} for job_version_id=${jobVersionId}.`,
      );
    }
    throw new Error(`Deterministic matching left job_version_id=${jobVersionId} in state ${state.processingState}.`);
  }

  if (taskType === "DECIDE_RECOMMENDATION") {
    const decisionState = await lookupJobState(clientOrPool, ctx, jobVersionId);
    if (decisionState.latestJobVersionId && decisionState.latestJobVersionId !== jobVersionId) {
      // The canonical job advanced after this task was enqueued. Complete the
      // stale task without retrying obsolete work; the current version has its
      // own context-specific task identity.
      return;
    }
    const decidePayload = (task.payload || {}) as Record<string, unknown>;
    // A restored job is decided now, whatever stage it is in and with or without a current match. It has its old result
    // back and the decider keeps it until a re-match, lowered only by a real override.
    const restored = typeof decidePayload.reassessment_reason === "string" && decidePayload.reassessment_reason.startsWith("ARCHIVE_RESTORE:");
    if (restored && !(await jobVersionIsDecidable(clientOrPool, ctx, jobVersionId))) {
      // It keeps the result it had; the stages that complete the content queue the next decision.
      onDesignedNoOp(decisionNotStampable("AWAITING_CONTENT_NOT_DECIDABLE"));
      return;
    }
    if (!restored && ["RAW_STAGED", "PREQUALIFIED"].includes(decisionState.processingState || "")) {
      // Recommendation decisions are downstream of lane routing. A stale
      // decision task can survive a retry or historical replay while the job
      // is still in the pre-lane funnel; it is not a dependency failure and
      // must not create a permanent blocked/manual-review record.
      onDesignedNoOp(decisionNotStampable("PRE_ROUTING_STATE"));
      return;
    }
    if (decisionState.processingState === "MANUALLY_REMOVED") {
      // The user removed the job while its decision task was pending: nothing to decide, and not a failure.
      onDesignedNoOp(decisionNotStampable("JOB_REMOVED"));
      return;
    }
    // Only a decider-version reassessment bypasses the terminal no-op: other enqueuers (a rematch successor, a readiness
    // refresh) set reprocess_existing_state too and must not re-run the decider on a terminal job that already has a decision.
    const reassessment = typeof decidePayload.reassessment_reason === "string" && decidePayload.reassessment_reason.startsWith("DECIDER_VERSION:");
    let terminalWithOutcome = false;
    if (!restored && decisionState.recommendationOutcome && ["HARD_REJECTED", "UNMATCHED"].includes(decisionState.processingState || "")) {
      // A terminal job with a recorded outcome needs no decision run, but only when a decision row already exists for this
      // version (the "completed without result" check expects one) and the task is not a reassessment: a decider-version or
      // readiness reassessment must stamp a decision under the current decider_version. The decider never changes the job's
      // processing state, so a HARD_REJECTED job stays HARD_REJECTED.
      if (!reassessment && await jobVersionHasDecision(clientOrPool, ctx, jobVersionId)) {
        onDesignedNoOp(decisionNotStampable("TERMINAL_HAS_DECISION"));
        return;
      }
      terminalWithOutcome = true;
    }
    // decisionRequiresMatchSql states this rule for the unblock step and the zero check.
    const matchDependentStates = new Set<string>(MATCH_DEPENDENT_STATES);
    const isRoutingDeferred = decisionState.processingState === "ROUTING_DEFERRED";
    const isUnmatched = decisionState.processingState === "UNMATCHED";
    const requiresCurrentMatch =
      !restored &&
      !isRoutingDeferred &&
      !isUnmatched &&
      (decisionState.gateDecision === "PASS" || matchDependentStates.has(decisionState.processingState || ""));
    if (requiresCurrentMatch && !(await jobVersionHasCurrentMatch(clientOrPool, ctx, jobVersionId, { requireCurrentMatcherRules: false }))) {
      const payload = (task.payload || {}) as Record<string, unknown>;
      const matchTaskInserted = await enqueueStageTask(
        "MATCH_PROFILE_EVIDENCE",
        jobVersionId,
        {
          canonical_job_id: payload.canonical_job_id,
          job_version_id: jobVersionId,
        },
        clientOrPool,
        ctx
      );
      if (matchTaskInserted) onSuccessorTaskCreated();
      throw new PipelineTaskDependencyBlockedError(
        `MATCH_PROFILE_EVIDENCE:${jobVersionId}`,
        // The task type the unblock step looks for, not a sentence.
        "MATCH_PROFILE_EVIDENCE",
        `Recommendation decision is blocked until a current match exists for job_version_id=${jobVersionId}.`
      );
    }

    const summary = await dependencies.runRecommendationDecider(clientOrPool, {
      context: ctx,
      jobVersionIds: [jobVersionId],
      limit: 1,
      // A terminal job keeps its stored outcome, eligibility and scores: the decision is stamped only if it agrees with them.
      ...(terminalWithOutcome ? { preserveStoredOutcome: true } : {}),
    });
    if ((summary.outcomeConflicts ?? 0) > 0) {
      throw new TerminalOutcomeConflictError(jobVersionId, summary.outcomeConflictDetails ?? []);
    }
    if (summary.errors > 0) {
      throw new Error(`Recommendation decider reported ${summary.errors} error(s).`);
    }
    // Completion guard: the task is a success only when a decision row exists for this version (stamped under the current
    // decider version for a reassessment), or the decider could not select the job by design, recorded as a repair_action. A
    // decider run that wrote nothing for a job it should have decided is a failure, never a silent completion.
    if (!(await jobVersionHasDecision(clientOrPool, ctx, jobVersionId, reassessment ? DECIDER_VERSION : undefined))) {
      // The job was removed or archived between the claim and the decider run (the decider selects live jobs only).
      const racedState = await (clientOrPool as QueryClient).query<{ archived: boolean; removed: boolean }>(
        `SELECT archived_at IS NOT NULL AS archived, COALESCE(processing_state, processing_status) = 'MANUALLY_REMOVED' AS removed
           FROM canonical_jobs WHERE workspace_id = $1 AND latest_job_version_id = $2::uuid`,
        [ctx.workspaceId, jobVersionId],
      );
      if (racedState.rows[0]?.removed) {
        onDesignedNoOp(decisionNotStampable("JOB_REMOVED"));
        return;
      }
      if (racedState.rows[0]?.archived) {
        onDesignedNoOp(decisionNotStampable("JOB_ARCHIVED"));
        return;
      }
      if (!(await jobVersionIsDecidable(clientOrPool, ctx, jobVersionId))) {
        onDesignedNoOp(decisionNotStampable("AWAITING_CONTENT_NOT_DECIDABLE"));
        return;
      }
      if (isUnmatched && !(await jobVersionHasCurrentMatch(clientOrPool, ctx, jobVersionId, { requireCurrentMatcherRules: false }))) {
        onDesignedNoOp(decisionNotStampable("NO_CURRENT_MATCH_RUN"));
        return;
      }
      throw new Error(`Recommendation decider wrote no decision for decidable job_version_id=${jobVersionId}.`);
    }
    const state = await lookupJobState(clientOrPool, ctx, jobVersionId);
    if (!state.recommendationOutcome) {
      throw new Error(`Recommendation decider left job_version_id=${jobVersionId} without recommendation_outcome.`);
    }
    return;
  }

  if (taskType === "ENQUEUE_EXPLANATION") {
    await requireCurrentLaneRouting(jobVersionId, clientOrPool, ctx);
    await requireCurrentProfileMatchAndDecision(jobVersionId, clientOrPool, ctx);
    // A task created before its job became a lead completes without queueing: a lead waits for no cut-off approval.
    if (await isLeadJobVersion(clientOrPool, ctx.workspaceId, jobVersionId)) {
      onDesignedNoOp(JOB_IS_LEAD_NO_OP_REPAIR_ACTION);
      return;
    }
    // A task whose job is hidden by a passed closing date completes with the reason, so it is reopened after a re-check.
    if (await isClosingDatePassedJobVersion(clientOrPool, ctx.workspaceId, jobVersionId)) {
      onDesignedNoOp(CLOSING_DATE_PASSED_NO_OP_REPAIR_ACTION);
      return;
    }
    // A task created before the cut-off applied waits, visibly, instead of completing without queueing anything.
    if (!(await jobVersionMayReceiveAiWork(clientOrPool, ctx.workspaceId, jobVersionId, readAiWorkSettings()))) {
      throw new PipelineTaskDependencyBlockedError(
        `AI_SCORE_CUTOFF:${jobVersionId}`,
        "OWNER_AI_CUTOFF",
        `job_version_id=${jobVersionId} does not qualify under the approved AI score cut-off and score policy; it waits for the owner's approval or a new decision.`,
      );
    }
    await dependencies.runExplanationQueueEnqueuer(clientOrPool, {
      context: ctx,
      jobVersionIds: [jobVersionId],
      limit: 1,
      budgetRunId,
    });
  }
}

interface PipelineTaskRunMetrics {
  successorTasksCreated: number;
  rerouted: boolean;
  /** A version-refresh gate stamp: the task completes without any successor enqueue. */
  stampOnly?: boolean;
  /** A designed no-op: the task completes without a stage result and records why (src/tasks/designedNoOps.ts). */
  noOpRepairAction?: string;
}

/** Job states a deterministic gate decision leaves a job in; lane routing cannot act on them. */
function gateOutcomeEndsRouting(state: {
  processingState: string | null;
  gateDecision: string | null;
  gateRejectionCodes: string[];
}): boolean {
  if (state.processingState === "HARD_REJECTED") return true;
  // A routable workability verification (unknown work mode, office days, ...) continues through embedding, routing and matching.
  return state.processingState === "NEEDS_VERIFICATION" &&
    !isRoutableWorkabilityVerification(state.gateDecision, state.gateRejectionCodes);
}

async function processClaimedTask(
  task: ClaimedPipelineTask,
  clientOrPool: pg.Pool | pg.PoolClient,
  ctx: WorkspaceContext,
  options: Required<Pick<PipelineStageWorkerOptions, "heartbeatSeconds">> & {
    budgetRunId: string;
    includeTestFixtures: boolean;
  },
  dependencies: PipelineStageWorkerDependencies,
  metrics: PipelineTaskRunMetrics,
): Promise<void> {
  const taskType = task.taskType as PipelineStageTaskType;
  if (!PIPELINE_STAGE_TASK_TYPES.includes(taskType)) {
    throw new Error(`Unsupported pipeline task type: ${task.taskType}`);
  }
  const archivedJob = await archivedJobForPipelineTask(clientOrPool, ctx.workspaceId, task.taskType, task.payload);
  if (archivedJob) {
    const leaseState = await clientOrPool.query<{ status: string; lease_id: string | null }>(
      `SELECT status, lease_id::text AS lease_id
       FROM pipeline_tasks
       WHERE workspace_id = $1 AND id = $2`,
      [ctx.workspaceId, task.taskId],
    );
    const currentLease = leaseState.rows[0];
    if (currentLease?.status === "RUNNING" && currentLease.lease_id === task.leaseId) {
      await completePipelineTaskAndRun(task, clientOrPool, {
        context: ctx,
        repairAction: "SKIPPED_ARCHIVED_JOB",
      });
    }
    return;
  }
  // A lane-routing or embedding task whose job version a deterministic gate has since moved to HARD_REJECTED or to a non-routable
  // NEEDS_VERIFICATION has nothing to act on (routing cannot advance it; embedding it only spends provider calls). Routable
  // workability verification is not covered: it continues through embedding, routing and matching.
  // That is the gate's decision, not a stage failure: record the task as superseded without retry or dead letter, and leave the
  // job state and its gate evidence untouched.
  if (taskType === "ROUTE_LANE" || taskType === "PUBLISH_EMBEDDING") {
    const gateState = await lookupJobState(clientOrPool, ctx, requireStringPayload(task, "job_version_id"));
    if (gateOutcomeEndsRouting(gateState)) {
      await completePipelineTaskAndRun(task, clientOrPool, {
        context: ctx,
        repairAction: "SUPERSEDED_BY_GATE_OUTCOME",
      });
      return;
    }
  }
  const isTestFixture = !options.includeTestFixtures && await taskTargetsTestFixture(task, clientOrPool, ctx);

  let heartbeatTimer: NodeJS.Timeout | null = null;
  if (options.heartbeatSeconds > 0) {
    heartbeatTimer = setInterval(() => {
      heartbeatPipelineTask(task.taskId, task.leaseId, clientOrPool, {
        context: ctx,
        extendLeaseSeconds: Math.max(options.heartbeatSeconds * 3, 60),
      }).catch((error) => {
        console.warn(`Pipeline task heartbeat failed for ${task.taskKey}: ${publicErrorSummary(error, "pipeline")}`);
      });
    }, options.heartbeatSeconds * 1000);
    heartbeatTimer.unref?.();
  }

  try {
    if (isTestFixture) {
      // Preserve the durable task history but do not execute or seed successor
      // work for release-only canaries in an operational worker.
      await completePipelineTaskAndRun(task, clientOrPool, { context: ctx });
      return;
    }
    if (taskType === "PUBLISH_EMBEDDING") {
      const canonicalJobId = requireStringPayload(task, "canonical_job_id");
      const jobVersionId = requireStringPayload(task, "job_version_id");
      if (!(await isCurrentCanonicalJobVersion(clientOrPool, ctx.workspaceId, canonicalJobId, jobVersionId))) {
        const payload = (task.payload || {}) as Record<string, unknown>;
        const intent = TaskIntentV2Schema.safeParse(payload.task_intent);
        const forced = payload.reprocess === true ||
          payload.force_policy_recalculation === true ||
          payload.reprocess_existing_state === true ||
          optionalStringPayload(task, "verification_answer_revision_id") !== undefined ||
          (intent.success && intent.data.mode === "FORCE_RECOMPUTE");
        if (forced) {
          const currentState = await lookupJobState(clientOrPool, ctx, jobVersionId);
          const latestJobVersionId = currentState.latestJobVersionId;
          const currentCanonicalJobId = currentState.canonicalJobId ?? canonicalJobId;
          if (!latestJobVersionId) {
            throw new Error(`Forced embedding task ${task.taskKey} has no authoritative latest job version.`);
          }
          const reroutedPayload = forcedTaskReroutePayload(task, currentCanonicalJobId, latestJobVersionId);
          const reroute = forcedTaskRerouteIntent(task);
          if (await enqueueStageTask(
            "PUBLISH_EMBEDDING",
            latestJobVersionId,
            reroutedPayload,
            clientOrPool,
            ctx,
            reroute,
          )) metrics.successorTasksCreated += 1;
          metrics.rerouted = true;
          await completePipelineTaskAndRun(task, clientOrPool, { context: ctx });
          return;
        }
        console.info(`Superseding stale embedding task ${task.taskKey} without provider work.`);
        await completePipelineTaskAndRun(task, clientOrPool, { context: ctx });
        return;
      }
    }
    if (taskType === "DECIDE_RECOMMENDATION" && (await isAwaitingContentTerminalDecide(task, clientOrPool, ctx))) {
      // A terminal job whose version the decider cannot select (incomplete description or no source content) is awaiting
      // content: its stored outcome is information only. Close with an explicit recorded reason, not a blocked dependency and not a
      // silent no-result; the completed-without-result check and the reopen rule tell it from a lost result by this code.
      await completePipelineTaskAndRun(task, clientOrPool, {
        context: ctx,
        repairAction: decisionNotStampable("AWAITING_CONTENT_NOT_DECIDABLE"),
      });
      return;
    }
    let retrievedObservationId: Awaited<ReturnType<typeof executeStageTask>>;
    try {
      retrievedObservationId = await executeStageTask(
        taskType,
        task,
        clientOrPool,
        ctx,
        dependencies,
        options.budgetRunId,
        () => { metrics.successorTasksCreated += 1; },
        () => { metrics.rerouted = true; },
        () => { metrics.stampOnly = true; },
        (repairAction) => { metrics.noOpRepairAction = repairAction; },
      );
    } catch (error) {
      if (!(error instanceof TerminalOutcomeConflictError)) throw error;
      // Close, do not retry or fail: the recompute is deterministic and the job must keep its state (no PROCESSING_ERROR).
      await completePipelineTaskAndRun(task, clientOrPool, {
        context: ctx,
        repairAction: OUTCOME_CONFLICT_REPAIR_ACTION,
        afterComplete: async (transactionClient) => {
          await (transactionClient as QueryClient).query(
            `UPDATE pipeline_tasks SET payload = payload || jsonb_build_object('outcome_conflict', $3::jsonb)
              WHERE workspace_id = $1 AND id = $2`,
            // The decider version the conflict was closed under scopes the seed exclusion and the zero check to this version.
            [ctx.workspaceId, task.taskId, JSON.stringify({ decider_version: DECIDER_VERSION, details: error.details })],
          );
        },
      });
      return;
    }
    await completePipelineTaskAndRun(task, clientOrPool, {
      context: ctx,
      ...(metrics.noOpRepairAction ? { repairAction: metrics.noOpRepairAction } : {}),
      afterComplete: async (transactionClient) => {
        if (!metrics.rerouted && !metrics.stampOnly) {
          metrics.successorTasksCreated += await maybeEnqueueAfterTask(
            taskType,
            task,
            transactionClient,
            ctx,
            typeof retrievedObservationId === "string" ? retrievedObservationId : undefined,
          );
        }
      },
    });
  } finally {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
    }
  }
}

export async function runPipelineStageTaskWorker(
  clientOrPool?: pg.Pool | pg.PoolClient,
  options: PipelineStageWorkerOptions = {},
  dependencies: PipelineStageWorkerDependencies = defaultDependencies
): Promise<PipelineStageWorkerSummary> {
  const pool = clientOrPool || defaultPool;
  const ownsClient = isPool(pool);
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? 1));
  if (concurrency > MAX_PIPELINE_WORKER_CONCURRENCY) {
    throw new Error(`Pipeline worker concurrency must not exceed ${MAX_PIPELINE_WORKER_CONCURRENCY}.`);
  }
  if (concurrency > 1 && !ownsClient) {
    throw new Error("Pipeline worker concurrency above 1 requires a pg.Pool so each lane has its own connection.");
  }
  const client = ownsClient ? await pool.connect() : pool;
  const ctx = options.context ?? (await resolveWorkspaceContext(client as any));
  const taskTypes = options.taskTypes ?? [...PIPELINE_STAGE_TASK_TYPES];
  // Held AI tasks are not claimed (nor reconciled): they stay PENDING, untouched, until the owner's go.
  const aiWork = readAiWorkSettings();
  const claimTypes = claimableTaskTypes(taskTypes, aiWork);
  const maxTasks = options.maxTasks ?? 100;
  const claimBatchSize = options.claimBatchSize ?? 1;
  const stageQuantum = Math.max(1, Math.floor(options.stageQuantum ?? 1));
  const leaseSeconds = options.leaseSeconds ?? 300;
  const heartbeatSeconds = options.heartbeatSeconds ?? Math.max(15, Math.floor(leaseSeconds / 3));
  const wallClockMs = options.wallClockMs ?? 55 * 60 * 1000;
  const minTimeToStartTaskMs = Math.max(
    0,
    Math.min(options.minTimeToStartTaskMs ?? 120_000, Math.max(0, wallClockMs - 1)),
  );
  const claimedBy = options.claimedBy ?? `stage-worker:${process.pid}`;
  const budgetRunId = options.budgetRunId?.trim() || crypto.randomUUID();
  const claimedByType: Partial<Record<PipelineStageTaskType, number>> = {};
  const startedAt = Date.now();
  const deadlineAt = startedAt + wallClockMs;
  const preparationReserveMs = Math.min(wallClockMs, Math.max(minTimeToStartTaskMs, 1_000));
  const preparationBudgetMs = Math.max(1, wallClockMs - preparationReserveMs);
  const seedTimeBudgetMs = Math.max(1, Math.min(
    Math.floor(options.seedTimeBudgetMs ?? 15_000),
    Math.floor(preparationBudgetMs / 2),
    60_000,
  ));
  const staleReconciliationTimeBudgetMs = Math.max(1, Math.min(
    Math.floor(options.stalePendingReconciliationTimeBudgetMs ?? 10_000),
    preparationBudgetMs - seedTimeBudgetMs,
    60_000,
  ));
  const canStartAnotherTask = () => Date.now() + minTimeToStartTaskMs < deadlineAt;
  const providerCallsAtStart = snapshotProviderCalls();
  const providerMixAtStart = snapshotProviderMix();
  const summary: PipelineStageWorkerSummary = {
    seeded: null,
    stalePendingReconciliation: {
      scannedPending: 0,
      current: 0,
      unresolved: 0,
      wouldReconcile: 0,
      reconciled: 0,
      stalePendingReconciledThisRun: 0,
      deferredByBudget: 0,
      decisions: [],
      byClassification: {},
      byReason: {},
      byTaskType: {},
    },
    claimed: 0,
    completed: 0,
    successorTasksCreated: 0,
    blocked: 0,
    failed: 0,
    deadLettered: 0,
    rateLimitDeferred: 0,
    postingHostsStopped: [],
    laneRoutingSuperseded: 0,
    profileMatchSuperseded: 0,
    decisionSuperseded: 0,
    exitReason: "QUEUE_DRAINED",
    durationMs: 0,
    byType: {},
    errors: [],
  };

  try {
    throwIfWorkerCancelled(options.abortSignal);
    // Waits for a re-match that began between runs (a new profile, for example) start their clock here.
    await syncRematchWaits(client, ctx.workspaceId);

    if (options.seed !== false) {
      summary.seeded = await seedRecoverablePipelineTasks(client as any, {
        context: ctx,
        taskTypes,
        jobVersionIds: options.jobVersionIds,
        observationIds: options.observationIds,
        includeRoutingDeferred: options.includeRoutingDeferred,
        includeTestFixtures: options.includeTestFixtures,
        routingDeferredReplayVersion: options.routingDeferredReplayVersion,
        maxSeedPerType: options.maxSeedPerType,
        timeBudgetMs: seedTimeBudgetMs,
      });
    }

    // An empty type list means "all types" to the reconciler, so it is not called with an emptied one.
    if (options.reconcileStalePending !== false && !(taskTypes.length > 0 && claimTypes.length === 0)) {
      const reconciliationBudgetRemainingMs = Math.max(
        1,
        Math.min(staleReconciliationTimeBudgetMs, preparationBudgetMs - (Date.now() - startedAt)),
      );
      summary.stalePendingReconciliation = await reconcileStalePendingPipelineTasks(
        client as pg.PoolClient,
        ctx,
        {
          apply: true,
          limit: options.maxStalePendingReconciliation ?? 100,
          timeBudgetMs: reconciliationBudgetRemainingMs,
          taskTypes: claimTypes,
          jobVersionIds: options.jobVersionIds,
          observationIds: options.observationIds,
        },
      );
    }

    type RoundEntry = {
      taskType: PipelineStageTaskType;
      claimLimit: number;
      reserved: number;
      exhausted: boolean;
    };
    type ClaimSlot = { entry: RoundEntry; limit: number };
    type Round = {
      entries: RoundEntry[];
      index: number;
      openClaims: number;
      madeProgress: boolean;
      settled: Array<() => void>;
    };
    let round: Round | null = null;
    let dispatchDone = false;
    let reservedTotal = 0;
    const reservedByType: Partial<Record<PipelineStageTaskType, number>> = {};
    let fatalError: unknown = null;
    let stopping = false;
    const stageLimitFor = (taskType: PipelineStageTaskType) =>
      Math.max(1, Math.floor(options.maxTasksByType?.[taskType] ?? maxTasks));
    const committedForType = (taskType: PipelineStageTaskType) =>
      (claimedByType[taskType] ?? 0) + (reservedByType[taskType] ?? 0);

    // Hands out claim slots in the order of the former sequential loop: one
    // round-robin pass over the stage plan, at most `claimLimit` per stage, a
    // stage is skipped for the pass once it returns no work, and the run ends
    // after a round without progress or once every stage limit is reached.
    // Several lanes may hold slots at once; all bookkeeping is synchronous
    // between awaits, so the global and per-stage budgets cannot be overshot.
    const nextClaimSlot = (): ClaimSlot | "WAIT" | null => {
      while (true) {
        if (dispatchDone || stopping) return null;
        if (summary.claimed + reservedTotal >= maxTasks || !canStartAnotherTask()) return null;
        if (!round) {
          const plan = planPipelineStageRound(
            claimTypes,
            stageQuantum,
            claimedByType,
            options.maxTasksByType ?? {},
            maxTasks,
            maxTasks - summary.claimed,
          );
          round = {
            entries: plan.map(({ taskType, claimLimit }) => ({ taskType, claimLimit, reserved: 0, exhausted: false })),
            index: 0,
            openClaims: 0,
            madeProgress: false,
            settled: [],
          };
        }
        const currentRound: Round = round;
        while (currentRound.index < currentRound.entries.length) {
          const entry = currentRound.entries[currentRound.index];
          const stageLimit = stageLimitFor(entry.taskType);
          if (entry.exhausted || entry.reserved >= entry.claimLimit || committedForType(entry.taskType) >= stageLimit) {
            currentRound.index += 1;
            continue;
          }
          const limit = Math.min(
            claimBatchSize,
            entry.claimLimit - entry.reserved,
            maxTasks - summary.claimed - reservedTotal,
            stageLimit - committedForType(entry.taskType),
          );
          entry.reserved += limit;
          reservedTotal += limit;
          reservedByType[entry.taskType] = (reservedByType[entry.taskType] ?? 0) + limit;
          currentRound.openClaims += 1;
          return { entry, limit };
        }
        if (currentRound.openClaims > 0) return "WAIT";
        if (!currentRound.madeProgress || claimTypes.every((taskType) => (claimedByType[taskType] ?? 0) >= stageLimitFor(taskType))) {
          dispatchDone = true;
          return null;
        }
        round = null;
      }
    };

    const wakeRoundWaiters = () => {
      const currentRound: Round | null = round;
      if (currentRound) for (const wake of currentRound.settled.splice(0)) wake();
    };

    const settleClaimSlot = (slot: ClaimSlot, claimedCount: number) => {
      slot.entry.reserved -= slot.limit - claimedCount;
      reservedTotal -= slot.limit;
      reservedByType[slot.entry.taskType] = (reservedByType[slot.entry.taskType] ?? 0) - slot.limit;
      // Claimed tasks count against the run and stage budgets as soon as they
      // are leased, even before their lane starts processing them.
      summary.claimed += claimedCount;
      claimedByType[slot.entry.taskType] = (claimedByType[slot.entry.taskType] ?? 0) + claimedCount;
      if (claimedCount === 0) slot.entry.exhausted = true;
      const currentRound: Round | null = round;
      if (!currentRound) return;
      if (claimedCount > 0) currentRound.madeProgress = true;
      currentRound.openClaims -= 1;
      if (currentRound.openClaims === 0) wakeRoundWaiters();
    };

    const waitForRoundToSettle = () => new Promise<void>((resolve) => {
      const currentRound: Round | null = round;
      if (!currentRound || currentRound.openClaims === 0 || stopping) resolve();
      else currentRound.settled.push(resolve);
    });

    const typeMutex = new KeyedMutex();
    const jobMutex = new KeyedMutex();

    const processTaskInLane = async (task: ClaimedPipelineTask, laneClient: pg.PoolClient) => {
      incrementWorker(summary, task.taskType, "claimed");
      const taskMetrics: PipelineTaskRunMetrics = { successorTasksCreated: 0, rerouted: false };
      const taskStartedAt = Date.now();
      try {
        // Keep the cancellation check inside the lease-release catch:
        // aborting immediately after claim must never strand a RUNNING
        // task until its lease expires.
        throwIfWorkerCancelled(options.abortSignal);
        await processClaimedTask(
          task,
          laneClient as any,
          ctx,
          {
            heartbeatSeconds,
            budgetRunId,
            includeTestFixtures: options.includeTestFixtures === true,
          },
          dependencies,
          taskMetrics,
        );
        summary.completed += 1;
        incrementWorker(summary, task.taskType, "completed");
        throwIfWorkerCancelled(options.abortSignal);
      } catch (error) {
        if (error instanceof PipelineWorkerCancelledError) {
          await releasePipelineTaskForRetry(
            task,
            error.message,
            laneClient as any,
            { context: ctx }
          ).catch((releaseError) => {
            summary.errors.push({
              taskType: task.taskType,
              taskKey: task.taskKey,
              error: `Cancellation lease release failed: ${releaseError instanceof Error ? releaseError.message : String(releaseError)}`,
            });
          });
          throw error;
        }
        if (error instanceof PipelineTaskDependencyBlockedError) {
          await blockPipelineTask(
            task,
            {
              blockedOn: error.blockedOn,
              reason: error.message,
              repairAction: error.repairAction,
            },
            laneClient as any,
            { context: ctx }
          );
          summary.blocked += 1;
          if (error instanceof LaneRoutingSupersededError) summary.laneRoutingSuperseded += 1;
          if (error instanceof ProfileMatchSupersededError) summary.profileMatchSuperseded += 1;
          if (error instanceof DecisionSupersededError) summary.decisionSuperseded += 1;
          incrementWorker(summary, task.taskType, "blocked");
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        if (isRateLimitedFailure(error)) {
          // Capacity, not a job outcome: reschedule without consuming an attempt, never
          // dead-letter and never mark the job PROCESSING_ERROR. The claim was already counted
          // once against this lane's budget; the deferral adds nothing to it.
          await deferPipelineTaskForRateLimit(
            task,
            `RATE_LIMITED: ${message}`,
            rateLimitedRetryAt(rateLimitRetryAfterMs(error)),
            laneClient as any,
            { context: ctx },
          );
          summary.rateLimitDeferred += 1;
          return;
        }
        const exhausted = countedAttempts(task.attemptNumber, task.waitedAttempts) >= task.maxAttempts;
        await failPipelineTask(task, message, laneClient as any, {
          context: ctx,
          ...(error instanceof PipelineTaskRetryAtError && error.retryAt
            ? { retryAt: error.retryAt }
            : {}),
        });
        if (task.taskType === "FETCH_JOB_CONTENT") {
          await markGmailFetchOutcome(
            requireStringPayload(task, "observation_id"),
            laneClient as any,
            ctx,
            exhausted ? "FETCH_FAILED" : "FETCH_PENDING",
            exhausted ? "SOURCE_BLOCKED" : "SOURCE_PENDING",
            message,
          );
        }
        if (exhausted) {
          if (task.taskType !== "FETCH_JOB_CONTENT") {
            await markTaskTargetProcessingError(task, laneClient as any, ctx, message);
          }
          summary.deadLettered += 1;
          incrementWorker(summary, task.taskType, "deadLettered");
        }
        summary.failed += 1;
        incrementWorker(summary, task.taskType, "failed");
        summary.errors.push({ taskType: task.taskType, taskKey: task.taskKey, error: message });
      } finally {
        summary.successorTasksCreated += taskMetrics.successorTasksCreated;
        summary.byType[task.taskType].executionDurationMs += Date.now() - taskStartedAt;
      }
    };

    // One lane = one connection running claim -> process -> complete exactly
    // like the former sequential loop. Task failures take the retry and
    // dead-letter path above. Any other error (claim, lease bookkeeping,
    // cancellation) stops new claims, lets the other lanes finish their
    // in-flight tasks, and is rethrown so the worker exits non-zero.
    const runLane = async (laneClient: pg.PoolClient) => {
      try {
        while (!stopping) {
          throwIfWorkerCancelled(options.abortSignal);
          const slot = nextClaimSlot();
          if (slot === null) return;
          if (slot === "WAIT") {
            await waitForRoundToSettle();
            continue;
          }
          const taskType = slot.entry.taskType;
          const runSlot = async () => {
            let claimedTasks: ClaimedPipelineTask[] = [];
            try {
              if (!stopping) {
                claimedTasks = await claimPipelineTasks(
                  {
                    taskType,
                    limit: slot.limit,
                    leaseSeconds,
                    claimedBy,
                    jobVersionIds: options.jobVersionIds,
                    observationIds: options.observationIds,
                  },
                  laneClient as any,
                  { context: ctx }
                );
              }
            } finally {
              settleClaimSlot(slot, claimedTasks.length);
            }
            for (const task of claimedTasks) {
              const targetKey = pipelineTaskTargetKey(task.payload);
              if (targetKey) await jobMutex.run(targetKey, () => processTaskInLane(task, laneClient));
              else await processTaskInLane(task, laneClient);
            }
          };
          // Stages with shared state (see SERIAL_PIPELINE_TASK_TYPES) hold
          // their type lock from claim to completion, so at most one of their
          // tasks is leased at a time.
          if (SERIAL_PIPELINE_TASK_TYPES.has(taskType)) await typeMutex.run(`type:${taskType}`, runSlot);
          else await runSlot();
        }
      } catch (error) {
        if (fatalError === null) fatalError = error;
        stopping = true;
        wakeRoundWaiters();
      }
    };

    const laneClients: pg.PoolClient[] = [client as pg.PoolClient];
    try {
      for (let lane = 1; lane < concurrency; lane += 1) {
        laneClients.push(await (pool as pg.Pool).connect());
      }
      await Promise.all(laneClients.map((laneClient) => runLane(laneClient)));
    } finally {
      for (const laneClient of laneClients.slice(1)) laneClient.release();
    }
    if (fatalError !== null) throw fatalError;

    const durationMs = Date.now() - startedAt;
    for (const stageSummary of Object.values(summary.byType)) {
      stageSummary.secondsPerClaimedTask = stageSummary.claimed > 0
        ? Math.round((stageSummary.executionDurationMs / stageSummary.claimed) / 10) / 100
        : null;
    }
    const stageLimitsReached = claimTypes.length > 0 && claimTypes.every((taskType) =>
      (claimedByType[taskType] ?? 0) >= Math.max(1, Math.floor(options.maxTasksByType?.[taskType] ?? maxTasks))
    );
    // A lead's unstarted queue row is not waiting AI work: it is superseded here whether or not the owner's switch
    // is open, because the enqueuer and the evaluation worker, which also do this, do not run while it is closed.
    if (taskTypes.includes(AI_WORK_TASK_TYPE)) {
      const supersededLeadRows = await supersedeLeadEvaluationQueueRows(client, { workspaceId: ctx.workspaceId });
      if (supersededLeadRows > 0) {
        console.log(`[pipeline-worker] superseded ${supersededLeadRows} evaluation queue row(s) of leads.`);
      }
    }
    summary.postingHostsStopped = stoppedPostingHosts();
    if (summary.postingHostsStopped.length > 0) {
      console.warn(`[pipeline-worker] posting hosts stopped for this run (tasks rescheduled, none failed): ${JSON.stringify(summary.postingHostsStopped)}`);
    }
    summary.durationMs = durationMs;
    summary.providerCalls = summarizeProviderCalls(diffProviderCalls(providerCallsAtStart, snapshotProviderCalls()));
    if (summary.providerCalls.total_calls > 0) {
      console.log(`[pipeline-worker] provider calls this run: ${JSON.stringify(summary.providerCalls)}`);
    }
    summary.providerMix = summarizeProviderMix(diffProviderMix(providerMixAtStart, snapshotProviderMix()));
    if (summary.providerMix.ai_calls > 0) {
      console.log(`[pipeline-worker] provider mix this run: ${JSON.stringify(summary.providerMix)}`);
    }
    if (summary.providerMix.stop_rule_triggered) {
      console.warn(`[pipeline-worker] !!! STOP RULE: ${summary.providerMix.stop_rule_reasons.join("; ")}. Pause scaling and review the provider mix.`);
    }
    summary.exitReason = summary.claimed >= maxTasks
      ? "MAX_TASKS_REACHED"
      : durationMs >= wallClockMs || !canStartAnotherTask()
        ? "WALL_CLOCK_BUDGET_REACHED"
        : stageLimitsReached
          ? "STAGE_LIMIT_REACHED"
          : "QUEUE_DRAINED";
    if (taskTypes.includes(AI_WORK_TASK_TYPE)) {
      summary.aiWork = await describeAiWork(client, ctx.workspaceId, AI_EVALUATION_OUTCOMES, aiWork);
      if (aiWork.mode === "HELD") {
        console.warn(`[pipeline-worker] AI work is held (${aiWork.reason}): ${JSON.stringify(summary.aiWork)}`);
      }
    }

    // Waits that began or ended during this run.
    await syncRematchWaits(client, ctx.workspaceId);
    return summary;
  } finally {
    if (ownsClient && typeof (client as any).release === "function") {
      (client as pg.PoolClient).release();
    }
  }
}

/** The production stage dependencies, for tests that replace a single stage. */
export const defaultPipelineStageWorkerDependencies: PipelineStageWorkerDependencies = defaultDependencies;
