import pg from "pg";
import dotenv from "dotenv";
import { pgPoolConfig } from "../db/pgSsl.js";
import { resolveWorkspaceContext, type WorkspaceContext } from "../workspace/context.js";
import { stableStringify, sha256Hex } from "../config/structuredLoader.js";
import { RecommendationDecisionSchema } from "../decision/contracts.js";
import { assessAvailability } from "../decision/availability.js";
import { evaluateDecisionPolicy } from "../policy/decisionPolicy.js";
import { resolveWorkspacePolicySnapshot } from "../policy/policySnapshot.js";
import { resolveWorkspacePreferenceContext, STAGE_PREFERENCE_DOMAINS } from "../modules/profile/index.js";
import { sourceContentEvidencePredicate } from "./descriptionQuality.js";
import {
  evaluateCompensationPolicy,
  evaluateJobFreshness,
  inferOpportunityCategory,
  type CompensationEvaluationResult,
} from "../policy/stage3PolicyEngine.js";
import { resolveCompensationEvidence } from "./compensationEvidence.js";
import { buildCompensationReadinessCheck } from "./compensationReadiness.js";
import { resolveFrankfurterSgdRate } from "../policy/fxRateService.js";
import { JobSourceEvidenceSchema, type JobSourceEvidence } from "../contracts/jobSourceEvidence.js";
import type { MaterialReadinessCheck } from "../contracts/applicationReadiness.js";
import { assessApplicationReadiness, buildApplicationReadinessFingerprint, QUALIFICATION_COMPARATOR_VERSION } from "../eligibility/applicationReadiness.js";
import { assessHiringTerritoryReadiness, assessTravelReadiness, assessWorkModeReadiness } from "../eligibility/workabilityReadiness.js";
import { buildEvidenceRevisionHash } from "../ingestion/jobSourceEvidence.js";
import { resolveEffectiveWorkabilityPolicy } from "./effectiveWorkabilityPolicy.js";
import { findOnsiteException } from "./onsiteExceptions.js";
import { buildPipelineTaskContextFingerprint } from "./artifactContext.js";
import { liftedAwaitingRematchSql, restoredAwaitingRematchSql } from "./profileMatchCurrency.js";
import { publicErrorSummary } from "../security/publicErrorSummary.js";
import { isRepostFreshnessBasis, parseFreshnessBasis } from "../contracts/postingFacts.js";
import { MIN_CONFIRMED_REQUIREMENTS } from "../requirements/requirementKinds.js";
import { DECIDER_VERSION } from "./deciderVersion.js";
import {
  AWAITING_REMATCH_NOTE,
  STORED_SCORE_CARRIED_NOTE,
  keepStoredOutcome,
  syncRematchWaits,
  type KeptResult,
} from "../modules/decision/index.js";
import { applyRoleShapePenalty, assessRoleShape, roleShapeFingerprint, ROLE_SHAPE_POLICY_VERSION } from "./roleShape.js";
import { assessCareerTrack, capOutcome, CAREER_TRACK_POLICY_VERSION, parseTrackExperience, type TrackRequirement } from "./careerTrack.js";
import {
  confirmedEmploymentType,
  confirmedFactEvidenceKey,
  confirmedFactEvidenceQuote,
  confirmedJobFactsHash,
  confirmedTravelEvidence,
  confirmedWorkModeEvidence,
  confirmedWorkplaceType,
  gateAppliedConfirmedFacts,
  loadCurrentConfirmedJobFacts,
  withConfirmedTerritory,
} from "./confirmedJobFacts.js";

dotenv.config();
dotenv.config({ path: ".env.local" });

const defaultPool = new pg.Pool(pgPoolConfig(process.env.DATABASE_URL));

export const EVIDENCE_CONFIDENCE_POLICY_VERSION = "evidence_confidence_v1";

/** Few extracted requirements mean little evidence behind the score: confidence is LOW; the score itself is not touched. */
export function assessEvidenceConfidence(requirementCount: number | null): {
  level: "NORMAL" | "LOW";
  reason: "THIN_POSTING" | null;
  requirement_count: number | null;
  threshold: number;
} {
  const thin = requirementCount !== null && requirementCount < MIN_CONFIRMED_REQUIREMENTS;
  return {
    level: thin ? "LOW" : "NORMAL",
    reason: thin ? "THIN_POSTING" : null,
    requirement_count: requirementCount,
    threshold: MIN_CONFIRMED_REQUIREMENTS,
  };
}

/** A thin posting cannot be PRIORITY: too little evidence stands behind the score. Only PRIORITY is lowered; the score is not touched. */
export function applyThinPostingCap<T extends string>(outcome: T, confidence: { level: "NORMAL" | "LOW" }): T | "REVIEW" {
  return confidence.level === "LOW" && outcome === "PRIORITY" ? "REVIEW" : outcome;
}

export interface OutcomeConflictDetail {
  canonical_job_id: string;
  job_version_id: string;
  stored_outcome: string | null;
  recomputed_outcome: string;
  stored_eligibility: string | null;
  recomputed_eligibility: string;
  eligibility_rule_id: string | null;
  outcome_rule_id: string | null;
  /** Rule and note codes of the recomputation (posting quotes left out). */
  recomputed_notes: string[];
}

export interface RecommendationDeciderSummary {
  updated: number;
  decisionsInserted: number;
  errors: number;
  /** Jobs in `preserveStoredOutcome` mode whose recomputed outcome or eligibility differs from the stored one (nothing written for them). */
  outcomeConflicts?: number;
  /** One entry per conflict: the stored and the recomputed outcome and eligibility (ids and codes only). */
  outcomeConflictDetails?: OutcomeConflictDetail[];
  policySnapshotId: string;
  policySnapshotHash: string;
}

type GateDecision = "PASS" | "NEEDS_VERIFICATION" | "HARD_REJECT";

function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function normalizeWorkabilityFacts(value: unknown): Record<string, unknown> {
  if (!value) return {};
  if (typeof value === "object") return value as any;
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as any;
    } catch {
      return {};
    }
  }
  return {};
}

/**
 * The canonical job's employment type as an employment route, mapped like the gate's
 * structured-value rule (applyGlobalGates): CONTRACT, else PERMANENT for PERMANENT /
 * FULL_TIME / FTE; anything else (PART_TIME, TEMPORARY, UNKNOWN) is returned unchanged.
 */
export function employmentRouteFromJob(value: unknown): string {
  const raw = String(value ?? "UNKNOWN").trim().toUpperCase();
  if (raw.includes("CONTRACT")) return "CONTRACT";
  if (raw.includes("PERMANENT") || raw.includes("FULL_TIME") || raw === "FTE") return "PERMANENT";
  return raw === "" ? "UNKNOWN" : raw;
}

function normalizeGateDecision(raw: unknown): GateDecision | null {
  if (raw == null) return null;
  const normalized = String(raw).trim().toUpperCase();
  if (normalized === "PASS") return "PASS";
  if (normalized === "NEEDS_VERIFICATION") return "NEEDS_VERIFICATION";
  if (normalized === "HARD_REJECT") return "HARD_REJECT";

  // Legacy/unknown values (e.g. "FAIL") must not crash the deterministic decider.
  // Treat as unknown so the decision policy defaults to VERIFY/TRACK.
  return null;
}

function inferGateDecisionFromProcessingState(stateRaw: unknown): GateDecision | null {
  const state = typeof stateRaw === "string" ? stateRaw.trim().toUpperCase() : "";
  if (!state) return null;
  if (state === "HARD_REJECTED") return "HARD_REJECT";
  if (state === "NEEDS_VERIFICATION") return "NEEDS_VERIFICATION";
  if (state === "RAW_STAGED") return null;
  return "PASS";
}

function computeEvidenceCompleteness(workplaceTypeRaw: unknown, workabilityFactsRaw: unknown): number {
  const workplaceType = typeof workplaceTypeRaw === "string" ? workplaceTypeRaw : "UNKNOWN";
  const facts = normalizeWorkabilityFacts(workabilityFactsRaw);
  const officeDaysMax = facts["office_days_max"];
  const employmentType = facts["employment_type"];
  const travelPctMax = facts["travel_pct_max"];

  const hasWorkplaceType = ["REMOTE", "HYBRID", "ONSITE"].includes(workplaceType) ? 1 : 0;
  const hasRemoteOrOfficeDays = workplaceType === "REMOTE" || officeDaysMax != null ? 1 : 0;
  const hasEmploymentType =
    employmentType === "PERMANENT" || employmentType === "CONTRACT" ? 1 : 0;
  const dimensions = [
    hasWorkplaceType,
    hasRemoteOrOfficeDays,
    hasEmploymentType,
    travelPctMax != null ? 1 : null,
  ].filter((value): value is number => value !== null);
  const completeness = dimensions.length > 0
    ? dimensions.reduce((total, value) => total + value, 0) / dimensions.length
    : 0;
  return Number(completeness.toFixed(3));
}

function jsonRecord(value: unknown): Record<string, unknown> | null {
  let candidate = value;
  if (typeof candidate === "string") {
    try {
      candidate = JSON.parse(candidate) as unknown;
    } catch {
      return null;
    }
  }
  return candidate !== null && typeof candidate === "object" && !Array.isArray(candidate)
    ? candidate as Record<string, unknown>
    : null;
}

function parseSourceEvidence(value: unknown): JobSourceEvidence | null {
  const record = jsonRecord(value);
  if (!record) return null;
  const parsed = JobSourceEvidenceSchema.safeParse(record);
  return parsed.success ? parsed.data : null;
}

function readinessCheck(
  key: MaterialReadinessCheck["key"],
  status: MaterialReadinessCheck["status"],
  rationale: string,
  assessedAt: string,
  options: {
    readonly reasonCode?: string | null;
    readonly evidenceKeys?: string[];
    readonly importance?: MaterialReadinessCheck["importance"];
    readonly policyReference?: string | null;
    readonly expiresAt?: string | null;
  } = {},
): MaterialReadinessCheck {
  return {
    key,
    status,
    importance: options.importance ?? "MUST",
    reason_code: options.reasonCode ?? null,
    rationale,
    evidence_keys: options.evidenceKeys ?? [],
    policy_reference: options.policyReference ?? null,
    assessed_at: assessedAt,
    expires_at: options.expiresAt ?? null,
  };
}

function sha256Json(value: unknown): string {
  return sha256Hex(stableStringify(value));
}

function availabilityEvidenceHash(value: unknown): string | null {
  const record = jsonRecord(value);
  if (!record) return null;
  const spans = Array.isArray(record.evidence)
    ? record.evidence.flatMap((item) => {
        const span = jsonRecord(item);
        return span ? [{
          evidence_key: span.evidence_key ?? null,
          quote_text: span.quote_text ?? null,
          source_name: span.source_name ?? null,
          source_external_id: span.source_external_id ?? null,
          source_url: span.source_url ?? null,
        }] : [];
      })
    : [];
  return sha256Json({
    status: record.status ?? null,
    verification_method: record.verification_method ?? null,
    reason_code: record.reason_code ?? null,
    evidence: spans,
  });
}

function availabilityEvidenceHashForJob(sourceEvidence: JobSourceEvidence | null, stored: unknown): string | null {
  return availabilityEvidenceHash(sourceEvidence?.availability ?? stored);
}

function asIso(value: Date | string | null): string | null {
  if (value === null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export interface MandatoryQualificationCounts {
  total_mandatory: number | string;
  matched_mandatory: number | string;
  blocked_mandatory: number | string;
  unresolved_mandatory: number | string;
}

/**
 * Counts a job's MUST requirements against its current match run.
 *
 * NO_MATCH is the matcher's starting value: it means "no supporting evidence was found", not "the
 * evidence contradicts the requirement". Only a degree or credential that the matcher compared
 * against the profile and found short (it records a qualification code) counts as blocked. A
 * free-text MUST with no evidence lowers coverage instead; counting it here as well would punish it
 * twice. Optional credentials (PREFERRED_CERT_GAP) never block.
 */
export async function loadMandatoryQualificationCounts(
  client: Pick<pg.PoolClient, "query">,
  args: { workspaceId: string; canonicalJobId: string; matchRunId: string; jobVersionId: string; requirementSetId: string },
): Promise<MandatoryQualificationCounts[]> {
  const { rows } = await client.query<MandatoryQualificationCounts>(
    `SELECT COUNT(jr.id) AS total_mandatory,
                   COUNT(jr.id) FILTER (WHERE current_match.match_type IN ('EXACT', 'SEMANTIC')) AS matched_mandatory,
                    COUNT(jr.id) FILTER (
                      WHERE current_match.match_type = 'NO_MATCH'
                        AND jr.requirement_type IN ('DEGREE', 'CREDENTIAL')
                        AND COALESCE(current_match.qualification_code, '') NOT IN ('MATCH_QUALIFICATION_PREFERRED_CERT_GAP', 'MATCH_QUALIFICATION_DEGREE_GAP')
                    ) AS blocked_mandatory,
                   COUNT(jr.id) FILTER (WHERE current_match.match_type IS DISTINCT FROM 'EXACT' AND current_match.match_type IS DISTINCT FROM 'SEMANTIC' AND current_match.match_type IS DISTINCT FROM 'NO_MATCH') AS unresolved_mandatory
             FROM job_requirements jr
             LEFT JOIN LATERAL (
               SELECT rem.match_type, rem.evidence->>'match_qualification_code' AS qualification_code
               FROM requirement_evidence_matches rem
               WHERE rem.workspace_id = jr.workspace_id
                 AND rem.match_run_id = $3
                 AND rem.requirement_id = jr.id
               ORDER BY rem.created_at DESC, rem.id DESC
               LIMIT 1
             ) current_match ON TRUE
             WHERE jr.workspace_id = $1 AND jr.canonical_job_id = $2
               AND jr.job_version_id = $4 AND jr.requirement_set_id = $5
               AND jr.importance = 'MUST'
               AND jr.requirement_type NOT IN ('OFFICE_DAYS', 'WORK_MODE', 'EMPLOYMENT_TYPE', 'TRAVEL', 'WORK_AUTH', 'ON_CALL', 'SHIFT_WORK')`,
    [args.workspaceId, args.canonicalJobId, args.matchRunId, args.jobVersionId, args.requirementSetId],
  );
  return rows;
}

/** The posting words of a MUST degree the current match found the profile short of, or null. */
export async function loadDegreeGapQuote(
  client: Pick<pg.PoolClient, "query">,
  args: { workspaceId: string; matchRunId: string; requirementSetId: string; jobVersionId: string },
): Promise<string | null> {
  // Same scoping as loadMandatoryQualificationCounts: this workspace, this job version and requirement set, and only the
  // LATEST evidence row of the match run for each requirement.
  const { rows } = await client.query<{ quote: string | null }>(
    `SELECT COALESCE(jr.quote_text, jr.requirement_text) AS quote
       FROM job_requirements jr
       JOIN LATERAL (
         SELECT rem.match_type, rem.evidence->>'match_qualification_code' AS qualification_code
           FROM requirement_evidence_matches rem
          WHERE rem.workspace_id = jr.workspace_id AND rem.match_run_id = $2 AND rem.requirement_id = jr.id
          ORDER BY rem.created_at DESC, rem.id DESC
          LIMIT 1
       ) current_match ON TRUE
      WHERE jr.workspace_id = $1 AND jr.job_version_id = $4 AND jr.requirement_set_id = $3
        AND jr.requirement_type = 'DEGREE' AND jr.importance = 'MUST'
        AND current_match.match_type = 'NO_MATCH'
        AND current_match.qualification_code = 'MATCH_QUALIFICATION_DEGREE_GAP'
      ORDER BY jr.requirement_key ASC LIMIT 1`,
    [args.workspaceId, args.matchRunId, args.requirementSetId, args.jobVersionId],
  );
  return rows[0]?.quote ?? null;
}

export async function runRecommendationDecider(
  clientOrPool?: pg.Pool | pg.PoolClient,
  options?: {
    context?: WorkspaceContext;
    jobVersionIds?: string[];
    canonicalJobIds?: string[];
    limit?: number;
    /**
     * Reassessment of a terminal (HARD_REJECTED / UNMATCHED) job that already carries an outcome: the decision row is
     * stamped only when the recomputed outcome and eligibility equal the stored ones (otherwise nothing is written and
     * the job counts as an outcome conflict), and the job row keeps every recommendation column; only
     * latest_deterministic_decision_id moves to the stamped decision.
     */
    preserveStoredOutcome?: boolean;
  }
): Promise<RecommendationDeciderSummary> {
  const preserveStoredOutcome = options?.preserveStoredOutcome === true;
  let outcomeConflicts = 0;
  const outcomeConflictDetails: OutcomeConflictDetail[] = [];
  console.log("Starting Deterministic Recommendation Decider...");
  const pool = clientOrPool || defaultPool;

  const isPool = (value: pg.Pool | pg.PoolClient): value is pg.Pool =>
    typeof (value as pg.Pool).connect === "function" && !("release" in value);
  const ownsClient = isPool(pool);
  const client = ownsClient ? await pool.connect() : pool;

  try {
    const ctx = options?.context ?? (await resolveWorkspaceContext(client as any));
    const preferenceContext = await resolveWorkspacePreferenceContext(client as pg.PoolClient, ctx, STAGE_PREFERENCE_DOMAINS.decider);
    // The same effective policy as the hard gate (including stage3 on-site
    // exception employers), so gate, decision and readiness share one hash.
    const workabilityPolicyResolution = await resolveEffectiveWorkabilityPolicy(client as any, {
      context: ctx,
      stage3: preferenceContext.stage3 ?? null,
    });
    const snapshot = await resolveWorkspacePolicySnapshot(client as any, { context: ctx });

    const jobVersionIds = options?.jobVersionIds?.filter(Boolean) ?? [];
    const canonicalJobIds = options?.canonicalJobIds?.filter(Boolean) ?? [];
    const limit = Number.isInteger(options?.limit) && Number(options?.limit) > 0
      ? Number(options?.limit)
      : null;
    const jobParams: unknown[] = [ctx.workspaceId];
    const jobVersionFilter = jobVersionIds.length > 0
      ? `AND COALESCE(c.latest_job_version_id, lv.id) = ANY($${jobParams.push(jobVersionIds)}::uuid[])`
      : "";
    const canonicalJobFilter = canonicalJobIds.length > 0
      ? `AND c.id = ANY($${jobParams.push(canonicalJobIds)}::uuid[])`
      : "";
    const limitClause = limit ? `LIMIT $${jobParams.push(limit)}` : "";

    const { rows: jobs } = await client.query<{
      canonical_job_id: string;
      job_version_id: string | null;
      canonical_latest_job_version_id: string | null;
      processing_state: string | null;
      gate_decision: string | null;
      rejection_reason: string | null;
      deterministic_match_score: any;
      deterministic_match_coverage: any;
      workplace_type: string | null;
      employment_type: string | null;
      routing_disposition: string | null;
      profile_match_status: string | null;
      workability_facts: any;
      latest_match_run_id: string | null;
      match_canonical_job_id: string | null;
      match_job_version_id: string | null;
      match_status: string | null;
      match_matched_count: number | null;
      match_requirement_count: number | null;
      match_policy_version: string | null;
      match_profile_version_id: string | null;
      match_requirement_set_id: string | null;
      match_job_content_hash: string | null;
      match_context_fingerprint: string | null;
      active_profile_version_id: string | null;
      active_profile_source_hash: string | null;
      active_profile_experience_by_track: unknown;
      active_requirement_set_id: string | null;
      job_content_hash: string | null;
      source_posting_identity_hash: string | null;
      evidence_revision_hash: string | null;
      source_published_at: Date | string | null;
      source_updated_at: Date | string | null;
      source_expires_at: Date | string | null;
      availability_open_read_at: Date | string | null;
      reposted_at: Date | string | null;
      freshness_basis: string | null;
      availability_status: "OPEN" | "CLOSED" | "UNKNOWN" | null;
      availability_evidence: unknown;
      availability_verified_at: Date | string | null;
      availability_recheck_at: Date | string | null;
      description_quality_status: string | null;
      normalized_source_evidence: unknown;
      latest_observation_raw_payload_hash: string | null;
      match_embedding_space_id: string | null;
      recommendation_eligibility: string | null;
      recommendation_outcome: string | null;
      recommendation_requirement_score: any;
      recommendation_coverage_score: any;
      recommendation_evidence_completeness: any;
      recommendation_score_policy: string | null;
      recommendation_degree_asked_for: string | null;
      recommendation_role_signals: unknown;
      recommendation_evidence_confidence: string | null;
      recommendation_decided_at: Date | null;
      restored_awaiting_rematch: boolean;
      lifted_awaiting_rematch: boolean;
      latest_deterministic_decision_id: string | null;
      company_name: string;
      normalized_title: string;
      description_text: string | null;
      compensation_raw: string | null;
    }>(
      `
      SELECT
        c.id AS canonical_job_id,
        COALESCE(c.latest_job_version_id, lv.id) AS job_version_id,
        c.latest_job_version_id AS canonical_latest_job_version_id,
        COALESCE(c.processing_state, c.processing_status) AS processing_state,
        c.gate_decision,
        c.rejection_reason,
        c.deterministic_match_score,
        c.deterministic_match_coverage,
        c.workplace_type,
        c.employment_type,
        c.routing_disposition,
        c.profile_match_status,
        c.workability_facts,
        c.latest_match_run_id,
        mr.canonical_job_id AS match_canonical_job_id,
        mr.job_version_id AS match_job_version_id,
        mr.status AS match_status,
        mr.matched_count AS match_matched_count,
        mr.requirement_count AS match_requirement_count,
        mr.policy_version AS match_policy_version,
        mr.profile_version_id AS match_profile_version_id,
        mr.requirement_set_id AS match_requirement_set_id,
        mr.job_content_hash AS match_job_content_hash,
        mr.context_fingerprint AS match_context_fingerprint,
        active_profile.id AS active_profile_version_id,
        active_profile.source_hash AS active_profile_source_hash,
        active_profile.experience_by_track AS active_profile_experience_by_track,
        lv.active_requirement_set_id,
        lv.content_hash AS job_content_hash,
        lv.source_posting_identity_hash,
        lv.evidence_revision_hash,
        lv.source_published_at,
        lv.source_updated_at,
        lv.source_expires_at,
        (SELECT MAX(open_read.occurred_at) FROM job_availability_recheck_events open_read
          WHERE open_read.workspace_id = c.workspace_id AND open_read.canonical_job_id = c.id
            AND open_read.job_version_id = lv.id AND open_read.decision = 'MARK_OPEN') AS availability_open_read_at,
        lv.reposted_at,
        lv.freshness_basis,
        lv.availability_status,
        lv.availability_evidence,
        lv.availability_verified_at,
        lv.availability_recheck_at,
        c.description_quality_status,
        mr.embedding_space_id AS match_embedding_space_id,
        c.recommendation_eligibility,
        c.recommendation_outcome,
        c.recommendation_requirement_score,
        c.recommendation_coverage_score,
        c.recommendation_evidence_completeness,
        c.recommendation_score_policy,
        c.recommendation_degree_asked_for,
        c.recommendation_role_signals,
        c.recommendation_evidence_confidence,
        c.recommendation_decided_at,
        ${restoredAwaitingRematchSql("c")} AS restored_awaiting_rematch,
        ${liftedAwaitingRematchSql("c")} AS lifted_awaiting_rematch,
        c.latest_deterministic_decision_id,
        c.company_name,
        c.normalized_title,
        lv.description_text,
        source_observation.compensation_raw,
        source_evidence.normalized_evidence AS normalized_source_evidence,
        source_observation.raw_payload_hash AS latest_observation_raw_payload_hash
      FROM canonical_jobs c
      LEFT JOIN match_runs mr
        ON mr.workspace_id = c.workspace_id
       AND mr.id = c.latest_match_run_id
      LEFT JOIN LATERAL (
        SELECT pv.id, pv.source_hash, pv.experience_by_track
        FROM profile_versions pv
        WHERE pv.workspace_id = c.workspace_id
          AND pv.status = 'ACTIVE'
        ORDER BY pv.created_at DESC
        LIMIT 1
      ) active_profile ON TRUE
      LEFT JOIN LATERAL (
        SELECT id, active_requirement_set_id, content_hash, description_text,
               source_posting_identity_hash, evidence_revision_hash,
               source_published_at, source_updated_at, source_expires_at, reposted_at, freshness_basis,
               availability_status, availability_evidence, availability_verified_at, availability_recheck_at
        FROM job_versions
        WHERE canonical_job_id = c.id
          AND workspace_id = $1
          AND (c.latest_job_version_id IS NULL OR id = c.latest_job_version_id)
        ORDER BY observed_at DESC
        LIMIT 1
      ) lv ON TRUE
      LEFT JOIN LATERAL (
        SELECT observation.compensation_raw,
               observation.raw_payload_hash
        FROM raw_job_observations AS observation
        WHERE observation.workspace_id = c.workspace_id
          AND observation.job_version_id = lv.id
        ORDER BY observation.retrieved_at DESC, observation.id DESC
        LIMIT 1
      ) AS source_observation ON TRUE
      LEFT JOIN LATERAL (
        SELECT evidence_event.normalized_evidence
        FROM (
          SELECT observation.normalized_evidence,
                 observation.retrieved_at AS observed_at,
                 observation.id AS event_id
          FROM raw_job_observations AS observation
          WHERE observation.workspace_id = c.workspace_id
            AND observation.job_version_id = lv.id
            AND observation.normalized_evidence IS NOT NULL
          UNION ALL
          SELECT disposition.normalized_evidence,
                 disposition.fetched_at AS observed_at,
                 disposition.id AS event_id
          FROM source_candidate_dispositions AS disposition
          JOIN raw_job_observations AS observation
            ON observation.workspace_id = disposition.workspace_id
           AND observation.id = disposition.job_observation_id
           AND observation.job_version_id = lv.id
          WHERE disposition.workspace_id = c.workspace_id
            AND disposition.normalized_evidence IS NOT NULL
        ) evidence_event
        ORDER BY evidence_event.observed_at DESC, evidence_event.event_id DESC
        LIMIT 1
      ) AS source_evidence ON TRUE
      WHERE c.workspace_id = $1
        AND c.archived_at IS NULL
        AND COALESCE(c.processing_state, c.processing_status) <> 'MANUALLY_REMOVED'
        AND c.description_quality_status = 'COMPLETE'
        AND ${sourceContentEvidencePredicate("c.workspace_id", "lv.id")}
        ${jobVersionFilter}
        ${canonicalJobFilter}
      ORDER BY c.created_at ASC, c.id ASC
      ${limitClause}
      `,
      jobParams
    );

    let updated = 0;
    let decisionsInserted = 0;
    let errors = 0;

    for (const job of jobs) {
      if (!job.job_version_id) {
        errors += 1;
        console.warn(
          `⚠️ Recommendation decider skipping canonical job ${job.canonical_job_id}: missing job_version_id.`
        );
        continue;
      }
      const sourceEvidence = parseSourceEvidence(job.normalized_source_evidence);
      const compensationResolution = resolveCompensationEvidence(job.compensation_raw, sourceEvidence?.compensation ?? null);
      const compensationInput = compensationResolution.input;
      let fxRateObservationId: string | null = null;
      let fxRateFailure: string | null = null;
      if (
        compensationInput
        && compensationInput.salary_currency
        && compensationInput.salary_currency.toUpperCase() !== "SGD"
        && preferenceContext.stage3?.compensation?.target_salary_basis
        && compensationInput.salary_basis === preferenceContext.stage3.compensation.target_salary_basis
      ) {
        try {
          const fxObservation = await resolveFrankfurterSgdRate(client, compensationInput.salary_currency, {
            maxAgeDays: preferenceContext.stage3.compensation.fx_rate_max_age_days ?? 7,
          });
          compensationInput.currency_to_sgd_rate = fxObservation.rate;
          compensationInput.fx_rate_date = fxObservation.rateDate;
          compensationInput.fx_rate_source = fxObservation.sourceName;
          compensationInput.fx_rate_observation_id = fxObservation.id;
          fxRateObservationId = fxObservation.id;
        } catch (error) {
          fxRateFailure = error instanceof Error ? error.message : String(error);
        }
      }
      const evidenceCategory = sourceEvidence?.opportunity_category.status === "SUPPORTED"
        ? sourceEvidence.opportunity_category.value
        : inferOpportunityCategory(job.company_name, job.normalized_title, "");
      const compensationAssessment = compensationInput && preferenceContext.stage3?.compensation
        ? evaluateCompensationPolicy(compensationInput, evidenceCategory, preferenceContext.stage3.compensation)
        : null;
      await client.query("BEGIN");
      try {
        // Employer-confirmed facts for this exact job version, limited to those the latest gate decision
        // applied (each filled a fact the posting leaves unknown); conflicting confirmations never apply.
        const confirmedFacts = gateAppliedConfirmedFacts(
          await loadCurrentConfirmedJobFacts(client, ctx.workspaceId, job.job_version_id),
          normalizeWorkabilityFacts(job.workability_facts),
        );
        const confirmedFactsHash = confirmedJobFactsHash(confirmedFacts);
        const normalizedGateDecision =
          normalizeGateDecision(job.gate_decision) ??
          inferGateDecisionFromProcessingState(job.processing_state);

        // A restored job gets its old result back, and a job a re-gate lifted out of rejection keeps what it holds: until a
        // match completes after that, it waits for a re-match, even where an earlier match still looks current.
        const holdsResult = job.recommendation_outcome !== null || job.recommendation_eligibility !== null
          || job.recommendation_requirement_score !== null;
        const restoredWaiting = job.restored_awaiting_rematch === true && holdsResult;
        const liftedWaiting = job.lifted_awaiting_rematch === true && holdsResult;
        const heldForRematch = restoredWaiting || liftedWaiting;
        const currentMatch =
          !heldForRematch &&
          job.canonical_latest_job_version_id !== null &&
          job.canonical_latest_job_version_id === job.job_version_id &&
          job.match_status === "COMPLETED" &&
          job.match_canonical_job_id === job.canonical_job_id &&
          job.match_job_version_id === job.job_version_id &&
          job.match_profile_version_id !== null &&
          job.match_profile_version_id === job.active_profile_version_id &&
          job.match_requirement_set_id !== null &&
          job.match_requirement_set_id === job.active_requirement_set_id &&
          job.match_job_content_hash !== null &&
          job.match_job_content_hash === job.job_content_hash &&
          job.match_context_fingerprint !== null;
        const requiresCurrentMatch = normalizedGateDecision === "PASS";
        const matchIsUsable = !requiresCurrentMatch || currentMatch;

        // An old score never makes a new decision: only a current match gives one, whatever the gate says.
        const requirementScorePct = currentMatch ? asNumber(job.deterministic_match_score) : null;
        const coverageScorePct = currentMatch ? asNumber(job.deterministic_match_coverage) : null;

        const rawRequirementScore =
          requirementScorePct == null ? null : Number((requirementScorePct / 100).toFixed(3));
        // Role-shape downranks lower the ranking score by a fixed share, with the posting words as evidence. They
        // never reject: the raw score stays in the trace and the gate and routing are untouched.
        const shape = assessRoleShape({
          title: job.normalized_title,
          description: job.description_text,
          employmentType: job.employment_type,
          degreeGapQuote: currentMatch && job.latest_match_run_id && job.active_requirement_set_id
            ? await loadDegreeGapQuote(client, { workspaceId: ctx.workspaceId, matchRunId: job.latest_match_run_id, requirementSetId: job.active_requirement_set_id, jobVersionId: job.job_version_id })
            : null,
        });
        const requirementScore = applyRoleShapePenalty(rawRequirementScore, shape);
        const coverageScore =
          coverageScorePct == null ? null : Number((coverageScorePct / 100).toFixed(3));
        // A re-run never clears a result: where this recompute has no score or coverage, the stored one is carried
        // forward. A job without a current match also keeps its stored outcome (it waits for a re-match); a current
        // match that compared nothing is a real result, so its outcome is decided normally.
        const storedScore = asNumber(job.recommendation_requirement_score);
        const storedCoverage = asNumber(job.recommendation_coverage_score);
        // The evidence columns follow the SCORE alone: carried with a carried score, fresh with a fresh one, empty without one
        // (a carried coverage does not carry them).
        const scoreCarried = requirementScore === null && storedScore !== null;
        const carriesScore = (requirementScore === null && storedScore !== null)
          || (coverageScore === null && storedCoverage !== null);
        // A restored or lifted job keeps its outcome also when it never had a score (a skipped or ineligible job).
        const keptFrom: KeptResult | null = !currentMatch && (storedScore !== null || storedCoverage !== null || heldForRematch)
          && (job.recommendation_eligibility !== null || heldForRematch) && job.recommendation_outcome !== null
          ? {
              eligibility: (job.recommendation_eligibility
                ?? (job.recommendation_outcome === "SKIP" ? "INELIGIBLE" : "VERIFY")) as KeptResult["eligibility"],
              outcome: job.recommendation_outcome as KeptResult["outcome"],
            }
          : null;
        const resultScore = requirementScore ?? storedScore;
        const resultCoverage = coverageScore ?? storedCoverage;
        const evidenceCompleteness = computeEvidenceCompleteness(
          confirmedWorkplaceType(job.workplace_type, confirmedFacts),
          job.workability_facts
        );

        const evaluation = evaluateDecisionPolicy(snapshot.decisionPolicy.policy, {
          gate_decision: normalizedGateDecision,
          requirement_score: requirementScore,
          coverage_score: coverageScore,
          evidence_completeness: evidenceCompleteness,
        });

        const semanticReady = Boolean(job.match_embedding_space_id);
        const adjustedNotes = [...evaluation.notes];
        if (requiresCurrentMatch && !currentMatch) {
          adjustedNotes.push("current_match_required_but_missing_or_stale");
        }
        const adjustedSemanticReady = matchIsUsable && semanticReady;
        if (job.gate_decision && normalizedGateDecision !== job.gate_decision) {
          adjustedNotes.push(`legacy_gate_decision:${job.gate_decision}->${normalizedGateDecision ?? "null"}`);
        } else if (!job.gate_decision && normalizedGateDecision) {
          adjustedNotes.push(`gate_decision_inferred_from_state:${normalizedGateDecision}`);
        }
        let adjustedOutcome = evaluation.outcome;
        let adjustedEligibility = evaluation.eligibility;
        const noPositiveProfileMatch =
          requiresCurrentMatch &&
          currentMatch &&
          job.profile_match_status === "NO_PROFILE_MATCH" &&
          Number(job.match_matched_count ?? 0) === 0;
        if (noPositiveProfileMatch) {
          adjustedOutcome = "SKIP";
          adjustedNotes.push("no_positive_grounded_profile_match");
        }
        if (job.routing_disposition === "POLICY_NO_MATCH") {
          adjustedOutcome = "SKIP";
          adjustedNotes.push("routing_policy_no_lane_match");
        }
        const exactFullySatisfied =
          job.profile_match_status === "POSITIVE_MATCH" &&
          coverageScore !== null &&
          coverageScore >= 1.0 &&
          rawRequirementScore !== null &&
          // The raw score: a role-shape downrank must not decide whether a job is fully satisfied.
          rawRequirementScore >= 0.9;
        if (
          !exactFullySatisfied &&
          (!adjustedSemanticReady || job.profile_match_status === "UNKNOWN") &&
          adjustedOutcome === "PRIORITY"
        ) {
          adjustedOutcome = "REVIEW";
          adjustedNotes.push("priority_downgraded_semantic_pending");
        }

        // Track-aware seniority: compare the job's level with the candidate's years in the job's
        // career track. It only lowers the outcome and is recorded in the trace.
        const trackExperience = parseTrackExperience(job.active_profile_experience_by_track);
        const { rows: trackRequirementRows } = job.active_requirement_set_id
          ? await client.query<TrackRequirement>(
            `SELECT jr.requirement_type, jr.importance, jr.requirement_text, jr.structured_value
             FROM job_requirements jr
             WHERE jr.workspace_id = $1 AND jr.job_version_id = $2 AND jr.requirement_set_id = $3
             ORDER BY jr.requirement_key ASC`,
            [ctx.workspaceId, job.job_version_id, job.active_requirement_set_id],
          )
          : { rows: [] as TrackRequirement[] };
        const careerTrack = assessCareerTrack({
          title: job.normalized_title,
          requirements: trackRequirementRows,
          experience: trackExperience,
        });
        const trackCappedOutcome = capOutcome(adjustedOutcome, careerTrack.outcome_cap);
        adjustedNotes.push(`career_track:${careerTrack.track}:${careerTrack.level}${careerTrack.fit ? `:${careerTrack.fit}` : ""}`);
        if (trackCappedOutcome !== adjustedOutcome) {
          adjustedNotes.push(`career_track_cap:${adjustedOutcome}->${trackCappedOutcome}`);
          adjustedOutcome = trackCappedOutcome;
        }

        // A thin posting (few extracted requirements) lowers confidence, never the score: the outcome cannot reach
        // PRIORITY on so little evidence, and the trace says why.
        const requirementCount = currentMatch && job.match_requirement_count !== null && job.match_requirement_count !== undefined
          ? Number(job.match_requirement_count)
          : null;
        const confidence = assessEvidenceConfidence(requirementCount);
        const thinCap = applyThinPostingCap(adjustedOutcome, confidence);
        if (confidence.level === "LOW") adjustedNotes.push("thin_posting_low_confidence");
        if (thinCap !== adjustedOutcome) {
          adjustedNotes.push("priority_downgraded_thin_posting");
          adjustedOutcome = thinCap;
        }
        for (const signal of shape.signals) adjustedNotes.push(`role_downrank:${signal.code}`);
        // The visible label for a flagged degree: the posting's own words. Readiness is unchanged by the flag.
        for (const signal of shape.signals) if (signal.code === "DEGREE_GAP_FLAGGED") adjustedNotes.push(`degree_asked_for: ${signal.quote}`);
        if (fxRateFailure) adjustedNotes.push("FX_RATE_RETRIEVAL_INCOMPLETE");
        if (compensationAssessment?.is_hard_reject) {
          adjustedEligibility = "INELIGIBLE";
          adjustedOutcome = "SKIP";
          adjustedNotes.push(compensationAssessment.rejection_code || "COMPENSATION_BELOW_USER_FLOOR");
        } else if (compensationAssessment?.prevents_apply_now) {
          adjustedOutcome = "TRACK";
          adjustedNotes.push(compensationAssessment.rejection_code || "COMPENSATION_REQUIRES_VERIFICATION");
        }

        const readinessAssessedAt = new Date().toISOString();
        const evidenceRevisionHash = typeof job.evidence_revision_hash === "string" && /^[a-f0-9]{64}$/i.test(job.evidence_revision_hash)
          ? job.evidence_revision_hash.toLowerCase()
          : sourceEvidence
            ? buildEvidenceRevisionHash(sourceEvidence)
            : sha256Json({ schema_version: "legacy_evidence_unknown", job_version_id: job.job_version_id, content_hash: job.job_content_hash });
        const availabilityEvidenceHash = availabilityEvidenceHashForJob(sourceEvidence, job.availability_evidence);
        const readinessChecks: MaterialReadinessCheck[] = [];
        const sourceIdentityPresent = Boolean(
          job.source_posting_identity_hash
          || sourceEvidence?.source_identity_hash
          || sourceEvidence?.source_external_id
          || sourceEvidence?.employer_posting_url
        );
        readinessChecks.push(readinessCheck(
          "SOURCE_IDENTITY",
          sourceIdentityPresent ? "MET" : "NEEDS_VERIFICATION",
          sourceIdentityPresent ? "Stable source posting identity is recorded." : "No stable source posting ID or canonical employer posting URL is recorded.",
          readinessAssessedAt,
          { reasonCode: sourceIdentityPresent ? null : "SOURCE_IDENTITY_MISSING", evidenceKeys: sourceEvidence?.source_identity_hash ? [sourceEvidence.source_identity_hash] : [] },
        ));

        const descriptionStatus = sourceEvidence?.description.completeness_status ?? "UNKNOWN";
        readinessChecks.push(readinessCheck(
          "DESCRIPTION_COMPLETENESS",
          descriptionStatus === "COMPLETE" ? "MET" : "NEEDS_VERIFICATION",
          descriptionStatus === "COMPLETE"
            ? "Normalized description has a complete, structured evidence assessment."
            : "Description completeness is not established; enrich the employer source before application readiness.",
          readinessAssessedAt,
          { reasonCode: descriptionStatus === "COMPLETE" ? null : "DESCRIPTION_EVIDENCE_INCOMPLETE", evidenceKeys: sourceEvidence?.description.completeness_reasons ?? [] },
        ));

        const now = new Date();
        const availabilityStatus = sourceEvidence
          ? sourceEvidence.availability.status
          : job.availability_status;
        const availabilityVerifiedAt = sourceEvidence
          ? sourceEvidence.availability.verified_at
          : asIso(job.availability_verified_at);
        const availabilityExpiresAt = sourceEvidence
          ? sourceEvidence.availability.expires_at
          : asIso(job.availability_recheck_at);
        const closingDate = asIso(job.source_expires_at);
        const { current: availabilityCurrent, closingDatePassed } = assessAvailability({
          status: availabilityStatus,
          verifiedAt: availabilityVerifiedAt,
          expiresAt: availabilityExpiresAt,
          sourceExpiresAt: closingDate,
          openReadAt: asIso(job.availability_open_read_at),
        }, now);
        const closingDateIsPast = closingDate !== null && new Date(closingDate).getTime() <= now.getTime();
        // A readiness result must not outlive a closing date that is still ahead.
        const availabilityCheckExpiresAt = closingDate !== null && !closingDateIsPast
          && (availabilityExpiresAt === null || new Date(closingDate).getTime() < new Date(availabilityExpiresAt).getTime())
          ? closingDate
          : availabilityExpiresAt;
        const availabilityVerificationRevision = availabilityVerifiedAt
          ? sha256Json({
              status: availabilityStatus,
              verified_at: availabilityVerifiedAt,
              expires_at: availabilityExpiresAt,
              verification_method: sourceEvidence?.availability.verification_method ?? null,
              // Added only once the date is past, so a date passing (or being superseded) is a new decision context.
              ...(closingDateIsPast ? { closing_date_passed: closingDatePassed } : {}),
            })
          : null;
        readinessChecks.push(readinessCheck(
          "AVAILABILITY",
          availabilityStatus === "CLOSED" ? "BLOCKED" : availabilityCurrent ? "MET" : "NEEDS_VERIFICATION",
          availabilityStatus === "CLOSED"
            ? "The source currently marks this posting closed."
            : closingDatePassed
              ? "The source closing date has passed; the posting has not been re-checked since."
              : availabilityCurrent
                ? "Employer/source availability evidence is current."
                : "Open status is missing or its verification TTL has expired.",
          readinessAssessedAt,
          {
            reasonCode: availabilityStatus === "CLOSED" ? "JOB_NOT_OPEN"
              : closingDatePassed ? "CLOSING_DATE_PASSED"
                : availabilityCurrent ? null : "AVAILABILITY_NOT_VERIFIED",
            evidenceKeys: [
              ...(sourceEvidence?.availability.evidence.map((item) => item.evidence_key) ?? []),
              ...(availabilityVerificationRevision ? [`availability_verification_revision:${availabilityVerificationRevision}`] : []),
            ],
            policyReference: `availability_verification_v1:${availabilityVerifiedAt ?? "unknown"}:${availabilityExpiresAt ?? "unknown"}`,
            expiresAt: availabilityCheckExpiresAt,
          },
        ));

        const freshnessPolicy = preferenceContext.stage3?.freshness;
        // The latest source evidence says whether the stored date is an estimate; that
        // applies whatever identity basis the version carries.
        const usesRepost = isRepostFreshnessBasis(job.freshness_basis) && job.reposted_at !== null;
        const evidenceDate = usesRepost ? sourceEvidence?.dates.reposted_at : sourceEvidence?.dates.published_at;
        const columnDate = asIso(usesRepost ? job.reposted_at : job.source_published_at);
        const evidenceApproximateUnit = evidenceDate?.approximation && columnDate !== null
          && evidenceDate.value !== null && new Date(evidenceDate.value).getTime() === new Date(columnDate).getTime()
          ? evidenceDate.approximation.precision
          : null;
        const freshness = evaluateJobFreshness({
          posted_at: job.source_published_at,
          reposted_at: job.reposted_at,
          source_updated_at: job.source_updated_at,
          freshness_basis: job.freshness_basis,
          is_repost: isRepostFreshnessBasis(job.freshness_basis),
          approximate_unit: evidenceApproximateUnit,
        }, freshnessPolicy);
        // Posting age is information (owner decision 2026-11-27): this check never blocks, holds or expires
        // readiness. Whether the job is still open is the AVAILABILITY check above and the lifecycle rules.
        const withinAgePreference = Boolean(freshnessPolicy?.max_posting_age_days)
          && (freshness.status === "FRESH" || freshness.status === "AGING");
        readinessChecks.push(readinessCheck(
          "FRESHNESS",
          withinAgePreference ? "MET" : "NOT_APPLICABLE",
          withinAgePreference || freshnessPolicy?.max_posting_age_days
            ? freshness.evidence : "No active, versioned maximum-posting-age policy is available.",
          readinessAssessedAt,
          {
            importance: "PREFERRED",
            policyReference: "posting_age_information_v1",
            evidenceKeys: freshnessPolicy?.max_posting_age_days ? [`posting_age_days:${freshness.job_age_days ?? "unknown"}`] : [],
          },
        ));

        const workabilityEvidence = sourceEvidence?.workability;
        const territoryEvidence = workabilityEvidence?.hiring_territories ?? null;
        const workAuthorization = withConfirmedTerritory(
          assessHiringTerritoryReadiness(
            sourceEvidence?.description.normalized_text ?? job.description_text ?? "",
            territoryEvidence,
            workabilityEvidence?.work_mode.value ?? null,
            workabilityPolicyResolution.policy,
          ),
          confirmedFacts,
          workabilityPolicyResolution.policy.authorizedRegions,
        );
        readinessChecks.push(readinessCheck(
          "WORK_AUTHORIZATION",
          workAuthorization.status,
          workAuthorization.rationale,
          readinessAssessedAt,
          {
            reasonCode: workAuthorization.reasonCode,
            evidenceKeys: [...workAuthorization.evidenceKeys],
            policyReference: workAuthorization.policyReferenceRequired
              ? `workability_policy:${workabilityPolicyResolution.policyHash}`
              : null,
          },
        ));

        const workabilityFacts = normalizeWorkabilityFacts(job.workability_facts);
        const modeEvidence = confirmedWorkModeEvidence(workabilityEvidence?.work_mode ?? null, confirmedFacts);
        // The same on-site exception evaluation the hard gate used.
        const onsiteException = findOnsiteException(
          { title: job.normalized_title, company_name: job.company_name, description: job.description_text },
          workabilityPolicyResolution.policy,
        );
        const workModeAssessment = assessWorkModeReadiness(
          modeEvidence,
          job.workplace_type,
          workabilityFacts["office_days_max"],
          workabilityFacts["attendance_basis"],
          normalizedGateDecision,
          workabilityPolicyResolution.policy,
          onsiteException,
        );
        readinessChecks.push(readinessCheck(
          "WORK_MODE",
          workModeAssessment.status,
          workModeAssessment.rationale,
          readinessAssessedAt,
          {
            reasonCode: workModeAssessment.reasonCode,
            evidenceKeys: [...workModeAssessment.evidenceKeys],
            policyReference: workModeAssessment.policyReferenceRequired
              ? `workability_policy:${workabilityPolicyResolution.policyHash}`
              : null,
          },
        ));

        const travelAssessment = assessTravelReadiness(
          job.description_text ?? "",
          confirmedTravelEvidence(workabilityEvidence?.travel_pct ?? null, confirmedFacts),
          workabilityPolicyResolution.policy,
        );
        readinessChecks.push(readinessCheck(
          "TRAVEL",
          travelAssessment.status,
          travelAssessment.rationale,
          readinessAssessedAt,
          {
            reasonCode: travelAssessment.reasonCode,
            evidenceKeys: [...travelAssessment.evidenceKeys],
            policyReference: travelAssessment.policyReferenceRequired
              ? `workability_policy:${workabilityPolicyResolution.policyHash}`
              : null,
          },
        ));

        // The gate's normalized fact wins; when it is UNKNOWN (e.g. gated before a re-export added
        // the posting's own label), the job's employment type is read the same way the gate does.
        const gateEmploymentType = String(workabilityFacts["employment_type"] ?? "UNKNOWN").toUpperCase();
        const employment = confirmedEmploymentType(
          gateEmploymentType !== "" && gateEmploymentType !== "UNKNOWN"
            ? gateEmploymentType
            : employmentRouteFromJob(job.employment_type),
          confirmedFacts,
        );
        const employmentType = employment.employmentType;
        const employmentStatus = employmentType === "PERMANENT" || employmentType === "CONTRACT"
          ? "MET"
          : "NEEDS_VERIFICATION";
        readinessChecks.push(readinessCheck(
          "EMPLOYMENT_ROUTE",
          employmentStatus,
          employmentStatus === "MET"
            ? `${employment.fact ? `${confirmedFactEvidenceQuote(employment.fact)}. ` : ""}Employment type ${employmentType} is permitted under the direct-employer fixed-term policy.`
            : "Employment type or hiring route is unknown.",
          readinessAssessedAt,
          {
            reasonCode: employmentStatus === "NEEDS_VERIFICATION" ? "EMPLOYMENT_ROUTE_UNKNOWN" : null,
            evidenceKeys: employment.fact ? [confirmedFactEvidenceKey(employment.fact)] : [],
          },
        ));

        let mandatoryQualificationCheck: MaterialReadinessCheck;
        if (!currentMatch || !job.active_requirement_set_id || !job.latest_match_run_id) {
          mandatoryQualificationCheck = readinessCheck(
            "MANDATORY_QUALIFICATIONS", "PROCESSING", "Current requirement matching has not completed against the active profile and requirement set.", readinessAssessedAt,
            { reasonCode: "CURRENT_MATCH_PENDING" },
          );
        } else {
          const qualificationRows = await loadMandatoryQualificationCounts(client, {
            workspaceId: ctx.workspaceId,
            canonicalJobId: job.canonical_job_id,
            matchRunId: job.latest_match_run_id,
            jobVersionId: job.job_version_id,
            requirementSetId: job.active_requirement_set_id,
          });
          const qualificationSummary = qualificationRows[0];
          const totalMandatory = asNumber(qualificationSummary?.total_mandatory) ?? 0;
          const blockedMandatory = asNumber(qualificationSummary?.blocked_mandatory) ?? 0;
          const unresolvedMandatory = asNumber(qualificationSummary?.unresolved_mandatory) ?? 0;
          mandatoryQualificationCheck = totalMandatory === 0
            ? readinessCheck("MANDATORY_QUALIFICATIONS", "NOT_APPLICABLE", "The current requirement set contains no MUST qualifications.", readinessAssessedAt, { policyReference: `requirement_set:${job.active_requirement_set_id}` })
            : blockedMandatory > 0
              ? readinessCheck("MANDATORY_QUALIFICATIONS", "BLOCKED", `${blockedMandatory} mandatory degree or credential requirement(s) are not met by the profile evidence.`, readinessAssessedAt, { reasonCode: "MANDATORY_QUALIFICATION_MISMATCH" })
              : unresolvedMandatory > 0
                ? readinessCheck("MANDATORY_QUALIFICATIONS", "NEEDS_VERIFICATION", `${unresolvedMandatory} mandatory qualification(s) remain unknown or unresolved.`, readinessAssessedAt, { reasonCode: "MANDATORY_QUALIFICATION_UNKNOWN" })
                : readinessCheck("MANDATORY_QUALIFICATIONS", "MET", `No mandatory degree or credential is unmet; ${asNumber(qualificationSummary?.matched_mandatory) ?? 0} of ${totalMandatory} mandatory requirement(s) have matching evidence.`, readinessAssessedAt);
        }
        readinessChecks.push(mandatoryQualificationCheck);

        const compensationPolicy = preferenceContext.stage3?.compensation;
        const hasCompensationFloor = Boolean(compensationPolicy && [
          compensationPolicy.commercial_min_annual_sgd,
          compensationPolicy.university_research_min_annual_sgd,
          compensationPolicy.mission_multilateral_min_annual_sgd,
          compensationPolicy.startup_min_cash_salary_monthly_sgd,
        ].some((value) => typeof value === "number" && value > 0));
        readinessChecks.push(buildCompensationReadinessCheck({
          floorConfigured: hasCompensationFloor,
          resolutionKind: compensationResolution.kind,
          assessment: compensationAssessment,
          resolutionReason: compensationResolution.reason,
          basisConfigured: Boolean(compensationPolicy?.target_salary_basis),
          fxRateFailure,
          fxRateObservationId,
          preferenceRevisionId: preferenceContext.revisionsByDomain.stage3 ?? null,
          assessedAt: readinessAssessedAt,
        }));

        const employerPolicyStatus = normalizedGateDecision === "HARD_REJECT"
          ? "BLOCKED"
          : normalizedGateDecision === "PASS" ? "MET" : normalizedGateDecision === "NEEDS_VERIFICATION" ? "NEEDS_VERIFICATION" : "PROCESSING";
        readinessChecks.push(readinessCheck(
          "EMPLOYER_POLICY",
          employerPolicyStatus,
          employerPolicyStatus === "MET" ? "Current deterministic employer exclusion and operating-model checks passed." : employerPolicyStatus === "BLOCKED" ? "A deterministic active employer or workability policy blocked this job." : employerPolicyStatus === "NEEDS_VERIFICATION" ? "An employer/workability policy fact remains unresolved." : "Current deterministic gate decision is not available.",
          readinessAssessedAt,
          { reasonCode: employerPolicyStatus === "BLOCKED" ? "DETERMINISTIC_POLICY_BLOCK" : employerPolicyStatus === "NEEDS_VERIFICATION" ? "POLICY_FACT_UNRESOLVED" : employerPolicyStatus === "PROCESSING" ? "GATE_DECISION_PENDING" : null },
        ));

        const roleShape = sourceEvidence?.role_shape;
        const roleShapeStatus = roleShape?.status === "SUPPORTED" && roleShape.role_families.length > 0
          ? "MET"
          : normalizedGateDecision === "HARD_REJECT" ? "BLOCKED" : "NEEDS_VERIFICATION";
        readinessChecks.push(readinessCheck(
          "ROLE_SHAPE",
          roleShapeStatus,
          roleShapeStatus === "MET" ? "Source evidence identifies a target technical or technical-delivery role shape." : roleShapeStatus === "BLOCKED" ? "Deterministic function gates rejected the role shape." : "Role-function and technical-ownership evidence is incomplete.",
          readinessAssessedAt,
          { reasonCode: roleShapeStatus === "BLOCKED" ? "ROLE_SHAPE_OUT_OF_SCOPE" : roleShapeStatus === "NEEDS_VERIFICATION" ? "ROLE_SHAPE_UNVERIFIED" : null, evidenceKeys: roleShape?.evidence.map((item) => item.evidence_key) ?? [] },
        ));

        const evidenceContextStatus = currentMatch && job.active_profile_version_id && job.active_requirement_set_id
          ? "MET" : "PROCESSING";
        readinessChecks.push(readinessCheck(
          "EVIDENCE_CONTEXT",
          evidenceContextStatus,
          evidenceContextStatus === "MET" ? "Current job, profile, requirement set, and match context are lineage-pinned." : "Current profile/match/requirement artifacts are pending or stale.",
          readinessAssessedAt,
          { reasonCode: evidenceContextStatus === "PROCESSING" ? "DECISION_CONTEXT_PENDING" : null },
        ));

        const readinessFingerprint = buildApplicationReadinessFingerprint({
          workspace_id: ctx.workspaceId,
          canonical_job_id: job.canonical_job_id,
          job_version_id: job.job_version_id,
          job_content_hash: job.job_content_hash ?? "legacy-content-unknown",
          evidence_revision_hash: evidenceRevisionHash,
          profile_version_id: job.active_profile_version_id,
          profile_evidence_hash: job.active_profile_source_hash ?? null,
          requirement_set_id: job.active_requirement_set_id,
          requirements_hash: job.match_context_fingerprint,
          match_run_id: job.latest_match_run_id,
          match_context_fingerprint: job.match_context_fingerprint,
          embedding_space_id: job.match_embedding_space_id,
          preference_context_id: preferenceContext.contextId,
          workability_policy_hash: workabilityPolicyResolution.policyHash,
          decision_policy_hash: snapshot.snapshotHash,
          fx_rate_observation_ids: fxRateObservationId ? [fxRateObservationId] : [],
          comparator_version: QUALIFICATION_COMPARATOR_VERSION,
          evidence_schema_version: sourceEvidence?.schema_version ?? "legacy_unknown",
          availability_evidence_hash: availabilityEvidenceHash,
          availability_verification_revision: availabilityVerificationRevision,
          confirmed_job_facts_hash: confirmedFactsHash,
        });
        const readiness = assessApplicationReadiness({
          canonicalJobId: job.canonical_job_id,
          jobVersionId: job.job_version_id,
          profileVersionId: job.active_profile_version_id,
          requirementSetId: job.active_requirement_set_id,
          matchRunId: job.latest_match_run_id,
          preferenceContextId: preferenceContext.contextId,
          policySnapshotId: snapshot.snapshotId,
          policyVersion: snapshot.decisionPolicy.policy.policy_version,
          evidenceRevisionHash,
          readinessFingerprint,
          checks: readinessChecks,
          evaluatedAt: readinessAssessedAt,
          artifactsCurrent: currentMatch,
        });
        if (readiness.status === "BLOCKED") {
          adjustedEligibility = "INELIGIBLE";
          adjustedOutcome = "SKIP";
          adjustedNotes.push("application_readiness_blocked");
        }

        let decisionNotes = adjustedNotes;
        if (keptFrom) {
          // The policy result above rests on a missing score, so it is dropped: the stored result stands, lowered only
          // by facts that do not depend on the score.
          const kept = keepStoredOutcome(keptFrom, {
            gateDecision: normalizedGateDecision,
            noMatchingLane: job.routing_disposition === "POLICY_NO_MATCH",
            careerTrackCap: careerTrack.outcome_cap,
            pay: compensationAssessment?.status === "BELOW_FLOOR"
              ? compensationAssessment.is_hard_reject ? "BELOW_FLOOR_REJECT"
                : compensationAssessment.prevents_apply_now ? "BELOW_FLOOR_HOLD" : null
              : compensationAssessment?.prevents_apply_now ? "UNVERIFIED" : null,
            readinessBlocked: readiness.status === "BLOCKED",
          });
          adjustedEligibility = kept.eligibility;
          adjustedOutcome = kept.outcome;
          decisionNotes = [
            AWAITING_REMATCH_NOTE,
            "current_match_required_but_missing_or_stale",
            `kept_outcome:${keptFrom.outcome}`,
            ...(restoredWaiting ? ["restored_from_archive"] : []),
            ...(liftedWaiting ? ["lifted_from_rejection"] : []),
            `career_track:${careerTrack.track}:${careerTrack.level}${careerTrack.fit ? `:${careerTrack.fit}` : ""}`,
            ...kept.overrides.map((override) => `kept_outcome_override:${override}`),
          ];
        }
        if (carriesScore) decisionNotes.push(STORED_SCORE_CARRIED_NOTE);

        // An earlier decider blocked a passed date: a terminal job may still hold that INELIGIBLE Skip. A date never
        // changes a stored outcome in either direction here, so its eligibility is kept instead of reported as a conflict.
        if (preserveStoredOutcome && closingDateIsPast && adjustedOutcome === "SKIP" && job.recommendation_outcome === "SKIP"
          && job.recommendation_eligibility === "INELIGIBLE" && adjustedEligibility !== "INELIGIBLE") {
          adjustedEligibility = "INELIGIBLE";
          decisionNotes.push("kept_stored_eligibility:closing_date_passed");
        }

        if (preserveStoredOutcome
          && (job.recommendation_outcome !== adjustedOutcome || job.recommendation_eligibility !== adjustedEligibility)) {
          outcomeConflicts += 1;
          outcomeConflictDetails.push({
            canonical_job_id: job.canonical_job_id,
            job_version_id: job.job_version_id,
            stored_outcome: job.recommendation_outcome,
            recomputed_outcome: adjustedOutcome,
            stored_eligibility: job.recommendation_eligibility,
            recomputed_eligibility: adjustedEligibility,
            eligibility_rule_id: evaluation.eligibilityRuleId ?? null,
            outcome_rule_id: evaluation.outcomeRuleId ?? null,
            recomputed_notes: decisionNotes.filter((note) => !note.startsWith("degree_asked_for")),
          });
          throw new Error("OUTCOME_CONFLICT_ON_TERMINAL_JOB: the recomputed outcome differs from the stored one; nothing was written.");
        }
        const decisionJson = RecommendationDecisionSchema.parse({
          canonical_job_id: job.canonical_job_id,
          job_version_id: job.job_version_id,
          match_run_id: job.latest_match_run_id,
          inputs: {
            gate_decision: normalizedGateDecision,
            requirement_score: requirementScore,
            coverage_score: coverageScore,
            evidence_completeness: evidenceCompleteness,
          },
          outputs: {
            eligibility: adjustedEligibility,
            outcome: adjustedOutcome,
            recommendation_requirement_score: resultScore,
            recommendation_coverage_score: resultCoverage,
            recommendation_evidence_completeness: evidenceCompleteness,
          },
          trace: {
            policy_version: snapshot.decisionPolicy.policy.policy_version,
            policy_hash: snapshot.decisionPolicy.policyHash,
            policy_snapshot_id: snapshot.snapshotId,
            eligibility_rule_id: keptFrom ? null : evaluation.eligibilityRuleId,
            outcome_rule_id: keptFrom ? null : evaluation.outcomeRuleId,
            evidence_revision_hash: evidenceRevisionHash,
            readiness_fingerprint: readiness.readiness_fingerprint,
            availability_evidence_hash: availabilityEvidenceHash,
            fx_rate_observation_id: fxRateObservationId,
            qualification_comparator_version: QUALIFICATION_COMPARATOR_VERSION,
            career_track: careerTrack,
            evidence_confidence: confidence,
            role_downrank: {
              policy_version: shape.policy_version,
              raw_requirement_score: rawRequirementScore,
              total_penalty: shape.total_penalty,
              signals: shape.signals,
            },
            notes: decisionNotes,
          },
        });

        const decisionHash = sha256Hex(stableStringify({
          decision: decisionJson,
          application_readiness: readiness,
          evidence_revision_hash: evidenceRevisionHash,
          preference_context_id: preferenceContext.contextId,
        }));
        const decisionContextFingerprint = buildPipelineTaskContextFingerprint({
          workspaceId: ctx.workspaceId,
          taskType: "DECIDE_RECOMMENDATION",
          taskVersion: DECIDER_VERSION,
          payload: {
            canonical_job_id: job.canonical_job_id,
            job_version_id: job.job_version_id,
            content_hash: job.job_content_hash,
            active_requirement_set_id: job.active_requirement_set_id,
            profile_version_id: job.active_profile_version_id,
            match_run_id: job.latest_match_run_id,
            policy_snapshot_id: snapshot.snapshotId,
            policy_hash: snapshot.snapshotHash,
            preference_context_id: preferenceContext.contextId,
            evidence_revision_hash: evidenceRevisionHash,
            readiness_fingerprint: readiness.readiness_fingerprint,
            availability_evidence_hash: availabilityEvidenceHash,
            fx_rate_observation_id: fxRateObservationId,
            qualification_comparator_version: QUALIFICATION_COMPARATOR_VERSION,
            workability_policy_hash: workabilityPolicyResolution.policyHash,
            career_track_policy_version: CAREER_TRACK_POLICY_VERSION,
            career_track_assessment_hash: sha256Json(careerTrack),
            // A carried result is part of the context: the same inputs with another stored result are another decision.
            ...(carriesScore || keptFrom
              ? { carried_result_hash: sha256Json({ eligibility: adjustedEligibility, outcome: adjustedOutcome, score: resultScore, coverage: resultCoverage }) }
              : {}),
            // decider_version in the context separates a decision made after migration 121 from an unstamped row with
            // the same inputs (decisions are immutable, so an old row cannot be stamped in place).
            decider_version: DECIDER_VERSION,
            role_downrank_policy_version: ROLE_SHAPE_POLICY_VERSION,
            evidence_confidence_policy_version: EVIDENCE_CONFIDENCE_POLICY_VERSION,
            evidence_confidence_min_requirements: MIN_CONFIRMED_REQUIREMENTS,
            role_downrank_assessment_hash: roleShapeFingerprint(shape),
            ...(confirmedFactsHash ? { confirmed_job_facts_hash: confirmedFactsHash } : {}),
            // A gate outcome other than a plain PASS is part of the decision context: a re-gate that flips PASS and NEEDS_VERIFICATION
            // (or changes the codes) on an identical match run must write a new decision row and a new DECIDE task key, or the old
            // decision would be returned by the conflict clause. PASS adds nothing, so existing fingerprints do not move.
            ...(normalizedGateDecision && normalizedGateDecision !== "PASS"
              ? { gate_outcome_hash: sha256Json({ decision: normalizedGateDecision, reason: job.rejection_reason ?? null }) }
              : {}),
          },
        });

        const decisionRow = await client.query<{ id: string; inserted: boolean }>(
          `
          WITH inserted AS (
            INSERT INTO deterministic_decisions (
              workspace_id,
              canonical_job_id,
              job_version_id,
              match_run_id,
              policy_snapshot_id,
              context_fingerprint,
              decision_hash,
              decision_json,
              recommendation_eligibility,
              recommendation_outcome,
              created_by_user_id,
              preference_user_id,
              preference_context_id,
              readiness_json,
              evidence_revision_hash,
              readiness_fingerprint,
              decider_version
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
            ON CONFLICT (
              workspace_id,
              canonical_job_id,
              job_version_id,
              policy_snapshot_id,
              context_fingerprint
            ) DO NOTHING
            RETURNING id, TRUE AS inserted
          )
          SELECT id, inserted FROM inserted
          UNION ALL
          SELECT id, FALSE AS inserted
          FROM deterministic_decisions
          WHERE workspace_id = $1
            AND canonical_job_id = $2
            AND job_version_id = $3
            AND policy_snapshot_id = $5
            AND context_fingerprint = $6
          ORDER BY inserted DESC
          LIMIT 1
          `,
          [
            ctx.workspaceId,
            job.canonical_job_id,
            job.job_version_id,
            job.latest_match_run_id,
            snapshot.snapshotId,
            decisionContextFingerprint,
            decisionHash,
            JSON.stringify(decisionJson),
            adjustedEligibility,
            adjustedOutcome,
            ctx.userId,
            preferenceContext.contextId ? ctx.userId : null,
            preferenceContext.contextId,
            JSON.stringify(readiness),
            evidenceRevisionHash,
            readiness.readiness_fingerprint,
            DECIDER_VERSION,
          ]
        );

        const decisionId = decisionRow.rows[0]?.id;
        const inserted = Boolean(decisionRow.rows[0]?.inserted);
        if (!decisionId) {
          throw new Error("Failed to resolve deterministic_decisions id.");
        }
        if (inserted) {
          decisionsInserted += 1;
        }

        // The score policy, degree label, role signals and confidence describe the stored score and exist only alongside it
        // (the ranking-integrity check `evidenceWithoutScore`). Without a score they are NULL / []; the decision trace
        // still carries the evidence confidence and the role signals.
        const updateRes = preserveStoredOutcome
          ? await client.query<{ id: string }>(
            // Outcome, eligibility and score stay as stored. Evidence columns without a stored score are not a stored result
            // (check evidenceWithoutScore): they are cleared here, so a reassessment repairs rows an older decider left behind.
            `UPDATE canonical_jobs c
                SET latest_deterministic_decision_id = $3,
                    recommendation_score_policy = CASE WHEN c.recommendation_requirement_score IS NULL THEN NULL ELSE c.recommendation_score_policy END,
                    recommendation_degree_asked_for = CASE WHEN c.recommendation_requirement_score IS NULL THEN NULL ELSE c.recommendation_degree_asked_for END,
                    recommendation_role_signals = CASE WHEN c.recommendation_requirement_score IS NULL THEN '[]'::jsonb ELSE c.recommendation_role_signals END,
                    recommendation_evidence_confidence = CASE WHEN c.recommendation_requirement_score IS NULL THEN NULL ELSE c.recommendation_evidence_confidence END
              WHERE c.workspace_id = $1 AND c.id = $2 AND c.archived_at IS NULL
                AND (
                  c.latest_deterministic_decision_id IS DISTINCT FROM $3
                  OR (c.recommendation_requirement_score IS NULL
                      AND (c.recommendation_score_policy IS NOT NULL
                           OR c.recommendation_degree_asked_for IS NOT NULL
                           OR c.recommendation_evidence_confidence IS NOT NULL
                           OR c.recommendation_role_signals <> '[]'::jsonb))
                )
              RETURNING c.id`,
            [ctx.workspaceId, job.canonical_job_id, decisionId],
          )
          : await client.query<{ id: string }>(
          `
          UPDATE canonical_jobs c
          SET recommendation_eligibility = $2,
              recommendation_outcome = $3,
              recommendation_requirement_score = $4,
              recommendation_coverage_score = $5,
              recommendation_evidence_completeness = $6,
              recommendation_score_policy = $10,
              recommendation_degree_asked_for = $11,
              recommendation_role_signals = $12::jsonb,
              recommendation_evidence_confidence = $13,
              recommendation_decided_at = NOW(),
              latest_deterministic_decision_id = $7,
              updated_at = NOW()
          WHERE c.workspace_id = $1
            AND c.id = $8
            AND c.archived_at IS NULL
            AND c.latest_job_version_id = $9
            AND (
              c.recommendation_eligibility IS DISTINCT FROM $2
              OR c.recommendation_outcome IS DISTINCT FROM $3
              OR c.recommendation_requirement_score IS DISTINCT FROM $4
              OR c.recommendation_coverage_score IS DISTINCT FROM $5
              OR c.recommendation_evidence_completeness IS DISTINCT FROM $6
              OR c.recommendation_score_policy IS DISTINCT FROM $10
              OR c.recommendation_degree_asked_for IS DISTINCT FROM $11
              OR c.recommendation_role_signals IS DISTINCT FROM $12::jsonb
              OR c.recommendation_evidence_confidence IS DISTINCT FROM $13
              OR c.latest_deterministic_decision_id IS DISTINCT FROM $7
              OR c.recommendation_decided_at IS NULL
            )
          RETURNING c.id
          `,
          [
            ctx.workspaceId,
            adjustedEligibility,
            adjustedOutcome,
            resultScore,
            resultCoverage,
            evidenceCompleteness,
            decisionId,
            job.canonical_job_id,
            job.job_version_id,
            scoreCarried ? job.recommendation_score_policy
              : requirementScore === null ? null : `${job.match_policy_version ?? "unknown_match_policy"}|${shape.policy_version}`,
            scoreCarried ? job.recommendation_degree_asked_for
              : requirementScore === null ? null
              : shape.signals.find((signal) => signal.code === "DEGREE_GAP_FLAGGED")?.quote ?? null,
            JSON.stringify(scoreCarried ? job.recommendation_role_signals ?? [] : requirementScore === null ? [] : shape.signals),
            scoreCarried ? job.recommendation_evidence_confidence : requirementScore === null ? null : confidence.level,
          ]
        );

        updated += updateRes.rowCount ?? 0;

        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        errors += 1;
        console.error(
          `❌ Recommendation decider failed for canonical job ${job.canonical_job_id}: ${publicErrorSummary(error, "pipeline")}`
        );
      }
    }

    // A job this run found waiting starts its clock now; one that no longer waits loses it.
    await syncRematchWaits(client, ctx.workspaceId, jobs.map((job) => job.canonical_job_id));

    console.log(`Recommendation Decider complete. Updated: ${updated}`);
    return {
      updated,
      decisionsInserted,
      errors,
      outcomeConflicts,
      outcomeConflictDetails,
      policySnapshotId: snapshot.snapshotId,
      policySnapshotHash: snapshot.snapshotHash,
    };
  } finally {
    if (ownsClient && typeof (client as any).release === "function") {
      (client as pg.PoolClient).release();
    }
  }
}

export const runDeterministicDecisions = runRecommendationDecider;
