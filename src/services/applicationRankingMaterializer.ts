import pg from "pg";

import {
  evaluateJobFreshness,
  evaluateMobilityMatch,
  freshnessCurveScore,
  type FreshnessEvaluationResult,
  type MobilityEvaluationResult,
} from "../policy/stage3PolicyEngine.js";
import { resolveWorkspacePreferenceContext, type ResolvedWorkspacePreferenceContext } from "../policy/workspacePreferenceRegistry.js";
import type { WorkspaceContext } from "../workspace/context.js";
import { isRepostFreshnessBasis } from "../contracts/postingFacts.js";
import {
  readListAgeLimit,
  resolvePostingAge,
  type ListAgeLimit,
  type PostingAge,
} from "../modules/decision/index.js";
import type { Stage3ApplicationPriorityWeights, Stage3WorkPreferences } from "../policy/stage3Contracts.js";
import {
  calculateRanking,
  INITIAL_RANKING_WEIGHTS,
  RANKING_COMPOSITE_VERSION,
  calculateStage3PriorityScore,
  type RankingAiLabels,
  type RankingComponents,
  type RankingWeights,
} from "./applicationRanking.js";
import {
  CULTURE_SCORE_DERIVATION_VERSION,
  scoreCultureEvidenceFromQuote,
  type CultureEvidenceSignal,
} from "./cultureEvidenceScoring.js";

export interface ApplyNowContextRow extends pg.QueryResultRow {
  workspace_id: string;
  canonical_job_id: string;
  job_version_id: string;
  profile_version_id: string;
  match_run_id: string;
  deterministic_decision_id: string;
  deterministic_context_fingerprint: string;
  application_readiness_status: string;
  application_readiness_fingerprint: string | null;
  decision_readiness_fingerprint: string | null;
  decision_evidence_revision_hash: string | null;
  current_evidence_revision_hash: string | null;
  culture_source_name: string | null;
  culture_source_url: string | null;
  culture_source_observed_at: Date | string | null;
  match_job_content_hash: string;
  current_job_content_hash: string;
  current_job_description: string;
  company_name: string;
  location: string | null;
  workplace_type: string | null;
  posted_at: Date | string | null;
  reposted_at: Date | string | null;
  source_updated_at: Date | string | null;
  freshness_basis: string | null;
  first_seen_at: Date | string | null;
  /** Earliest first_seen_at over every version of the job: a new version or a re-import never resets it. */
  job_first_seen_at?: Date | string | null;
  last_seen_at: Date | string | null;
  current_artifact_status: string;
  version_mismatch: boolean;
  gate_status: string;
  primary_lane: string | null;
  lane_confidence: string | null;
  recommendation_outcome: string;
  recommendation_requirement_score: string | number | null;
  recommendation_coverage_score: string | number | null;
  recommendation_evidence_completeness: string | number | null;
  deterministic_match_score: string | number | null;
  deterministic_match_coverage: string | number | null;
  evaluation_id: string | null;
  evaluation_context_fingerprint: string | null;
  evaluation_job_content_hash: string | null;
  evaluation_payload: Record<string, unknown> | null;
  ranking_policy_version: number;
  ranking_weights: RankingWeights;
  minimum_ranking_confidence: string | number;
  policy_recheck_required: boolean;
}

export interface RankingMaterializationResult {
  readonly dryRun: boolean;
  readonly eligibleApplyNowJobs: number;
  readonly snapshotsWouldInsert: number;
  readonly snapshotsInserted: number;
  readonly snapshotsAlreadyCurrent: number;
  readonly missingCurrentEvaluations: number;
  readonly incompleteRequiredInputs: number;
  /** The list age limit the run was given; "not set" has a notice and moves nothing (lists apply it at read time). */
  readonly listAgeLimit?: ListAgeLimit;
  /** Set when the workspace's latest ranking policy is invalid; nothing was written and the caller must fail loudly. */
  readonly policyError?: string;
}

export const CURRENT_APPLY_NOW_CONTEXT_QUERY = `
  SELECT
    shortlist.workspace_id,
    shortlist.canonical_job_id,
    shortlist.job_version_id::uuid AS job_version_id,
    active_profile.id AS profile_version_id,
    current_match.id AS match_run_id,
    current_decision.id AS deterministic_decision_id,
    current_decision.context_fingerprint AS deterministic_context_fingerprint,
    readiness.readiness_status AS application_readiness_status,
    readiness.readiness_fingerprint AS application_readiness_fingerprint,
    current_decision.readiness_fingerprint AS decision_readiness_fingerprint,
    current_decision.evidence_revision_hash AS decision_evidence_revision_hash,
    job_version.evidence_revision_hash AS current_evidence_revision_hash,
    culture_source.source_name AS culture_source_name,
    culture_source.source_url AS culture_source_url,
    COALESCE(job_version.source_published_at, job_version.first_seen_at) AS culture_source_observed_at,
    current_match.job_content_hash AS match_job_content_hash,
    job_version.content_hash AS current_job_content_hash,
    job_version.description_text AS current_job_description,
    job.company_name,
    job.location,
    job.workplace_type,
    job_version.source_published_at AS posted_at,
    job_version.reposted_at,
    job_version.source_updated_at,
    job_version.freshness_basis,
    job_version.first_seen_at,
    (
      SELECT MIN(any_version.first_seen_at)
      FROM job_versions AS any_version
      WHERE any_version.workspace_id = job.workspace_id
        AND any_version.canonical_job_id = job.id
    ) AS job_first_seen_at,
    job_version.last_seen_at,
    shortlist.current_artifact_status,
    shortlist.version_mismatch,
    shortlist.gate_status,
    shortlist.primary_lane,
    shortlist.lane_confidence,
    shortlist.recommendation_outcome,
    shortlist.recommendation_requirement_score,
    shortlist.recommendation_coverage_score,
    shortlist.recommendation_evidence_completeness,
    shortlist.deterministic_match_score,
    shortlist.deterministic_match_coverage,
    current_evaluation.id AS evaluation_id,
    current_evaluation.context_fingerprint AS evaluation_context_fingerprint,
    current_evaluation.job_content_hash AS evaluation_job_content_hash,
    current_evaluation.full_evaluation_payload AS evaluation_payload,
    current_policy.policy_version AS ranking_policy_version,
    current_policy.weights AS ranking_weights,
    current_policy.minimum_ranking_confidence,
    shortlist.policy_recheck_required
  FROM v_apply_now_jobs_scoped AS shortlist
  JOIN canonical_jobs AS job
    ON job.workspace_id = shortlist.workspace_id
   AND job.id = shortlist.canonical_job_id
   AND job.archived_at IS NULL
   AND job.latest_job_version_id = shortlist.job_version_id::uuid
  JOIN job_versions AS job_version
    ON job_version.workspace_id = job.workspace_id
   AND job_version.canonical_job_id = job.id
   AND job_version.id = job.latest_job_version_id
  JOIN v_application_readiness_current AS readiness
    ON readiness.workspace_id = job.workspace_id
   AND readiness.canonical_job_id = job.id
   AND readiness.job_version_id = job_version.id
   AND readiness.readiness_status = 'READY'
  JOIN LATERAL (
    SELECT profile.id
    FROM profile_versions AS profile
    WHERE profile.workspace_id = job.workspace_id
      AND profile.status = 'ACTIVE'
    ORDER BY profile.created_at DESC, profile.id DESC
    LIMIT 1
  ) AS active_profile ON TRUE
  JOIN match_runs AS current_match
    ON current_match.workspace_id = job.workspace_id
   AND current_match.id = job.latest_match_run_id
   AND current_match.canonical_job_id = job.id
   AND current_match.job_version_id = job_version.id
   AND current_match.profile_version_id = active_profile.id
   AND current_match.status = 'COMPLETED'
   AND job_version.active_requirement_set_id IS NOT NULL
   AND current_match.requirement_set_id = job_version.active_requirement_set_id
   AND current_match.job_content_hash = job_version.content_hash
   AND current_match.context_fingerprint IS NOT NULL
  JOIN deterministic_decisions AS current_decision
    ON current_decision.workspace_id = job.workspace_id
   AND current_decision.id = job.latest_deterministic_decision_id
   AND current_decision.canonical_job_id = job.id
   AND current_decision.job_version_id = job_version.id
   AND current_decision.match_run_id = current_match.id
   AND current_decision.context_fingerprint IS NOT NULL
  LEFT JOIN LATERAL (
    SELECT evaluation.id, evaluation.context_fingerprint,
           evaluation.job_content_hash, evaluation.full_evaluation_payload
    FROM ai_evaluations AS evaluation
    WHERE evaluation.workspace_id = job.workspace_id
      AND evaluation.canonical_job_id = job.id
      AND evaluation.job_version_id = job_version.id
      AND evaluation.profile_version_id = active_profile.id
      AND evaluation.match_run_id = current_match.id
      AND evaluation.deterministic_decision_id = current_decision.id
      AND evaluation.job_content_hash = job_version.content_hash
      AND evaluation.context_fingerprint = current_decision.context_fingerprint
    ORDER BY evaluation.evaluated_at DESC, evaluation.id DESC
    LIMIT 1
  ) AS current_evaluation ON TRUE
  LEFT JOIN LATERAL (
    SELECT observation.source_name, observation.source_url
    FROM raw_job_observations AS observation
    WHERE observation.workspace_id = job.workspace_id
      AND observation.job_version_id = job_version.id
    ORDER BY observation.retrieved_at DESC, observation.id DESC
    LIMIT 1
  ) AS culture_source ON TRUE
  JOIN LATERAL (
    SELECT policy.policy_version, policy.weights, policy.minimum_ranking_confidence
    FROM ranking_policies AS policy
    WHERE policy.workspace_id = job.workspace_id
      AND ($3::integer IS NULL OR policy.policy_version = $3::integer)
    ORDER BY policy.policy_version DESC
    LIMIT 1
  ) AS current_policy ON TRUE
  WHERE shortlist.workspace_id = $1
    AND (COALESCE(array_length($2::uuid[], 1), 0) = 0
         OR shortlist.job_version_id::uuid = ANY($2::uuid[]))
    AND shortlist.gate_status = 'PASS'
    AND shortlist.recommendation_eligibility = 'ELIGIBLE'
    AND shortlist.recommendation_outcome IN ('PRIORITY', 'REVIEW')
    AND shortlist.current_artifact_status IN (
      'CURRENT_OR_NOT_APPLICABLE', 'EVALUATION_MISSING', 'EVALUATION_STALE'
    )
`;

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** The stored adjusted score is always a 0-1 fraction (the decider writes it so); anything else is treated as missing. */
function adjustedScoreToPercent(value: unknown): number | null {
  const score = toFiniteNumber(value);
  if (score === null) return null;
  // Out of range is bad data: it counts as a missing required input (never Top 10), not as a percent to guess.
  if (score < 0 || score > 1) return null;
  return score * 100;
}

function scoreFromFraction(value: unknown): number | null {
  const score = toFiniteNumber(value);
  if (score === null) return null;
  if (score >= 0 && score <= 1) return score * 100;
  return score >= 0 && score <= 100 ? score : null;
}

function laneConfidenceScore(value: string | null): number | null {
  switch (value?.toLowerCase()) {
    case "high": return 100;
    case "medium": return 65;
    case "low": return 30;
    default: return null;
  }
}

const CULTURE_EVIDENCE_SIGNALS: ReadonlySet<string> = new Set([
  "AUTONOMY",
  "POLITICS_RISK",
  "SENSORY_WORKLOAD_RISK",
  "FOCUS_PROTECTION",
]);

function isCultureEvidenceSignal(value: unknown): value is CultureEvidenceSignal {
  return typeof value === "string" && CULTURE_EVIDENCE_SIGNALS.has(value);
}

const CULTURE_PRIORITY_POLICY_VERSION = "culture_priority_mapping_v1";
const DEFAULT_CULTURE_SIGNAL_ORDER: readonly CultureEvidenceSignal[] = [
  "AUTONOMY",
  "FOCUS_PROTECTION",
  "POLITICS_RISK",
  "SENSORY_WORKLOAD_RISK",
];

type CulturePriorityPreference = NonNullable<Stage3WorkPreferences["culture_priorities"]>[number];
export type NormalizedCultureEvidence = {
  signal: CultureEvidenceSignal;
  score: number | null;
  quote: string | null;
  source_name: string | null;
  source_url: string | null;
  observed_at: string | null;
  scope: "JOB_DESCRIPTION";
  confidence: "MEDIUM" | "UNKNOWN";
  uncertainty_code: string | null;
  score_derivation_version: string;
};

export interface CulturePriorityAssessment {
  readonly score: number | null;
  readonly configured: boolean;
  readonly mapped: readonly { name: string; signal: CultureEvidenceSignal; configured_weight: number; priority_order: number }[];
  readonly unmapped: readonly string[];
}

function cultureSignalForPriority(name: string): CultureEvidenceSignal | null {
  const normalized = name.trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  if (["AUTONOMY", "AUTONOMOUS_WORK"].includes(normalized)) return "AUTONOMY";
  if (["POLITICS_RISK", "LOW_POLITICS", "LOW_ORGANIZATIONAL_POLITICS"].includes(normalized)) return "POLITICS_RISK";
  if (["SENSORY_WORKLOAD_RISK", "SENSORY_WORKLOAD", "LOW_SENSORY_WORKLOAD"].includes(normalized)) return "SENSORY_WORKLOAD_RISK";
  if (["FOCUS_PROTECTION", "DEEP_FOCUS", "LOW_MEETING_LOAD", "FEWER_MEETINGS"].includes(normalized)) return "FOCUS_PROTECTION";
  return null;
}

function observationTimestamp(value: Date | string | null): string | null {
  if (value === null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function normalizedCultureEvidence(
  row: ApplyNowContextRow,
  priorities: readonly CulturePriorityPreference[] = [],
): NormalizedCultureEvidence[] {
  const rawEvidence = row.evaluation_payload?.culture_evidence;
  if (!Array.isArray(rawEvidence)) return [];
  const evidence = rawEvidence.filter(
    (item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item)
  );
  const signalCounts = new Map<CultureEvidenceSignal, number>();
  for (const item of evidence) {
    if (!isCultureEvidenceSignal(item.signal)) continue;
    signalCounts.set(item.signal, (signalCounts.get(item.signal) ?? 0) + 1);
  }
  const preferredSignalOrder = priorities
    .map((priority) => ({ priority, signal: cultureSignalForPriority(priority.name) }))
    .filter((item): item is { priority: CulturePriorityPreference; signal: CultureEvidenceSignal } => item.signal !== null)
    .sort((left, right) => left.priority.priority_order - right.priority.priority_order);
  const signalOrder = [
    ...new Set([
      ...preferredSignalOrder.map((item) => item.signal),
      ...DEFAULT_CULTURE_SIGNAL_ORDER,
    ]),
  ];
  const sourceName = typeof row.culture_source_name === "string" && row.culture_source_name.trim()
    ? row.culture_source_name.trim()
    : null;
  const sourceUrl = typeof row.culture_source_url === "string" && /^https:\/\//i.test(row.culture_source_url)
    ? row.culture_source_url
    : null;
  const observedAt = observationTimestamp(row.culture_source_observed_at);
  const candidates = evidence.flatMap((item) => isCultureEvidenceSignal(item.signal)
    ? [{ item, signal: item.signal }]
    : []).sort((left, right) => signalOrder.indexOf(left.signal) - signalOrder.indexOf(right.signal));
  const usedQuotes = new Set<string>();

  return candidates.map(({ item, signal }) => {
    const rawQuote = item.quote;
    const quote = signalCounts.get(signal) === 1
      && typeof rawQuote === "string"
      && rawQuote.length > 0
      && row.current_job_description.includes(rawQuote)
      ? rawQuote
      : null;
    const quoteKey = quote?.toLowerCase().replace(/\s+/g, " ").trim() ?? null;
    const duplicateQuote = quoteKey !== null && usedQuotes.has(quoteKey);
    if (quoteKey !== null) usedQuotes.add(quoteKey);
    const sourceCurrent = sourceName !== null && observedAt !== null;
    const score = quote === null || duplicateQuote || !sourceCurrent
      ? null
      : scoreCultureEvidenceFromQuote(signal, quote);
    const uncertaintyCode = quote === null
      ? "SOURCE_QUOTE_NOT_VERIFIED"
      : duplicateQuote
        ? "DUPLICATE_QUOTE_NOT_COUNTED"
        : !sourceCurrent
          ? "CULTURE_SOURCE_ATTRIBUTION_MISSING"
          : score === null ? "NO_SUPPORTED_SIGNAL" : null;

    return {
      signal,
      score,
      quote,
      source_name: sourceName,
      source_url: sourceUrl,
      observed_at: observedAt,
      scope: "JOB_DESCRIPTION",
      confidence: score === null ? "UNKNOWN" : "MEDIUM",
      uncertainty_code: uncertaintyCode,
      score_derivation_version: CULTURE_SCORE_DERIVATION_VERSION,
    };
  });
}

function assessCulturePriorities(
  evidence: readonly NormalizedCultureEvidence[],
  priorities: readonly CulturePriorityPreference[],
): CulturePriorityAssessment {
  const configured = priorities.some((priority) => priority.configured_weight > 0);
  const mappedBySignal = new Map<CultureEvidenceSignal, CulturePriorityAssessment["mapped"][number]>();
  const unmapped: string[] = [];
  for (const priority of priorities.filter((item) => item.configured_weight > 0)) {
    const signal = cultureSignalForPriority(priority.name);
    if (!signal) {
      unmapped.push(priority.name);
      continue;
    }
    const prior = mappedBySignal.get(signal);
    mappedBySignal.set(signal, {
      name: priority.name,
      signal,
      configured_weight: Math.max(prior?.configured_weight ?? 0, priority.configured_weight),
      priority_order: Math.min(prior?.priority_order ?? priority.priority_order, priority.priority_order),
    });
  }
  const mapped = [...mappedBySignal.values()].sort((left, right) => left.priority_order - right.priority_order);
  if (!configured || unmapped.length > 0 || mapped.length === 0) {
    return { score: null, configured, mapped, unmapped };
  }

  let weightedScore = 0;
  let totalWeight = 0;
  for (const priority of mapped) {
    const score = evidence.find((item) => item.signal === priority.signal)?.score;
    if (score === null || score === undefined) return { score: null, configured, mapped, unmapped };
    const adjustedScore = priority.signal === "POLITICS_RISK" || priority.signal === "SENSORY_WORKLOAD_RISK"
      ? 100 - score
      : score;
    weightedScore += adjustedScore * priority.configured_weight;
    totalWeight += priority.configured_weight;
  }
  return {
    score: totalWeight > 0 ? Number((weightedScore / totalWeight).toFixed(2)) : null,
    configured,
    mapped,
    unmapped,
  };
}

/**
 * Weights of AI-derived terms that earlier policy versions carried. They are display-only now
 * (AGENTS.md invariant 11), so a policy may list them only with weight 0.
 */
const RETIRED_AI_WEIGHT_NAMES: ReadonlySet<string> = new Set([
  "autonomy",
  "politicsRisk",
  "sensoryWorkloadRisk",
  "strategicValue",
]);

export function parseRankingWeights(value: unknown): RankingWeights {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("The active ranking policy weights are not a JSON object.");
  }
  const weights = value as Record<string, unknown>;
  const names = Object.keys(INITIAL_RANKING_WEIGHTS) as Array<keyof RankingWeights>;
  const parsed = {} as Record<keyof RankingWeights, number>;
  for (const name of names) {
    const weight = toFiniteNumber(weights[name]);
    if (weight === null || weight < 0) {
      throw new Error(`The active ranking policy has an invalid ${name} weight.`);
    }
    parsed[name] = weight;
  }
  for (const name of Object.keys(weights)) {
    if ((names as string[]).includes(name)) continue;
    if (!RETIRED_AI_WEIGHT_NAMES.has(name)) {
      throw new Error("The active ranking policy contains unsupported ranking weights.");
    }
    const retired = toFiniteNumber(weights[name]);
    if (retired === null || retired !== 0) {
      throw new Error(
        `The active ranking policy gives the AI-derived term ${name} a weight; AI terms are display-only and must be 0.`
      );
    }
  }
  return parsed;
}

function buildComponents(row: ApplyNowContextRow): RankingComponents {
  return {
    // The stored ADJUSTED score (raw match score lowered by the role-shape downranks), on the 0-100 scale of the raw one.
    requirementFit: adjustedScoreToPercent(row.recommendation_requirement_score),
    requirementCoverage: toFiniteNumber(row.deterministic_match_coverage),
    evidenceCompleteness: scoreFromFraction(row.recommendation_evidence_completeness),
    laneConfidence: laneConfidenceScore(row.lane_confidence),
  };
}

/** Display-only labels from the AI culture evidence. They are stored, never weighted. */
function buildAiLabels(
  cultureEvidence: readonly NormalizedCultureEvidence[],
  culturePriorityScore: number | null,
): RankingAiLabels {
  const cultureScore = (signal: CultureEvidenceSignal) =>
    cultureEvidence.find((evidence) => evidence.signal === signal)?.score ?? null;
  return {
    autonomy: cultureScore("AUTONOMY"),
    politicsRisk: cultureScore("POLITICS_RISK"),
    sensoryWorkloadRisk: cultureScore("SENSORY_WORKLOAD_RISK"),
    focusProtection: cultureScore("FOCUS_PROTECTION"),
    culturePriorityFit: culturePriorityScore,
  };
}

function componentAvailability(
  components: RankingComponents,
  aiLabels: RankingAiLabels,
  freshnessScore: number | null,
  mobility: MobilityEvaluationResult,
): Record<string, boolean> {
  return {
    ...Object.fromEntries(Object.entries(components).map(([name, score]) => [name, score !== null && score !== undefined])),
    ...Object.fromEntries(Object.entries(aiLabels).map(([name, score]) => ["ai_label_" + name, score !== null && score !== undefined])),
    freshness: freshnessScore !== null,
    remote_from_home_base: mobility.remote_from_home_base_score !== null,
    temporary_abroad: mobility.temporary_abroad_score !== null,
    country_flexibility: mobility.country_flexibility_score !== null,
    office_requirement: mobility.office_requirement_score !== null,
    timezone_compatibility: mobility.timezone_compatibility_score !== null,
  };
}

function componentProvenance(
  row: ApplyNowContextRow,
  preferenceContext: ResolvedWorkspacePreferenceContext | null,
  postingAge: PostingAge,
  freshnessScore: number | null,
  mobility: MobilityEvaluationResult,
  priorityWeights: Stage3ApplicationPriorityWeights,
  cultureEvidence: readonly NormalizedCultureEvidence[],
  culturePriority: CulturePriorityAssessment,
  effectiveRankingWeights: RankingWeights,
  asOfIso: string,
): Record<string, unknown> {
  return {
    schema_version: "5.4.0",
    stage3_priority_derivation_version: "base_freshness_remote_v1",
    stage3_preference_context_id: preferenceContext?.contextId ?? null,
    stage3_preference_revisions: preferenceContext?.revisionsByDomain ?? {},
    application_priority_weights: priorityWeights,
    ranking_policy_version: row.ranking_policy_version,
    ranking_composite_version: RANKING_COMPOSITE_VERSION,
    ai_labels_display_only: true,
    ai_notes_pending: row.evaluation_id === null,
    culture_priority_policy_version: CULTURE_PRIORITY_POLICY_VERSION,
    effective_ranking_weights: effectiveRankingWeights,
    culture_priority: {
      score: culturePriority.score,
      configured: culturePriority.configured,
      mapped_preferences: culturePriority.mapped,
      unmapped_preferences: culturePriority.unmapped,
      missing_evidence_signals: culturePriority.mapped
        .filter((priority) => {
          const score = cultureEvidence.find((item) => item.signal === priority.signal)?.score;
          return score === null || score === undefined;
        })
        .map((priority) => priority.signal),
    },
    freshness: {
      // The score and the age come from the list age basis (later of posting and repost date, else first seen).
      score: freshnessScore,
      job_age_days: postingAge.ageDays,
      basis: postingAge.basis,
      basis_at: postingAge.basisAt,
      age_computed_at: asOfIso,
      confidence: postingAge.basis === 'POSTED_AT' || postingAge.basis === 'REPOSTED_AT' ? 'HIGH' : 'LOW',
      evidence: postingAge.ageDays === null
        ? 'No posting date, repost date or first-seen date is available; posting age is unknown.'
        : `Age ${postingAge.ageDays} days from ${postingAge.basis} (${postingAge.basisAt}).`,
    },
    mobility: {
      remote_from_home_base_status: mobility.remote_from_home_base_status,
      temporary_work_abroad_status: mobility.temporary_work_abroad_status,
      work_from_anywhere_status: mobility.work_from_anywhere_status,
      remote_from_home_base_score: mobility.remote_from_home_base_score,
      temporary_abroad_score: mobility.temporary_abroad_score,
      country_flexibility_score: mobility.country_flexibility_score,
      office_requirement_score: mobility.office_requirement_score,
      timezone_compatibility_score: mobility.timezone_compatibility_score,
      remote_freedom_score: mobility.remote_freedom_score,
      evidence: mobility.evidence,
    },
    culture_score_derivation_version: CULTURE_SCORE_DERIVATION_VERSION,
    requirement_fit: "canonical_jobs.recommendation_requirement_score",
    requirement_coverage: "canonical_jobs.deterministic_match_coverage",
    evidence_completeness: "canonical_jobs.recommendation_evidence_completeness",
    lane_confidence: {
      source: "canonical_jobs.lane_confidence",
      mapping_version: "lane_confidence_ordinal_v1",
    },
    ai_evaluation_id: row.evaluation_id,
    context_fingerprint: row.evaluation_context_fingerprint,
    culture_evidence: cultureEvidence,
    policy_recheck_required: row.policy_recheck_required,
  };
}

export interface ScoredApplyNowRow {
  readonly evaluation: { id: string; payload: Record<string, unknown> } | null;
  readonly evaluationRow: ApplyNowContextRow;
  readonly cultureEvidence: readonly NormalizedCultureEvidence[];
  readonly culturePriority: CulturePriorityAssessment;
  readonly components: RankingComponents;
  readonly aiLabels: RankingAiLabels;
  readonly freshness: FreshnessEvaluationResult;
  /** Age on the list basis, computed at `asOf`. */
  readonly postingAge: PostingAge;
  /** Freshness term of the priority score from `postingAge`; null when the age is unknown. */
  readonly freshnessScore: number | null;
  readonly mobility: MobilityEvaluationResult;
  readonly priorityWeights: Stage3ApplicationPriorityWeights;
  readonly weights: RankingWeights;
  readonly ranking: ReturnType<typeof calculateRanking>;
  readonly finalPriorityScore: number | null;
  readonly currentContext: boolean;
  readonly componentMissing: boolean;
}

/** Pure scoring of one Apply Now context row under the given policy weights. No database access. */
export function scoreApplyNowRow(
  row: ApplyNowContextRow,
  preferenceContext: ResolvedWorkspacePreferenceContext | null,
  rawWeights: unknown,
  asOf: Date = new Date(),
): ScoredApplyNowRow {
  // A job without a current, matching AI evaluation is still ranked from its deterministic
  // terms and flagged "AI notes pending"; the AI labels are then all NULL.
  const evaluation = row.evaluation_id !== null
    && row.evaluation_payload !== null
    && row.evaluation_context_fingerprint === row.deterministic_context_fingerprint
    && row.evaluation_job_content_hash === row.current_job_content_hash
    ? { id: row.evaluation_id, payload: row.evaluation_payload }
    : null;
  const evaluationRow: ApplyNowContextRow = evaluation === null
    ? { ...row, evaluation_id: null, evaluation_payload: null, evaluation_context_fingerprint: null }
    : row;

  const stage3Preferences = preferenceContext?.stage3;
  const culturePreferences = stage3Preferences?.culture_priorities ?? [];
  const cultureEvidence = normalizedCultureEvidence(evaluationRow, culturePreferences);
  const culturePriority = assessCulturePriorities(cultureEvidence, culturePreferences);
  const components = buildComponents(row);
  const aiLabels = buildAiLabels(cultureEvidence, culturePriority.score);
  const freshness = evaluateJobFreshness({
    posted_at: row.posted_at,
    reposted_at: row.reposted_at,
    source_updated_at: row.source_updated_at,
    first_seen_at: row.first_seen_at,
    freshness_basis: row.freshness_basis,
    is_repost: isRepostFreshnessBasis(row.freshness_basis),
    posting_identity_is_new: row.freshness_basis === 'NEW_POSTING_ID',
  }, stage3Preferences?.freshness, asOf);
  const postingAge = resolvePostingAge({
    postedAt: row.posted_at,
    repostedAt: row.reposted_at,
    repostConfirmed: isRepostFreshnessBasis(row.freshness_basis),
    firstSeenAt: row.job_first_seen_at ?? row.first_seen_at,
  }, asOf);
  const freshnessScore = postingAge.ageDays === null ? null : freshnessCurveScore(postingAge.ageDays);
  const mobility = evaluateMobilityMatch({
    workplace_type: row.workplace_type ?? undefined,
    location: row.location ?? undefined,
    description: row.current_job_description,
  }, stage3Preferences?.mobility);
  const configuredPriorityWeights = stage3Preferences?.application_priority_weights;
  const priorityWeights: Stage3ApplicationPriorityWeights = configuredPriorityWeights ?? {
    base_rank_pct: 75,
    freshness_pct: 12.5,
    remote_freedom_pct: 12.5,
  };
  const weights = parseRankingWeights(rawWeights);
  const minConfidence = toFiniteNumber(row.minimum_ranking_confidence);
  if (minConfidence === null) throw new Error("The active ranking policy has an invalid confidence threshold.");
  const currentContext =
    row.current_artifact_status === "CURRENT_OR_NOT_APPLICABLE" ||
    row.current_artifact_status === "EVALUATION_MISSING" ||
    row.current_artifact_status === "EVALUATION_STALE";
  const ranking = calculateRanking(
    components,
    {
      gatePassed: row.gate_status === "PASS",
      laneCurrent: Boolean(row.primary_lane?.trim()),
      matchCurrent: row.match_job_content_hash === row.current_job_content_hash,
      deterministicDecisionCurrent: Boolean(row.deterministic_decision_id && row.deterministic_context_fingerprint),
      contextVersionMismatch: row.version_mismatch,
      policyRecheckRequired: row.policy_recheck_required,
    },
    { weights, minimumRankingConfidence: minConfidence }
  );
  const finalPriorityScore = calculateStage3PriorityScore(
    ranking.overallRankScore,
    {
      freshnessScore,
      remoteFreedomScore: mobility.remote_freedom_score,
    },
    {
      baseRankWeight: priorityWeights.base_rank_pct / 100,
      freshnessWeight: priorityWeights.freshness_pct / 100,
      remoteFreedomWeight: priorityWeights.remote_freedom_pct / 100,
    }
  );
  return {
    evaluation, evaluationRow, cultureEvidence, culturePriority, components, aiLabels,
    freshness, postingAge, freshnessScore, mobility, priorityWeights, weights, ranking, finalPriorityScore, currentContext,
    componentMissing: components.requirementFit === null
      || components.requirementCoverage === null
      || components.evidenceCompleteness === null
      || components.laneConfidence === null,
  };
}

export async function materializeApplicationRankings(
  pool: pg.Pool,
  workspaceId: string,
  options: {
    readonly dryRun?: boolean;
    readonly context?: WorkspaceContext;
    readonly preferenceContext?: ResolvedWorkspacePreferenceContext | null;
    readonly jobVersionIds?: readonly string[];
    /** The clock of the run; ages are computed from it. */
    readonly asOf?: Date;
    /** Value of the active `lists` revision (null until that domain is published). Read only to report the limit. */
    readonly activeLists?: { readonly list_age_limit_days?: unknown } | null;
  } = {}
): Promise<RankingMaterializationResult> {
  const asOf = options.asOf ?? new Date();
  const listAgeLimit = readListAgeLimit(options.activeLists);
  const client = await pool.connect();
  let committed = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    if (options.context && options.context.workspaceId !== workspaceId) {
      throw new Error(`Ranking workspace mismatch: expected ${workspaceId}, received ${options.context.workspaceId}.`);
    }
    const preferenceContext = options.preferenceContext !== undefined
      ? options.preferenceContext
      : options.context
        ? await resolveWorkspacePreferenceContext(client, options.context, ['stage3'])
        : null;
    const { rows } = await client.query<ApplyNowContextRow>(CURRENT_APPLY_NOW_CONTEXT_QUERY, [
      workspaceId,
      options.jobVersionIds ?? [],
      null,
    ]);
    const result: { -readonly [K in keyof RankingMaterializationResult]: RankingMaterializationResult[K] } = {
      dryRun: options.dryRun === true,
      eligibleApplyNowJobs: rows.length,
      snapshotsWouldInsert: 0,
      snapshotsInserted: 0,
      snapshotsAlreadyCurrent: 0,
      missingCurrentEvaluations: 0,
      incompleteRequiredInputs: 0,
      listAgeLimit,
    };

    // An invalid latest policy (for example one that weights an AI term) stops this workspace with an
    // explicit error and no writes; it does not throw out of the call mid-transaction.
    // The latest policy is checked on its own, so an invalid policy is signalled even with no eligible rows.
    const latestPolicy = await client.query<{ weights: unknown }>(
      "SELECT weights FROM ranking_policies WHERE workspace_id = $1 ORDER BY policy_version DESC LIMIT 1",
      [workspaceId],
    );
    if (latestPolicy.rows.length > 0) {
      try {
        parseRankingWeights(latestPolicy.rows[0]!.weights);
      } catch (error) {
        await client.query("ROLLBACK");
        committed = true;
        return { ...result, policyError: error instanceof Error ? error.message : String(error) };
      }
    }

    for (const row of rows) {
      if (
        row.application_readiness_status !== "READY" ||
        !row.application_readiness_fingerprint ||
        row.application_readiness_fingerprint !== row.decision_readiness_fingerprint ||
        !row.current_evidence_revision_hash ||
        row.decision_evidence_revision_hash !== row.current_evidence_revision_hash
      ) {
        result.incompleteRequiredInputs += 1;
        continue;
      }
      const scored = scoreApplyNowRow(row, preferenceContext, row.ranking_weights, asOf);
      if (scored.evaluation === null) result.missingCurrentEvaluations += 1;
      if (scored.componentMissing) result.incompleteRequiredInputs += 1;
      if (scored.ranking.overallRankScore === null || scored.finalPriorityScore === null) {
        result.incompleteRequiredInputs += 1;
        continue;
      }
      const {
        evaluation, evaluationRow, cultureEvidence, culturePriority, components, aiLabels,
        postingAge, freshnessScore, mobility, priorityWeights, weights, ranking, finalPriorityScore, currentContext,
      } = scored;
      if (options.dryRun === true) {
        result.snapshotsWouldInsert += 1;
        continue;
      }

      const insert = await client.query(
        `INSERT INTO job_ranking_snapshots (
           workspace_id, canonical_job_id, job_version_id, profile_version_id,
           match_run_id, deterministic_decision_id, ai_evaluation_id,
           ranking_policy_version, context_fingerprint,
           requirement_fit_score, requirement_coverage_score,
           evidence_completeness_score, lane_confidence_score, autonomy_score,
           politics_risk_score, sensory_workload_risk_score, strategic_value_score,
           focus_protection_score, building_ratio_score, interaction_burden_score,
           overall_rank_score, ranking_confidence, is_top_ten_ready,
           policy_recheck_required, component_availability, component_provenance,
           base_rank_score, freshness_score, remote_freedom_score,
           final_application_priority_score, remote_from_home_base_score,
           temporary_abroad_score, country_flexibility_score, office_requirement_score,
           timezone_compatibility_score, employment_verifiability_score,
           preference_user_id, preference_context_id, culture_priority_score
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9,
           $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20,
           $21, $22, $23, $24, $25::jsonb, $26::jsonb,
           $27, $28, $29, $30, $31, $32, $33, $34, $35, $36, $37, $38, $39
         ) ON CONFLICT (
           workspace_id, canonical_job_id, job_version_id, profile_version_id,
           match_run_id, deterministic_decision_id, ai_evaluation_id,
           ranking_policy_version, preference_context_id, context_fingerprint
         ) DO NOTHING`,
        [
          row.workspace_id,
          row.canonical_job_id,
          row.job_version_id,
          row.profile_version_id,
          row.match_run_id,
          row.deterministic_decision_id,
          evaluationRow.evaluation_id,
          row.ranking_policy_version,
          row.deterministic_context_fingerprint,
          components.requirementFit,
          components.requirementCoverage,
          components.evidenceCompleteness,
          components.laneConfidence,
          aiLabels.autonomy,
          aiLabels.politicsRisk,
          aiLabels.sensoryWorkloadRisk,
          null,
          aiLabels.focusProtection,
          toFiniteNumber(evaluation?.payload.building_research_ratio),
          toFiniteNumber(evaluation?.payload.interaction_load),
          finalPriorityScore,
          ranking.rankingConfidence,
          ranking.topTenReady && currentContext,
          row.policy_recheck_required,
          JSON.stringify(componentAvailability(components, aiLabels, freshnessScore, mobility)),
          JSON.stringify(componentProvenance(
            evaluationRow,
            preferenceContext,
            postingAge,
            freshnessScore,
            mobility,
            priorityWeights,
            cultureEvidence,
            culturePriority,
            weights,
            asOf.toISOString(),
          )),
          ranking.overallRankScore,
          freshnessScore,
          mobility.remote_freedom_score,
          finalPriorityScore,
          mobility.remote_from_home_base_score,
          mobility.temporary_abroad_score,
          mobility.country_flexibility_score,
          mobility.office_requirement_score,
          mobility.timezone_compatibility_score,
          null,
          preferenceContext?.contextId ? preferenceContext.userId : null,
          preferenceContext?.contextId ?? null,
          culturePriority.score,
        ]
      );
      if ((insert.rowCount ?? 0) > 0) result.snapshotsInserted += 1;
      else result.snapshotsAlreadyCurrent += 1;
    }

    if (options.dryRun === true) {
      await client.query("ROLLBACK");
    } else {
      await client.query("COMMIT");
    }
    committed = true;
    return result;
  } catch (error) {
    if (!committed) await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
