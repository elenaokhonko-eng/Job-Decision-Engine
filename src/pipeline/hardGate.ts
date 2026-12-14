import { isRoutableWorkabilityVerification, STATES_PAST_GATE } from "./verificationRouting.js";
import crypto from "crypto";
import pg from "pg";
import dotenv from "dotenv";
import {
  applyGlobalGates,
  extractHybridAttendance,
  extractTravelRequirement,
  GLOBAL_TITLE_EXCLUSIONS,
  nonTechnicalFunctionTitle,
  presalesTitle,
  forwardDeployedTitle,
  type GateResult,
} from "../services/criteria.js";
import { findOnsiteException } from "./onsiteExceptions.js";
import { enforcePostingQuote } from "./postingQuoteRule.js";
import { compensationEvidence, employerNameEvidence, narrowRejectEvidence, NON_POSTING_BASIS_PREFIX, type EvidenceReplacements } from "./gateEvidenceQuote.js";
import {
  GATE_ON_CALL_REQUIRED,
  GATE_SHIFT_WORK_REQUIRED,
  GATE_TRAVEL_ABOVE_LIMIT,
  travelAboveLimitEvidence,
} from "./gateReasonCodes.js";
import { normalizeWorkMode } from "./workModeNormalizer.js";
import { enrichWorkModeIfNeeded } from "../services/workModeEnrichment.js";
import { PersistedGateDecisionSchema } from "../contracts/index.js";
import { GATE_VERSION, SCHEMA_VERSION } from "../contracts/version.js";
import { pgPoolConfig } from "../db/pgSsl.js";
import { resolveWorkspaceContext, type WorkspaceContext } from "../workspace/context.js";
import { calculateProfessionalExperienceYears, compareStructuredRequirement, type ComparableFact } from "./requirementComparators.js";
import {
  applyVerificationAnswerOverrides,
  evaluateWorkerTerritoryRequirements,
  extractExplicitWorkerTerritoryRequirements,
  isVerificationAnswerContextApplicable,
  isVerificationAnswerProvided,
  loadVerificationAnswerContext,
  loadWorkabilityPolicy,
  normalizeVerificationDegreeSubjects,
  VERIFICATION_ANSWER_KEYS,
  normalizeVerificationExperienceDomains,
  type VerificationAnswerContext,
  type WorkabilityPolicy,
} from "./workabilityPolicy.js";
import { resolveEffectiveWorkabilityPolicy, resolveOnsiteExceptionPolicy } from "./effectiveWorkabilityPolicy.js";

import {
  evaluateJobFreshness,
  evaluateMobilityMatch,
  evaluateEmployerExclusions,
  evaluateCompensationPolicy,
  inferOpportunityCategory,
  parseCompensationEvidence,
} from "../policy/stage3PolicyEngine.js";
import type { Stage3PolicyPreferences } from "../policy/stage3Contracts.js";
import { resolveWorkspacePreferenceContext, STAGE_PREFERENCE_DOMAINS } from "../modules/profile/index.js";
import { sourceContentEvidencePredicate } from "./descriptionQuality.js";
import { publicErrorSummary } from "../security/publicErrorSummary.js";
import {
  assessRemoteHiringTerritory,
  REMOTE_TERRITORY_REJECT_CODE,
  REMOTE_TERRITORY_VERIFY_CODE,
  type RemoteTerritoryInput,
  type RemoteTerritoryScope,
} from "../eligibility/remoteHiringTerritory.js";
import { buildDiscoveryLocationScope, loadLocationScopeConfig } from "../ingestion/discoveryLocationScope.js";
import {
  applyConfirmedFactsToGateInput,
  confirmedFactEvidenceQuote,
  loadCurrentConfirmedJobFacts,
  withConfirmedFactEvidence,
  type ConfirmedGateResult,
  type ConfirmedJobFact,
} from "./confirmedJobFacts.js";
import { postingSourceEvidence, type PostingSourceEvidence } from "./postingStatedFacts.js";
import { isRepostFreshnessBasis } from "../contracts/postingFacts.js";

dotenv.config();
dotenv.config({ path: ".env.local" });

const defaultPool = new pg.Pool(pgPoolConfig(process.env.DATABASE_URL));

export interface PersistedRequirement {
  requirement_key: string;
  requirement_type: string;
  importance?: string;
  requirement_text: string;
  quote_text: string | null;
  structured_value: Record<string, unknown> | null;
}

export function isRequirementOptional(req: PersistedRequirement): boolean {
  const importance = (req.importance || "").toUpperCase();
  if (importance === "PREFERRED" || importance === "NICE_TO_HAVE" || importance === "OPTIONAL") {
    return true;
  }
  const structuredImportance = String(req.structured_value?.importance || "").toUpperCase();
  if (structuredImportance === "PREFERRED" || structuredImportance === "NICE_TO_HAVE" || structuredImportance === "OPTIONAL") {
    return true;
  }
  if (req.structured_value?.is_required === false || req.structured_value?.required === false) {
    return true;
  }
  return false;
}

function makePass(extraFacts?: Partial<GateResult["workability_facts"]>): GateResult {
  return {
    passed: true,
    status: "PASS",
    rejection_codes: [],
    evidence_quotes: [],
    workability_facts: {
      office_days_min: null,
      office_days_max: null,
      travel_pct_max: null,
      employment_type: "UNKNOWN",
      location_restriction: null,
      ...extraFacts,
    },
  };
}

function makeReject(
  codes: string[],
  evidence: string[],
  facts?: Partial<GateResult["workability_facts"]>
): GateResult {
  return {
    passed: false,
    status: "HARD_REJECT",
    rejection_code: codes[0],
    rejection_codes: codes,
    evidence_quotes: evidence,
    workability_facts: {
      office_days_min: null,
      office_days_max: null,
      travel_pct_max: null,
      employment_type: "UNKNOWN",
      location_restriction: null,
      ...facts,
    },
  };
}

function makeVerification(
  codes: string[],
  evidence: string[],
  facts?: Partial<GateResult["workability_facts"]>
): GateResult {
  return {
    passed: false,
    status: "NEEDS_VERIFICATION",
    rejection_code: codes[0],
    rejection_codes: codes,
    evidence_quotes: evidence,
    workability_facts: {
      office_days_min: null,
      office_days_max: null,
      travel_pct_max: null,
      employment_type: "UNKNOWN",
      location_restriction: null,
      ...facts,
    },
  };
}

function quoteOrText(req: PersistedRequirement): string {
  return req.quote_text || req.requirement_text;
}

function detectOfficeDays(req: PersistedRequirement): number | null {
  const structured = req.structured_value || {};
  for (const key of ["office_days_per_week", "max_office_days_per_week", "office_days_max", "office_days_min"]) {
    const raw = structured[key];
    if (typeof raw === "number" && Number.isFinite(raw)) {
      return raw;
    }
  }
  const attendance = extractHybridAttendance(quoteOrText(req));
  return attendance?.office_days_max ?? null;
}

function detectTravelPct(req: PersistedRequirement): number | null {
  const structured = req.structured_value || {};
  for (const key of ["max_travel_pct", "travel_pct_max", "travel_percentage", "maximum_travel_pct"]) {
    const raw = structured[key];
    if (typeof raw === "number" && Number.isFinite(raw)) {
      return raw;
    }
  }
  return extractTravelRequirement(quoteOrText(req))?.max_pct ?? null;
}

function structuredNumber(req: PersistedRequirement, keys: string[]): number | null {
  for (const key of keys) {
    const value = req.structured_value?.[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
      return Number(value);
    }
  }
  return null;
}

export function applyPersistedRequirementGates(
  job: {
    title: string;
    company_name: string;
    employment_type?: string;
    workplace_type?: string;
    location?: string;
    description?: string;
    posted_at?: string | Date | null;
    reposted_at?: string | Date | null;
    source_updated_at?: string | Date | null;
    freshness_basis?: string | null;
    compensation_raw?: string | null;
    salary_min?: number | null;
    salary_max?: number | null;
    salary_currency?: string | null;
    salary_period?: 'ANNUAL' | 'MONTHLY' | 'HOURLY' | 'UNKNOWN' | null;
    salary_basis?: 'GROSS' | 'NET' | 'UNKNOWN';
    component_type?: 'BASE_CASH' | 'VARIABLE_CASH' | 'EQUITY' | 'OTHER';
    guaranteed_hours_per_week?: number | null;
    paid_weeks_per_year?: number | null;
    travel_pct?: number | null;
    currency_to_sgd_rate?: number | null;
    fx_rate_date?: string | null;
    fx_rate_source?: string | null;
    fx_rate_observation_id?: string | null;
    is_startup?: boolean;
    opportunity_category?: 'COMMERCIAL' | 'UNIVERSITY_RESEARCH' | 'MISSION_MULTILATERAL' | null;
  },
  deterministicRequirements: PersistedRequirement[],
  policy: WorkabilityPolicy = loadWorkabilityPolicy(),
  answerContext?: VerificationAnswerContext | null,
  stage3Preferences?: Stage3PolicyPreferences,
  /**
   * Filled by the rules whose evidence line is the whole description (employer exclusion, compensation floor): the line they return
   * (so the posting-quote rule judges it as before) mapped to the lines that replace it once the result is a confirmed rejection
   * (gate-2026-12.3, narrowRejectEvidence).
   */
  evidenceReplacements?: EvidenceReplacements,
): GateResult {
  const effectivePolicy = applyVerificationAnswerOverrides(policy, answerContext);
  const officeDaysAnswerUnknown = isVerificationAnswerProvided(
    answerContext,
    VERIFICATION_ANSWER_KEYS.workplaceOfficeDays,
  ) && answerContext?.overrides.workplaceOfficeDaysCap === null;
  const travelAnswerUnknown = isVerificationAnswerProvided(
    answerContext,
    VERIFICATION_ANSWER_KEYS.travelPercentage,
  ) && answerContext?.overrides.travelPercentageCap === null;
  const title = job.title || "";
  let pendingVerification: { codes: string[]; evidence: string[]; facts?: Partial<GateResult["workability_facts"]> } | null = null;
  let inferredWorkabilityFacts: Partial<GateResult["workability_facts"]> = {};
  // Research/university roles and user-listed employers lift on-site and
  // office-day rejections only; each lifted conflict is kept as evidence.
  const onsiteException = findOnsiteException(
    { title: job.title, company_name: job.company_name, description: job.description },
    effectivePolicy,
  );
  const exceptionEvidence: string[] = [];
  const liftOnsiteConflict = (conflict: string): boolean => {
    if (!onsiteException) return false;
    const line = `${onsiteException.evidence} Lifted conflict: "${conflict}"`;
    if (!exceptionEvidence.includes(line)) exceptionEvidence.push(line);
    return true;
  };

  // Posting age is not a gate (owner decision 2026-11-27): availability and lifecycle decide whether a job is open.

  // Stage 3: enforce user-scoped hiring eligibility and mobility, never global defaults.
  const mobility = evaluateMobilityMatch({
    workplace_type: job.workplace_type,
    location: job.location,
    description: job.description,
    travel_pct: job.travel_pct,
  }, stage3Preferences?.mobility);
  if (mobility.is_hard_reject && mobility.evidence_quote) {
    // gate-2026-12.2: the evidence is the one posting sentence that triggered the rejection, never the whole description.
    return makeReject([mobility.rejection_code || 'UNWORKABLE_LOCATION_MODEL'], [mobility.evidence_quote]);
  }
  if (mobility.needs_verification) {
    // Held, not returned: a later deterministic rejection (employer exclusion, compensation floor, persisted requirements) still wins.
    // The later work-mode / office-day / travel checks assign pendingVerification too and overwrite this one: they carry a more
    // specific open fact than a "based in" mention. Otherwise this hold is what is returned at the end.
    pendingVerification = {
      codes: [mobility.evidence_quote ? 'NEEDS_VERIFICATION_LOCATION_DETAIL' : 'NEEDS_VERIFICATION_HIRING_TERRITORY', 'NEEDS_VERIFICATION'],
      evidence: [mobility.evidence_quote ?? mobility.evidence],
    };
  }

  // Stage 3: employer exclusions apply only when explicitly present in the active user preference.
  if (job.company_name) {
    const exclusion = evaluateEmployerExclusions(
      job.company_name,
      job.description || '',
      stage3Preferences?.watchlist
    );
    if (exclusion.is_excluded) {
      const evidenceLine = job.description || exclusion.reason || `Employer name: ${job.company_name}`;
      // The trigger of a name-list match is the employer name; of a staffing-model match, its posting sentence(s), or a marked basis.
      evidenceReplacements?.set(evidenceLine, exclusion.matched_model
        ? (exclusion.evidence_quotes && exclusion.evidence_quotes.length > 0
          ? exclusion.evidence_quotes
          : [`${NON_POSTING_BASIS_PREFIX}${exclusion.reason ?? "staffing model excluded"}`])
        : [employerNameEvidence(job.company_name)]);
      return makeReject(
        [exclusion.rejection_code || 'GATE_EXCLUDED_EMPLOYER'],
        [evidenceLine]
      );
    }
  }

  // Compensation floors are handled as non-Apply-Now policy downstream unless explicitly configured as a hard reject.
  const hasStructuredSalary =
    (job.salary_min !== null && job.salary_min !== undefined)
    || (job.salary_max !== null && job.salary_max !== undefined);
  const compensationInput = hasStructuredSalary
    ? {
        salary_min: job.salary_min,
        salary_max: job.salary_max,
        salary_currency: job.salary_currency,
        salary_period: job.salary_period,
        salary_basis: job.salary_basis,
        component_type: job.component_type,
        guaranteed_hours_per_week: job.guaranteed_hours_per_week,
        paid_weeks_per_year: job.paid_weeks_per_year,
        currency_to_sgd_rate: job.currency_to_sgd_rate,
        fx_rate_date: job.fx_rate_date,
        fx_rate_source: job.fx_rate_source,
        fx_rate_observation_id: job.fx_rate_observation_id,
        is_startup: job.is_startup,
      }
    : parseCompensationEvidence(job.compensation_raw);
  if (compensationInput) {
    const opportunityCategory = job.opportunity_category
      ?? inferOpportunityCategory(job.company_name, job.title, job.description || '');
    const compensation = evaluateCompensationPolicy(
      compensationInput,
      opportunityCategory,
      stage3Preferences?.compensation
    );
    if (compensation.is_hard_reject) {
      const evidenceLine = job.description || compensation.evidence;
      evidenceReplacements?.set(evidenceLine, compensationEvidence({
        description: job.description,
        compensationRaw: job.compensation_raw,
        amounts: [compensationInput.salary_min, compensationInput.salary_max],
        ruleEvidence: compensation.evidence,
      }));
      return makeReject(
        [compensation.rejection_code || 'COMPENSATION_BELOW_USER_FLOOR'],
        [evidenceLine]
      );
    }
  }

  for (const pattern of GLOBAL_TITLE_EXCLUSIONS) {
    if (pattern.test(title)) {
      return makeReject(
        ["NON_TARGET_ROLE_FAMILY", "GATE_OUT_OF_SCOPE_DOMAIN"],
        [`Non-target title exclusion: "${title}"`]
      );
    }
  }
  // Non-target title families (accountant, payroll, support specialist,
  // graphic/UX designer) stay hard rejects, with the same code as the other
  // role-family exclusions.
  const nonTargetFunctionTitle = nonTechnicalFunctionTitle(title);
  if (nonTargetFunctionTitle) {
    return makeReject(
      ["NON_TARGET_ROLE_FAMILY", "GATE_OUT_OF_SCOPE_DOMAIN"],
      [`Non-target title family "${nonTargetFunctionTitle}" in "${title}"`]
    );
  }
  // A pre-sales title is a high-interaction role for any title (gate-2026-11.5).
  const presalesTitlePhrase = presalesTitle(title);
  if (presalesTitlePhrase) {
    return makeReject(
      ["GATE_HIGH_INTERACTION"],
      [`Pre-sales title "${presalesTitlePhrase}" in "${title}"`]
    );
  }
  // A forward-deployed title is a high-interaction role for any title (owner policy, 2026-11-19).
  const forwardDeployedPhrase = forwardDeployedTitle(title);
  if (forwardDeployedPhrase) {
    return makeReject(
      ["GATE_HIGH_INTERACTION"],
      [`Forward-deployed title "${forwardDeployedPhrase}" in "${title}"`]
    );
  }
  // The generic technical-function check (Axis 1) is not a hard gate: a
  // non-technical PM, programme, policy or investigator role can fit a lane
  // and the candidate's experience. Lane routing decides.

  for (const requirement of deterministicRequirements) {
    const buildingPct = structuredNumber(requirement, [
      "building_research_pct",
      "minimum_building_research_pct",
      "hands_on_pct",
      "implementation_pct",
    ]);
    if (buildingPct !== null && buildingPct < effectivePolicy.minimumBuildingResearchPct) {
      return makeReject(["GATE_BUILDING_RESEARCH_RATIO"], [quoteOrText(requirement)], {
        office_days_min: null,
        office_days_max: null,
      });
    }

    const interactionPct = structuredNumber(requirement, [
      "interaction_pct",
      "maximum_interaction_pct",
      "stakeholder_pct",
      "client_facing_pct",
    ]);
    if (interactionPct !== null && interactionPct > effectivePolicy.maximumInteractionPct) {
      return makeReject(["GATE_HIGH_INTERACTION"], [quoteOrText(requirement)]);
    }

    const travelPct = structuredNumber(requirement, [
      "max_travel_pct",
      "travel_pct_max",
      "travel_percentage",
      "maximum_travel_pct",
    ]);
    if (travelPct !== null && travelPct > effectivePolicy.maxTravelPct) {
      return makeReject(
        [GATE_TRAVEL_ABOVE_LIMIT],
        [travelAboveLimitEvidence(effectivePolicy.maxTravelPct, travelPct), quoteOrText(requirement)],
        { travel_pct_max: travelPct },
      );
    }
  }

  const employmentReq = deterministicRequirements.find((r) => r.requirement_type === "EMPLOYMENT_TYPE");
  const normalizedEmployment = (employmentReq ? quoteOrText(employmentReq) : (job.employment_type || "")).toLowerCase();
  const employmentType = normalizedEmployment.includes("contract")
    ? "CONTRACT" as const
    : /\b(permanent|full[-_ ]?time|fte)\b/i.test(normalizedEmployment)
      ? "PERMANENT" as const
      : "UNKNOWN" as const;
  const officeRequirements = deterministicRequirements.filter((r) => r.requirement_type === "OFFICE_DAYS");
  const officeReq = officeRequirements[0];
  for (const requirement of officeRequirements) {
    const days = detectOfficeDays(requirement);
    if (days !== null && days > effectivePolicy.maxOfficeDaysPerWeek && liftOnsiteConflict(quoteOrText(requirement))) {
      continue;
    }
    if (days !== null && days >= effectivePolicy.hardFailOfficeDaysPerWeek) {
      return makeReject(
        ["UNWORKABLE_LOCATION_MODEL", "GATE_HIGH_OFFICE_DAYS"],
        [quoteOrText(requirement)],
        { office_days_min: days, office_days_max: days }
      );
    }
    if (days !== null && officeDaysAnswerUnknown) {
      pendingVerification = {
        codes: ["NEEDS_VERIFICATION", "NEEDS_VERIFICATION_OFFICE_DAYS"],
        evidence: [quoteOrText(requirement)],
        facts: { office_days_min: days, office_days_max: days },
      };
      continue;
    }
    if (days !== null && days > effectivePolicy.maxOfficeDaysPerWeek) {
      return makeReject(
        ["UNWORKABLE_LOCATION_MODEL", "GATE_HIGH_OFFICE_DAYS"],
        [quoteOrText(requirement)],
        { office_days_min: days, office_days_max: days }
      );
    }
    if (days === null) {
      if (!effectivePolicy.hybridWithoutOfficeDaysAllowed) {
        pendingVerification = {
          codes: ["NEEDS_VERIFICATION", "NEEDS_VERIFICATION_OFFICE_DAYS"],
          evidence: [quoteOrText(requirement)],
          facts: { office_days_min: null, office_days_max: null },
        };
      }
    }
  }

  const workModeReq = deterministicRequirements.find((r) => r.requirement_type === "WORK_MODE");
  if (workModeReq) {
    const mode = quoteOrText(workModeReq).toLowerCase();
    if (!effectivePolicy.onsiteOnlyAllowed && (
      mode.includes("onsite only") ||
      mode.includes("on-site only") ||
      mode.includes("fully on-site") ||
      mode.includes("fully onsite") ||
      mode.includes("100% on-site") ||
      mode.includes("100% onsite")
    ) && !liftOnsiteConflict(quoteOrText(workModeReq))) {
      return makeReject(
        ["UNWORKABLE_LOCATION_MODEL", "GATE_HIGH_OFFICE_DAYS"],
        [quoteOrText(workModeReq)],
        { office_days_min: effectivePolicy.hardFailOfficeDaysPerWeek, office_days_max: 5 }
      );
    }
  }

  const travelRequirements = deterministicRequirements.filter((r) => r.requirement_type === "TRAVEL");
  const travelReq = travelRequirements[0];
  for (const requirement of travelRequirements) {
    const travelPct = detectTravelPct(requirement);
    const txt = quoteOrText(requirement).toLowerCase();
    const hasTravelAnswer = answerContext?.overrides.travelPercentageCap !== null
      && answerContext?.overrides.travelPercentageCap !== undefined
      || isVerificationAnswerProvided(answerContext, VERIFICATION_ANSWER_KEYS.travelPercentage);
    if (travelPct !== null && travelAnswerUnknown) {
      pendingVerification = {
        codes: ["NEEDS_VERIFICATION", "NEEDS_VERIFICATION_TRAVEL"],
        evidence: [quoteOrText(requirement)],
        facts: { travel_pct_max: travelPct },
      };
      continue;
    }
    if (travelPct !== null && travelPct > effectivePolicy.maxTravelPct) {
      return makeReject(
        [GATE_TRAVEL_ABOVE_LIMIT],
        [travelAboveLimitEvidence(effectivePolicy.maxTravelPct, travelPct), quoteOrText(requirement)],
        { travel_pct_max: travelPct }
      );
    }
    if (hasTravelAnswer && travelPct === null) {
      pendingVerification = {
        codes: ["NEEDS_VERIFICATION", "NEEDS_VERIFICATION_TRAVEL"],
        evidence: [quoteOrText(requirement)],
        facts: { travel_pct_max: null },
      };
    } else if (!hasTravelAnswer && txt.includes("frequent travel") && !effectivePolicy.frequentTravelAllowed) {
      return makeReject(
        [GATE_TRAVEL_ABOVE_LIMIT],
        [travelAboveLimitEvidence(effectivePolicy.maxTravelPct, travelPct), quoteOrText(requirement)],
        { travel_pct_max: travelPct }
      );
    }
  }

  const onCallReq = deterministicRequirements.find((r) => r.requirement_type === "ON_CALL");
  if (onCallReq && !effectivePolicy.regularOnCallAllowed) {
    return makeReject([GATE_ON_CALL_REQUIRED], [quoteOrText(onCallReq)]);
  }

  const shiftReq = deterministicRequirements.find((r) => r.requirement_type === "SHIFT_WORK");
  if (shiftReq && !effectivePolicy.shiftWorkAllowed) {
    return makeReject([GATE_SHIFT_WORK_REQUIRED], [quoteOrText(shiftReq)]);
  }

  const workAuthRequirements = deterministicRequirements.filter((r) => r.requirement_type === "WORK_AUTH");
  const unresolvedTerritoryRequirements: string[] = [];
  const incompatibleTerritories: string[] = [];
  for (const workAuthReq of workAuthRequirements) {
    const authText = quoteOrText(workAuthReq);
    const conditions = extractExplicitWorkerTerritoryRequirements(authText);
    const territoryEvaluation = evaluateWorkerTerritoryRequirements(
      conditions,
      effectivePolicy.authorizedRegions,
      effectivePolicy.rejectExplicitForeignTerritory,
    );
    unresolvedTerritoryRequirements.push(...territoryEvaluation.unresolvedRequirements.map((condition) => condition.evidenceText));
    incompatibleTerritories.push(...territoryEvaluation.incompatibleTerritories);
  }

  // Each worker-territory condition is evaluated separately. An OR alternative
  // inside one condition never masks another mandatory restriction.
  if (incompatibleTerritories.length > 0) {
    return makeReject(
      ["WORK_AUTHORIZATION_INCOMPATIBLE"],
      workAuthRequirements.map(quoteOrText),
      { location_restriction: incompatibleTerritories[0] ?? "UNKNOWN" }
    );
  }
  if (unresolvedTerritoryRequirements.length > 0) {
    return makeVerification(
      ["NEEDS_VERIFICATION", "NEEDS_VERIFICATION_WORK_AUTHORIZATION"],
      unresolvedTerritoryRequirements,
      { ...inferredWorkabilityFacts, location_restriction: null },
    );
  }

  if (workModeReq && quoteOrText(workModeReq).toLowerCase().includes("hybrid") && officeRequirements.length === 0) {
    const attendance = extractHybridAttendance(quoteOrText(workModeReq));
    const attendanceConflict = Boolean(attendance?.contradictory
      || (attendance && attendance.office_days_max > effectivePolicy.maxOfficeDaysPerWeek));
    const attendanceLifted = attendanceConflict && liftOnsiteConflict(quoteOrText(workModeReq));
    if (!attendanceLifted && (attendance?.contradictory || (attendance && attendance.office_days_max >= effectivePolicy.hardFailOfficeDaysPerWeek))) {
      return makeReject(
        ["UNWORKABLE_LOCATION_MODEL", "GATE_HIGH_OFFICE_DAYS"],
        attendance?.evidence || [quoteOrText(workModeReq)],
        { office_days_min: attendance?.office_days_min ?? null, office_days_max: attendance?.office_days_max ?? null },
      );
    }
    if (!attendanceLifted && attendance && attendance.office_days_max > effectivePolicy.maxOfficeDaysPerWeek) {
      return makeReject(
        ["UNWORKABLE_LOCATION_MODEL", "GATE_HIGH_OFFICE_DAYS"],
        attendance.evidence,
        { office_days_min: attendance.office_days_min, office_days_max: attendance.office_days_max },
      );
    }
    if (officeDaysAnswerUnknown) {
      pendingVerification = {
        codes: ["NEEDS_VERIFICATION", "NEEDS_VERIFICATION_OFFICE_DAYS"],
        evidence: [quoteOrText(workModeReq)],
        facts: {
          office_days_min: attendance?.office_days_min ?? 3,
          office_days_max: attendance?.office_days_max ?? 3,
          attendance_basis: attendance ? "EMPLOYER_STATED" : "POLICY_HYBRID_3_2",
        },
      };
    } else if (!attendance && effectivePolicy.hybridWithoutOfficeDaysAllowed) {
      // The owner policy treats unspecified hybrid attendance as 3 onsite / 2 WFH.
      // Persist the assumption so later stages do not silently re-interpret it.
      inferredWorkabilityFacts = {
        office_days_min: 3,
        office_days_max: 3,
        attendance_basis: "POLICY_HYBRID_3_2",
      };
    } else if (!attendance && !effectivePolicy.hybridWithoutOfficeDaysAllowed) {
      pendingVerification = {
        codes: ["NEEDS_VERIFICATION", "NEEDS_VERIFICATION_OFFICE_DAYS"],
        evidence: [quoteOrText(workModeReq)],
        facts: { office_days_min: null, office_days_max: null },
      };
    }
  }

  if (pendingVerification) {
    return makeVerification(
      pendingVerification.codes,
      [...pendingVerification.evidence, ...exceptionEvidence],
      { ...inferredWorkabilityFacts, ...pendingVerification.facts },
    );
  }

  const passed = makePass({
    ...inferredWorkabilityFacts,
    office_days_min: officeReq ? detectOfficeDays(officeReq) : inferredWorkabilityFacts.office_days_min ?? null,
    office_days_max: officeReq ? detectOfficeDays(officeReq) : inferredWorkabilityFacts.office_days_max ?? null,
    travel_pct_max: travelReq ? detectTravelPct(travelReq) : null,
    employment_type: employmentType,
  });
  return exceptionEvidence.length > 0 ? { ...passed, evidence_quotes: [...passed.evidence_quotes, ...exceptionEvidence] } : passed;
}

/**
 * Remote postings: a board's candidate-region field or a clear territory statement in the
 * description that excludes the authorized regions is a deterministic workability conflict.
 * Weak or contradicted territory evidence is NEEDS_VERIFICATION, never a guessed rejection.
 */
export function applyRemoteTerritoryGate(input: RemoteTerritoryInput, scope: RemoteTerritoryScope | null): GateResult {
  if (!scope || scope.authorizedRegions.length === 0) return makePass();
  const assessment = assessRemoteHiringTerritory(input, scope);
  const evidence = [assessment.rationale, ...assessment.signals.map((signal) => signal.evidence)];
  if (assessment.status === "RESTRICTED_FOREIGN") {
    return makeReject(
      ["WORK_AUTHORIZATION_INCOMPATIBLE", REMOTE_TERRITORY_REJECT_CODE],
      evidence,
      { location_restriction: assessment.territories[0] ?? "UNKNOWN" },
    );
  }
  if (assessment.status === "UNCLEAR") {
    return makeVerification(
      ["NEEDS_VERIFICATION", REMOTE_TERRITORY_VERIFY_CODE],
      [...evidence, ...assessment.counterEvidence],
      { location_restriction: null },
    );
  }
  return makePass();
}

/** The remote-territory scope for a workability policy, or null when foreign territory is not rejected. */
export function remoteTerritoryScopeForPolicy(policy: Pick<WorkabilityPolicy, "authorizedRegions" | "rejectExplicitForeignTerritory">): RemoteTerritoryScope | null {
  const config = loadLocationScopeConfig();
  if (!config) return null;
  const scope = buildDiscoveryLocationScope(config, {
    authorizedRegions: policy.authorizedRegions,
    rejectExplicitForeignTerritory: policy.rejectExplicitForeignTerritory,
  });
  return scope.active ? scope : null;
}

function combineGateResults(results: GateResult[]): GateResult {
  const hardReject = results.find((result) => result.status === "HARD_REJECT");
  const verification = results.find((result) => result.status === "NEEDS_VERIFICATION");
  const selected = hardReject || verification || results[0] || makePass();
  const rejectionCodes = [...new Set(results.flatMap((result) => result.rejection_codes))];
  const evidenceQuotes = [...new Set(results.flatMap((result) => result.evidence_quotes))];

  const workabilityFacts = { ...makePass().workability_facts };
  for (const result of results) {
    for (const [key, value] of Object.entries(result.workability_facts)) {
      if (value === null || value === undefined) continue;

      const existingValue = (workabilityFacts as Record<string, unknown>)[key];
      if (value === "UNKNOWN" && existingValue !== null && existingValue !== undefined && existingValue !== "UNKNOWN") {
        continue;
      }
      (workabilityFacts as Record<string, unknown>)[key] = value;
    }
  }

  return {
    ...selected,
    rejection_code: rejectionCodes[0],
    rejection_codes: rejectionCodes,
    evidence_quotes: evidenceQuotes,
    workability_facts: workabilityFacts,
  };
}

function verificationDegreeSubject(value: string): string | null {
  const text = value.toLowerCase().replace(/[_-]+/g, " ");
  if (/\b(computer\s+science|computing|informatics|software\s+engineering)\b/i.test(text)) return "computer_science";
  if (/\b(data\s+science|analytics?|statistics?)\b/i.test(text)) return "data_science";
  if (/\b(mathematics?|mathematical|quantitative)\b/i.test(text)) return "mathematics";
  if (/\b(electrical|systems?)\s+engineering\b|\bengineering\b/i.test(text) && !/software\s+engineering/i.test(text)) return "engineering";
  if (/\bphysics?|computational\s+science\b/i.test(text)) return "physics";
  if (/\b(biology|biological|biomedical|biochemistry)\b/i.test(text)) return "biology";
  if (/\b(finance|financial|economics?)\b/i.test(text)) return "finance";
  if (/\b(business|management)\b/i.test(text)) return "business";
  if (/\b(law|legal\s+studies|jurisprudence)\b/i.test(text)) return "law";
  return null;
}

function degreeRequirementSubject(requirement: PersistedRequirement): string | null {
  return verificationDegreeSubject([
    requirement.requirement_text,
    requirement.quote_text || "",
    JSON.stringify(requirement.structured_value || {}),
  ].join(" "));
}

function removeDegreeSubject(requirement: PersistedRequirement): PersistedRequirement {
  const structured = Object.fromEntries(
    Object.entries(requirement.structured_value || {})
      .filter(([key]) => !/(subject|major|discipline|field)/i.test(key)),
  );
  const source = requirement.requirement_text || requirement.quote_text || "";
  const level = source.match(/\b(phd|doctorate|doctoral|master'?s?|msc|ma|mba|bachelor'?s?|undergraduate|bsc|ba)\b/i)?.[0];
  return {
    ...requirement,
    requirement_text: level ? `${level} degree` : requirement.requirement_text,
    quote_text: level ? `${level} degree` : requirement.quote_text,
    structured_value: structured,
  };
}

function expandExperienceScope(
  requirement: PersistedRequirement,
  domains: string[],
): PersistedRequirement {
  const structured = { ...(requirement.structured_value || {}) };
  const existing = structured.experience_scope ?? structured.experience_scopes ?? structured.scope ?? structured.domain;
  const existingValues = Array.isArray(existing) ? existing : existing ? [existing] : [];
  structured.experience_scope = [...existingValues, ...domains];
  return { ...requirement, structured_value: structured };
}

export function applyExactProfileGates(
  deterministicRequirements: PersistedRequirement[],
  profileFacts: ComparableFact[],
  answerContext?: VerificationAnswerContext | null,
): GateResult {
  // Employer qualifications (EXPERIENCE_YEARS, DEGREE, CREDENTIAL) are evaluated
  // in deterministic profile-to-job matching, NOT as global deterministic hard gates.
  // Genuine legal work-authorization incompatibility remains an approved global gate.
  const exactRequirements = deterministicRequirements.filter((requirement) =>
    ["WORK_AUTH"].includes(requirement.requirement_type)
  );
  if (exactRequirements.length === 0) return makePass();

  const mismatches: string[] = [];
  const mismatchEvidence: string[] = [];
  for (const requirement of exactRequirements) {
    if (isRequirementOptional(requirement)) {
      continue;
    }

    let comparison = compareStructuredRequirement(requirement, profileFacts, answerContext ?? undefined);
    if (comparison.status === "UNKNOWN" && answerContext) {
      if (requirement.requirement_type === "WORK_AUTH"
        && answerContext.overrides.workAuthorizationRegions.length > 0) {
        const answerFact: ComparableFact = {
          id: `verification-answer:${answerContext.answerRevisionId || "unversioned"}`,
          statement: `Verification answer explicitly authorizes work in ${answerContext.overrides.workAuthorizationRegions.join(", ")}.`,
          structured_value: { authorized_regions: answerContext.overrides.workAuthorizationRegions },
          source_type: "PROFILE_FACT",
        };
        comparison = compareStructuredRequirement(requirement, [...profileFacts, answerFact], answerContext ?? undefined);
      }
    }

    if (comparison.status === "MISMATCH") {
      mismatches.push("WORK_AUTHORIZATION_INCOMPATIBLE");
      mismatchEvidence.push(comparison.rationale);
    }
    // An absent profile authorization fact is not a manual-review trigger.
    // Explicit incompatible evidence is handled above; otherwise the remote
    // role advances under the active Singapore authorization policy.
  }

  if (mismatches.length > 0) return makeReject(mismatches, mismatchEvidence);
  return makePass();
}

export { resolveOnsiteExceptionPolicy };

/** Inputs for one job's hard-gate evaluation; shared by runHardGates and the replay script. */
export interface HardGateJobInput {
  readonly title: string;
  readonly company_name: string;
  readonly description: string | null;
  readonly location: string | null;
  readonly workplace_type: string | null;
  readonly employment_type: string | null;
  readonly compensation_raw: string | null;
  readonly posted_at?: string | Date | null;
  readonly reposted_at?: string | Date | null;
  readonly source_updated_at?: string | Date | null;
  readonly freshness_basis?: string | null;
  readonly source_observation_name?: string | null;
  readonly source_location_raw?: string | null;
}

/**
 * The pure hard-gate evaluation of one job: global gates, persisted
 * requirement gates, exact profile gates and the remote-territory gate,
 * combined. No database access and no writes.
 */
export function evaluateHardGatesForJob(input: {
  readonly job: HardGateJobInput;
  readonly requirements: PersistedRequirement[];
  readonly profileFacts: ComparableFact[];
  readonly policy: WorkabilityPolicy;
  readonly stage3Preferences: Stage3PolicyPreferences;
  readonly territoryScope: RemoteTerritoryScope | null;
  readonly answerContext?: VerificationAnswerContext | null;
  /** Current employer-confirmed facts of the job version (src/pipeline/confirmedJobFacts.ts). */
  readonly confirmedFacts?: readonly ConfirmedJobFact[];
  /** Latest normalized source evidence of the version, read by the confirmed-fact check. */
  readonly sourceEvidence?: PostingSourceEvidence | null;
}): ConfirmedGateResult {
  const { profileFacts, policy, stage3Preferences, territoryScope } = input;
  const answerContext = input.answerContext ?? null;
  // A confirmed fact fills only a fact the posting leaves unknown; without facts nothing changes.
  const confirmed = applyConfirmedFactsToGateInput({
    workplaceType: input.job.workplace_type,
    employmentType: input.job.employment_type,
    location: input.job.location,
    sourceLocation: input.job.source_location_raw ?? null,
    description: input.job.description,
    companyName: input.job.company_name,
    sourceEvidence: input.sourceEvidence ?? null,
  }, input.requirements, input.confirmedFacts ?? [], policy);
  const job: HardGateJobInput = {
    ...input.job,
    workplace_type: confirmed.workplaceType ?? null,
    employment_type: confirmed.employmentType ?? null,
    location: confirmed.location ?? null,
    source_location_raw: confirmed.sourceLocation ?? null,
  };
  const requirements = confirmed.requirements;
  // Hints are the posting's own quoted text only: never the extracted requirement_text (engine wording) and never the confirmed facts.
  const requirementHints = input.requirements
    .map((r) => r.quote_text)
    .filter(Boolean)
    .slice(0, 60)
    .join("\n");
  const description = job.description ?? "";
  const globalGateResult = applyGlobalGates({
    id: "hard-gate",
    title: job.title,
    company_name: job.company_name,
    source: "canonical",
    location: job.location ?? undefined,
    workplace_type: job.workplace_type ?? undefined,
    employment_type: job.employment_type ?? undefined,
    compensation_raw: job.compensation_raw,
    raw_description: requirementHints
      ? `${description}\n\n---\nExtracted requirements:\n${requirementHints}`
      : description,
  } as any, policy, answerContext);
  const evidenceReplacements: EvidenceReplacements = new Map();
  const persistedGateResult = applyPersistedRequirementGates(
    {
      title: job.title,
      company_name: job.company_name,
      employment_type: job.employment_type ?? undefined,
      workplace_type: job.workplace_type ?? undefined,
      location: job.location ?? undefined,
      description,
      posted_at: job.posted_at,
      reposted_at: job.reposted_at,
      source_updated_at: job.source_updated_at,
      freshness_basis: job.freshness_basis,
      compensation_raw: job.compensation_raw,
    },
    requirements,
    policy,
    answerContext,
    stage3Preferences,
    evidenceReplacements,
  );
  const exactProfileGateResult = applyExactProfileGates(requirements, profileFacts, answerContext);
  const remoteTerritoryGateResult = applyRemoteTerritoryGate({
    sourceName: job.source_observation_name ?? null,
    location: job.source_location_raw ?? job.location ?? null,
    workplaceType: job.workplace_type ?? null,
    description,
  }, territoryScope);
  // Central rule (gate-2026-12.1): a rejection must quote the posting, never the engine's own policy sentence.
  const postingCorpus = [job.title, job.company_name, job.location, job.source_location_raw, description, requirementHints].filter(Boolean).join("\n");
  const confirmedLines = confirmed.applied.map(confirmedFactEvidenceQuote);
  // The posting-quote rule decides first, on the lines the rules produced; the evidence of a rejection that stands is then narrowed
  // to its one posting sentence per trigger (gate-2026-12.3). Narrowing never changes a status, a code or a fact.
  const enforced = enforcePostingQuote(
    combineGateResults([globalGateResult, persistedGateResult, exactProfileGateResult, remoteTerritoryGateResult]),
    postingCorpus,
    // A recorded user confirmation (any source type) is evidence of its own, not a posting quote: only the exact lines built from the applied facts count.
    confirmedLines,
  );
  return withConfirmedFactEvidence(
    narrowRejectEvidence(enforced, {
      title: job.title,
      company: job.company_name,
      locations: [job.location, job.source_location_raw].filter((value): value is string => Boolean(value)),
      description,
      hints: requirementHints,
      replacements: evidenceReplacements,
      keepLines: confirmedLines,
    }),
    confirmed,
  );
}

/**
 * How a version-refresh re-gate relates to the stored gate decision of this job version.
 *  - STAMP: same decision and same set of codes (the canonical gate_decision must agree too).
 *  - CLEAR_FLAG: the stored decision is a flagNeedsVerification flag (facts_conflict present) and the gate now passes: the flag is
 *    cleared like a stamp, without resetting downstream state.
 *  - RESET: anything else; the normal reset path runs.
 * Compared: decision and code set. NOT compared: evidence quotes, workability facts and the policy hash (the stamp refreshes the
 * gate-owned canonical columns from the new result) and workplace_type (the work-mode enrichment writes it before the gate runs,
 * from the posting text; it is not downstream state and is not part of the gate outcome).
 */
/**
 * The state an unchanged gate result puts a job past the gate back to: HARD_REJECTED, or NEEDS_VERIFICATION for a result that is not
 * routable. Null for PASS and for routable verification, which continue through routing and matching (docs/architecture.md section 10).
 */
function gateStateForUnchangedResult(status: string, codes: readonly string[]): "HARD_REJECTED" | "NEEDS_VERIFICATION" | null {
  if (status === "HARD_REJECT") return "HARD_REJECTED";
  if (status === "NEEDS_VERIFICATION" && !isRoutableWorkabilityVerification(status, codes)) return "NEEDS_VERIFICATION";
  return null;
}

type GateRefreshKind = "STAMP" | "CLEAR_FLAG" | "KEEP_FLAG" | "RESET";
interface GateRefreshClassification {
  kind: GateRefreshKind;
  storedFacts: Record<string, unknown> | null;
  storedQuotes: string[];
  /** Codes of the stored audit row, in stored order: the canonical rejection_reason is gate-owned only while it equals their join. */
  storedCodes: string[];
}

async function classifyGateRefresh(
  client: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }> },
  workspaceId: string,
  jobId: string,
  jobVersionId: string,
  result: { status: string; rejection_codes: readonly string[] },
): Promise<GateRefreshClassification> {
  const { rows } = await client.query(
    `SELECT gd.decision, gd.rejection_codes, c.gate_decision, c.workability_facts, c.gate_evidence_quotes
       FROM canonical_jobs c
       JOIN LATERAL (
         SELECT decision, rejection_codes FROM gate_decisions
          WHERE workspace_id = c.workspace_id AND canonical_job_id = c.id AND job_version_id = $3
          ORDER BY created_at DESC, id DESC LIMIT 1
       ) gd ON TRUE
      WHERE c.workspace_id = $1 AND c.id = $2`,
    [workspaceId, jobId, jobVersionId],
  );
  const stored = rows[0];
  const reset: GateRefreshClassification = { kind: "RESET", storedFacts: null, storedQuotes: [], storedCodes: [] };
  if (!stored || stored.gate_decision !== stored.decision) return reset;
  const storedFacts = (stored.workability_facts ?? null) as Record<string, unknown> | null;
  const storedQuotes = Array.isArray(stored.gate_evidence_quotes) ? stored.gate_evidence_quotes.map(String) : [];
  const storedCodes = Array.isArray(stored.rejection_codes) ? stored.rejection_codes.map(String) : [];
  const codes = (value: unknown): string => (Array.isArray(value) ? [...new Set(value.map(String))].sort().join("|") : "");
  if (stored.decision === result.status && codes(stored.rejection_codes) === codes(result.rejection_codes)) {
    return { kind: "STAMP", storedFacts, storedQuotes, storedCodes };
  }
  if (stored.decision === "NEEDS_VERIFICATION" && result.status === "PASS" && storedFacts && storedFacts.facts_conflict) {
    // The gate reads the posting text, not the availability re-check or feed that set most flags, so a passing re-gate says nothing
    // about their conflict: only a flag whose evidence came from the posting text is cleared; any other flag stays until a new
    // re-check or a human resolves it (the audit row is re-stamped with the stored decision).
    const source = (storedFacts.facts_conflict as { source?: unknown }).source;
    return { kind: source === "POSTING_TEXT" ? "CLEAR_FLAG" : "KEEP_FLAG", storedFacts, storedQuotes, storedCodes };
  }
  return reset;
}

/** What one job would get from a gate run, read just before its preview writes are rolled back. */
export interface GatePreviewResult {
  readonly canonicalJobId: string;
  readonly status: "PASS" | "HARD_REJECT" | "NEEDS_VERIFICATION";
  readonly rejectionCodes: readonly string[];
  /** A job page would have been requested; the real run may therefore store a different result. */
  readonly workModeFetchSkipped: boolean;
  readonly processingState: string | null;
  readonly recommendationOutcome: string | null;
  readonly recommendationEligibility: string | null;
}

export async function runHardGates(
  clientOrPool?: pg.Pool | pg.PoolClient,
  options?: {
    context?: WorkspaceContext;
    jobVersionIds?: string[];
    canonicalJobIds?: string[];
    limit?: number;
    reprocess?: boolean;
    /**
     * A re-gate caused by a gate VERSION change (not a forced recalculation). If the gate outcome (decision plus
     * rejection and needs-verification codes) is unchanged from the stored one, only the audit row with the new gate_version
     * is written: processing state, lane, match, decision, score and evaluation are left untouched. A changed outcome takes the
     * normal reset path.
     */
    versionRefresh?: boolean;
    /**
     * Preview: the whole run is one transaction that is rolled back, each job inside its own savepoint, and no job page is
     * requested. Nothing is written. The client must not already be in a transaction (the final rollback would end it).
     */
    preview?: (result: GatePreviewResult) => void;
    /** Hosts whose posting page the gate may request for an unknown work mode. Absent or empty: no page is requested. */
    pageReadHosts?: readonly string[];
    /** Optional immutable answer context supplied by a task caller. */
    verificationAnswerContext?: VerificationAnswerContext | null;
    /** Answer revision identity from the task payload; stale revisions are ignored. */
    verificationAnswerRevisionId?: string | null;
    /** Current job-version identity for a revision loaded for one task. */
    verificationJobVersionId?: string | null;
    /** Short alias for callers that already use the jobVersionId name. */
    jobVersionId?: string | null;
    /** Alias retained for direct callers that already use the shorter name. */
    answerContext?: VerificationAnswerContext | null;
  }
): Promise<{ passed: number; hardRejected: number; needsVerification: number; errors: number; /** Jobs whose version-refresh re-gate only stamped the audit row (outcome unchanged or flag cleared). */ stamped?: number }> {
  console.log("Starting Hard Gate engine on RAW_STAGED canonical jobs...");
  const pool = clientOrPool || defaultPool;

  let passedCount = 0;
  let rejectedCount = 0;
  let needsVerificationCount = 0;
  let stampedCount = 0;
  let errorCount = 0;

  const isPool = (value: pg.Pool | pg.PoolClient): value is pg.Pool =>
    typeof (value as pg.Pool).connect === 'function' && !('release' in value);
  const ownsClient = isPool(pool);
  const client = ownsClient ? await pool.connect() : pool;
  const preview = options?.preview;
  // Everything after the connection is acquired is inside the try, so any failure (a missing
  // workability policy file, a failed query) gives the pooled client back.
  try {
    // Opened before the preference context is resolved: that resolution stores a context row.
    if (preview) await client.query("BEGIN");
    const beginJob = () => client.query(preview ? "SAVEPOINT gate_job" : "BEGIN");
    const rollbackJob = () => client.query(preview ? "ROLLBACK TO SAVEPOINT gate_job" : "ROLLBACK");

    const ctx = options?.context ?? (await resolveWorkspaceContext(client as any));
    const preferenceContext = await resolveWorkspacePreferenceContext(client as pg.PoolClient, ctx, STAGE_PREFERENCE_DOMAINS.gate);
    const stage3Preferences: Stage3PolicyPreferences = preferenceContext.stage3 ?? {};
    const pipelineRunId = crypto.randomUUID();
    // One effective policy (workspace policy + stage3 on-site exception employers)
    // shared with the recommendation decider, so gate and readiness agree.
    const policyResolution = await resolveEffectiveWorkabilityPolicy(client as any, {
      context: ctx,
      stage3: stage3Preferences,
    });
    const territoryScope = remoteTerritoryScopeForPolicy(policyResolution.policy);
    console.log(
      `Hard Gate workability policy: ${policyResolution.source}` +
        `${policyResolution.modeKey ? ` mode=${policyResolution.modeKey}` : ""}` +
        ` hash=${policyResolution.policyHash.slice(0, 12)}`
    );

    const requestedAnswerJobVersionId = options?.verificationJobVersionId
      ?? options?.jobVersionId
      ?? (options?.jobVersionIds?.length === 1 ? options.jobVersionIds[0] : null);
    let answerContext = options?.verificationAnswerContext ?? options?.answerContext ?? null;
    if (!answerContext && options?.verificationAnswerRevisionId) {
      answerContext = await loadVerificationAnswerContext(client as any, {
        context: ctx,
        answerRevisionId: options.verificationAnswerRevisionId,
        jobVersionId: requestedAnswerJobVersionId,
      });
    }
    if (answerContext && !isVerificationAnswerContextApplicable(answerContext, {
      answerRevisionId: options?.verificationAnswerRevisionId,
    })) {
      answerContext = null;
    }

    const reprocess = options?.reprocess === true;
    const params: unknown[] = [ctx.workspaceId, reprocess];
    const jobVersionIds = options?.jobVersionIds?.filter(Boolean) ?? [];
    const canonicalJobIds = options?.canonicalJobIds?.filter(Boolean) ?? [];
    const jobVersionFilter = jobVersionIds.length > 0
      ? `AND jv.id = ANY($${params.push(jobVersionIds)}::uuid[])`
      : "";
    const canonicalJobFilter = canonicalJobIds.length > 0
      ? `AND c.id = ANY($${params.push(canonicalJobIds)}::uuid[])`
      : "";
    const limit = Number.isInteger(options?.limit) && Number(options?.limit) > 0
      ? Number(options?.limit)
      : null;
    const limitClause = limit ? `LIMIT $${params.push(limit)}` : "";

    const { rows: stagedJobs } = await client.query(
      `
        SELECT c.*, jv.description_text, jv.id AS job_version_id,
               jv.source_published_at AS posted_at,
               jv.reposted_at,
               jv.source_updated_at,
               jv.freshness_basis,
               jv.first_seen_at,
               jv.last_seen_at,
               source_observation.compensation_raw,
               source_observation.source_name AS source_observation_name,
               source_observation.location_raw AS source_location_raw,
               source_evidence.normalized_evidence AS source_normalized_evidence
        FROM canonical_jobs c
        JOIN job_versions jv ON jv.id = COALESCE(
          c.latest_job_version_id,
          (
            SELECT jv2.id
            FROM job_versions jv2
            WHERE jv2.workspace_id = $1
              AND jv2.canonical_job_id = c.id
            ORDER BY jv2.observed_at DESC
            LIMIT 1
          )
        )
        LEFT JOIN LATERAL (
          SELECT observation.compensation_raw, observation.source_name, observation.location_raw
          FROM raw_job_observations AS observation
          WHERE observation.workspace_id = jv.workspace_id
            AND observation.job_version_id = jv.id
          ORDER BY observation.retrieved_at DESC, observation.id DESC
          LIMIT 1
        ) AS source_observation ON TRUE
        -- Latest normalized source evidence of the version, read only by the confirmed-fact check.
        LEFT JOIN LATERAL (
          SELECT observation.normalized_evidence
          FROM raw_job_observations AS observation
          WHERE observation.workspace_id = jv.workspace_id
            AND observation.job_version_id = jv.id
            AND observation.normalized_evidence IS NOT NULL
          ORDER BY observation.retrieved_at DESC, observation.id DESC
          LIMIT 1
        ) AS source_evidence ON TRUE
        WHERE c.workspace_id = $1
          AND c.archived_at IS NULL
          AND jv.workspace_id = $1
          AND (
            COALESCE(c.processing_state, c.processing_status) = 'RAW_STAGED'
            OR (
              $2::boolean = TRUE
              AND COALESCE(c.processing_state, c.processing_status) <> 'MANUALLY_REMOVED'
            )
          )
          ${jobVersionFilter}
          ${canonicalJobFilter}
          AND c.description_quality_status = 'COMPLETE'
          AND ${sourceContentEvidencePredicate("c.workspace_id", "jv.id")}
        ORDER BY c.created_at ASC, c.id ASC
        ${limitClause}
      `,
      params
    );

    console.log(`Found ${stagedJobs.length} canonical jobs to gate.`);
    for (const job of stagedJobs) {
      await beginJob();
      try {
        let workModeFetchSkipped = false;
        const rawJobAdapter = {
          id: job.id,
          title: job.normalized_title,
          company_name: job.company_name,
          source: "canonical",
          raw_description: job.description_text,
          careers_portal_url: job.canonical_url,
          location: job.location,
          workplace_type: job.workplace_type,
          employment_type: job.employment_type,
          compensation_raw: job.compensation_raw
        };
        const jobAnswerContext = answerContext && isVerificationAnswerContextApplicable(answerContext, {
          jobVersionId: job.job_version_id,
        })
          ? answerContext
          : null;
        const freshnessEvaluation = evaluateJobFreshness({
          posted_at: job.posted_at,
          reposted_at: job.reposted_at,
          source_updated_at: job.source_updated_at,
          first_seen_at: job.first_seen_at,
          freshness_basis: job.freshness_basis,
          is_repost: isRepostFreshnessBasis(job.freshness_basis),
          posting_identity_is_new: job.freshness_basis === 'NEW_POSTING_ID',
        }, stage3Preferences.freshness);
        await client.query(
          `UPDATE job_versions
           SET job_age_days = COALESCE(job_age_days, $1),
               freshness_score = COALESCE(freshness_score, $2),
               freshness_basis = COALESCE(freshness_basis, $3),
               freshness_confidence = COALESCE(freshness_confidence, $4)
           WHERE workspace_id = $5 AND id = $6`,
          [
            freshnessEvaluation.job_age_days,
            freshnessEvaluation.job_age_days === null ? null : freshnessEvaluation.freshness_score,
            freshnessEvaluation.job_age_days === null ? 'UNKNOWN' : freshnessEvaluation.freshness_basis,
            freshnessEvaluation.job_age_days === null ? null : freshnessEvaluation.freshness_confidence === 'HIGH' ? 100 : 50,
            ctx.workspaceId,
            job.job_version_id,
          ]
        );

        const { rows: requirementRows } = await client.query(
          `SELECT jr.requirement_key, jr.requirement_type, jr.importance, jr.requirement_text, jr.quote_text, jr.structured_value
           FROM job_versions jv
           JOIN job_requirements jr
             ON jr.workspace_id = jv.workspace_id
            AND (
              (jv.active_requirement_set_id IS NOT NULL AND jr.requirement_set_id = jv.active_requirement_set_id)
              OR (jv.active_requirement_set_id IS NULL AND jr.job_version_id = jv.id)
            )
           WHERE jv.workspace_id = $1
             AND jv.id = $2
             AND jr.status = 'VALIDATED'
           ORDER BY jr.requirement_key ASC`,
          [ctx.workspaceId, job.job_version_id]
        );

        const deterministicRequirements = requirementRows as PersistedRequirement[];
        // Employer-confirmed facts for this exact job version; evaluateHardGatesForJob applies them
        // only where the posting leaves the fact unknown.
        const confirmedFacts = await loadCurrentConfirmedJobFacts(client, ctx.workspaceId, job.job_version_id);
        let profileFacts: ComparableFact[] = [];
        if (deterministicRequirements.some((requirement) =>
          ["WORK_AUTH"].includes(requirement.requirement_type)
        )) {
          const { rows: activeProfileRows } = await client.query<{ id: string }>(
            `SELECT id
             FROM profile_versions
             WHERE workspace_id = $1
               AND status = 'ACTIVE'
             ORDER BY created_at DESC
             LIMIT 1`,
            [ctx.workspaceId]
          );
          const activeProfileVersionId = activeProfileRows[0]?.id ?? null;
          const { rows: profileFactRows } = await client.query(
            `SELECT pf.id, pf.statement, pf.structured_value
             FROM profile_facts pf
             WHERE pf.workspace_id = $1
               AND pf.fact_type <> 'CONTACT'
             ${activeProfileVersionId ? "AND pf.profile_version_id = $2" : "AND FALSE"}`,
            activeProfileVersionId ? [ctx.workspaceId, activeProfileVersionId] : [ctx.workspaceId]
          );
          profileFacts = profileFactRows as ComparableFact[];
        }

        if (normalizeWorkMode(rawJobAdapter.workplace_type) === "UNKNOWN") {
          const enriched = await enrichWorkModeIfNeeded(client, ctx, {
            canonical_job_id: job.id,
            job_version_id: job.job_version_id,
            canonical_url: job.canonical_url,
            workplace_type: job.workplace_type,
            location: job.location,
            description_text: job.description_text,
          }, { readOnly: preview !== undefined, pageReadHosts: options?.pageReadHosts });
          workModeFetchSkipped = enriched.fetch_skipped === true;
          if (enriched.workplace_type !== "UNKNOWN") {
            rawJobAdapter.workplace_type = enriched.workplace_type;
            // A page that was not read leaves no stored work mode: the value (the Singapore assumed hybrid) serves this decision only,
            // so a later run that is allowed the page still asks for it.
            if (!workModeFetchSkipped) await client.query(
              `UPDATE canonical_jobs
               SET workplace_type = $1, updated_at = NOW()
               WHERE workspace_id = $2 AND id = $3`,
              [enriched.workplace_type, ctx.workspaceId, job.id]
            );
          }
        }

        const gateResult = evaluateHardGatesForJob({
          job: {
            title: rawJobAdapter.title,
            company_name: rawJobAdapter.company_name,
            description: rawJobAdapter.raw_description ?? null,
            location: rawJobAdapter.location ?? null,
            workplace_type: rawJobAdapter.workplace_type ?? null,
            employment_type: rawJobAdapter.employment_type ?? null,
            compensation_raw: rawJobAdapter.compensation_raw ?? null,
            posted_at: job.posted_at,
            reposted_at: job.reposted_at,
            source_updated_at: job.source_updated_at,
            freshness_basis: job.freshness_basis,
            source_observation_name: job.source_observation_name ?? null,
            source_location_raw: job.source_location_raw ?? null,
          },
          requirements: deterministicRequirements,
          profileFacts,
          policy: policyResolution.policy,
          stage3Preferences,
          territoryScope,
          answerContext: jobAnswerContext,
          confirmedFacts,
          sourceEvidence: postingSourceEvidence(job.source_normalized_evidence),
        });

        let processingStatus: string;
        switch (gateResult.status) {
          case "HARD_REJECT":
            processingStatus = "HARD_REJECTED";
            rejectedCount++;
            break;
          case "NEEDS_VERIFICATION":
            processingStatus = "NEEDS_VERIFICATION";
            needsVerificationCount++;
            break;
          default:
            processingStatus = "PREQUALIFIED";
            passedCount++;
        }

        // Version refresh with an unchanged outcome: stamp the new gate_version in the audit row only.
        const refresh: GateRefreshClassification = options?.versionRefresh === true
          ? await classifyGateRefresh(client as any, ctx.workspaceId, job.id, job.job_version_id, gateResult)
          : { kind: "RESET", storedFacts: null, storedQuotes: [], storedCodes: [] };
        const stampOnly = refresh.kind !== "RESET";

        // Update canonical job with gate outcome + structured workability facts + evidence
        // A stamp refreshes the gate-OWNED columns only (quotes, facts, rejection reason); a cleared flag also takes the new PASS and, for a
        // job still waiting at the gate, moves it on. Lane, match, decision, score, the ranking columns and evaluations stay as they are.
        const keepFlagConflict = refresh.kind === "STAMP" && refresh.storedFacts?.facts_conflict
          ? { facts_conflict: refresh.storedFacts.facts_conflict }
          : {};
        const keepFlag = refresh.kind === "KEEP_FLAG";
        const stampFacts = keepFlag ? (refresh.storedFacts ?? {}) : { ...gateResult.workability_facts, ...keepFlagConflict };
        const stampQuotes = keepFlag
          ? refresh.storedQuotes
          : refresh.kind === "STAMP" && refresh.storedFacts?.facts_conflict
            ? [...new Set([...refresh.storedQuotes, ...gateResult.evidence_quotes])]
            : gateResult.evidence_quotes;
        const canonicalUpdate = keepFlag
          ? { rowCount: 1 }
          : stampOnly
          ? await client.query(
            `UPDATE canonical_jobs
                SET gate_evidence_quotes = $3::jsonb,
                    workability_facts = $4::jsonb,
                    -- rejection_reason also carries operational history (an exhausted embedding repair, an engine error): the stamp
                    -- replaces it only while it still is what the gate itself wrote (empty, or the stored audit codes).
                    rejection_reason = CASE WHEN rejection_reason IS NULL OR rejection_reason = '' OR rejection_reason = $7 THEN $5 ELSE rejection_reason END,
                    workplace_type = CASE WHEN $8::varchar = 'PASS' AND ($4::jsonb->>'workplace_type') = 'ASSUMED_HYBRID' AND NOT $9::boolean THEN 'ASSUMED_HYBRID' ELSE workplace_type END,
                    gate_decision = CASE WHEN $6::boolean THEN 'PASS' ELSE gate_decision END,
                    -- A stamp keeps the job's state, except that a job past the gate whose unchanged result parks or rejects it (a state
                    -- left by an older path) is brought back to the gate's state ($10, set only for those). No result is cleared.
                    processing_state = CASE WHEN $6::boolean AND COALESCE(processing_state, processing_status) = 'NEEDS_VERIFICATION' THEN 'PREQUALIFIED'
                                            WHEN $10::text IS NOT NULL AND COALESCE(processing_state, processing_status) = ANY($11::text[]) THEN $10::text
                                            ELSE processing_state END,
                    processing_status = CASE WHEN $6::boolean AND COALESCE(processing_state, processing_status) = 'NEEDS_VERIFICATION' THEN 'PREQUALIFIED'
                                             WHEN $10::text IS NOT NULL AND COALESCE(processing_state, processing_status) = ANY($11::text[]) THEN $10::text
                                             ELSE processing_status END,
                    updated_at = NOW()
              WHERE workspace_id = $1 AND id = $2 AND archived_at IS NULL`,
            [
              ctx.workspaceId, job.id, JSON.stringify(stampQuotes), JSON.stringify(stampFacts),
              gateResult.rejection_codes.length > 0 ? gateResult.rejection_codes.join(", ") : null,
              refresh.kind === "CLEAR_FLAG",
              refresh.storedCodes.join(", "),
              gateResult.status,
              // A page that was not read never leaves an assumed work mode stored on the job.
              workModeFetchSkipped,
              refresh.kind === "STAMP" && !refresh.storedFacts?.facts_conflict
                ? gateStateForUnchangedResult(gateResult.status, gateResult.rejection_codes)
                : null,
              [...STATES_PAST_GATE],
            ],
          )
          : await client.query(
          `UPDATE canonical_jobs
           SET gate_decision      = $1::varchar,
               processing_state   = $2,
               processing_status  = $2,
               rejection_reason   = $3,
               gate_evidence_quotes = $4,
               workability_facts  = $5,
               workplace_type = CASE WHEN $1::varchar = 'PASS' AND ($5::jsonb->>'workplace_type') = 'ASSUMED_HYBRID' AND NOT $9::boolean THEN 'ASSUMED_HYBRID' ELSE workplace_type END,
               primary_lane = CASE WHEN $8::boolean THEN NULL ELSE primary_lane END,
               secondary_lanes = CASE WHEN $8::boolean THEN NULL ELSE secondary_lanes END,
               lane_confidence = CASE WHEN $8::boolean THEN NULL ELSE lane_confidence END,
               lane_evidence = CASE WHEN $8::boolean THEN NULL ELSE lane_evidence END,
               semantic_score = CASE WHEN $8::boolean THEN 0.0 ELSE semantic_score END,
               latest_match_run_id = CASE WHEN $8::boolean THEN NULL ELSE latest_match_run_id END,
               latest_lane_decision_id = CASE WHEN $8::boolean THEN NULL ELSE latest_lane_decision_id END,
               latest_deterministic_decision_id = CASE WHEN $1::varchar = 'HARD_REJECT' THEN NULL ELSE latest_deterministic_decision_id END,
               recommendation_eligibility = CASE WHEN $1::varchar = 'HARD_REJECT' THEN NULL ELSE recommendation_eligibility END,
               recommendation_outcome = CASE WHEN $1::varchar = 'HARD_REJECT' THEN NULL ELSE recommendation_outcome END,
               recommendation_requirement_score = CASE WHEN $1::varchar = 'HARD_REJECT' THEN NULL ELSE recommendation_requirement_score END,
               recommendation_coverage_score = CASE WHEN $1::varchar = 'HARD_REJECT' THEN NULL ELSE recommendation_coverage_score END,
               recommendation_evidence_completeness = CASE WHEN $1::varchar = 'HARD_REJECT' THEN NULL ELSE recommendation_evidence_completeness END,
               recommendation_decided_at = CASE WHEN $1::varchar = 'HARD_REJECT' THEN NULL ELSE recommendation_decided_at END,
               recommendation_score_policy = CASE WHEN $1::varchar = 'HARD_REJECT' THEN NULL ELSE recommendation_score_policy END,
               recommendation_degree_asked_for = CASE WHEN $1::varchar = 'HARD_REJECT' THEN NULL ELSE recommendation_degree_asked_for END,
               recommendation_role_signals = CASE WHEN $1::varchar = 'HARD_REJECT' THEN '[]'::jsonb ELSE recommendation_role_signals END,
               recommendation_evidence_confidence = CASE WHEN $1::varchar = 'HARD_REJECT' THEN NULL ELSE recommendation_evidence_confidence END,
               updated_at         = NOW()
           WHERE workspace_id = $6
             AND id = $7
             AND archived_at IS NULL`,
          [
            gateResult.status,
            processingStatus,
            gateResult.rejection_codes.length > 0 ? gateResult.rejection_codes.join(", ") : null,
            JSON.stringify(gateResult.evidence_quotes),
            JSON.stringify(gateResult.workability_facts),
            ctx.workspaceId,
            job.id,
            // No re-gate clears a score, decision or ranking column: the recompute overwrites them (only a HARD_REJECT, a
            // changed result, clears the recommendation, by the SQL above). A plain forced reprocess also resets the lane and
            // the match and lane pointers so routing and matching run again; a version refresh keeps those too.
            reprocess && options?.versionRefresh !== true,
            workModeFetchSkipped,
          ]
        );
        if (canonicalUpdate.rowCount !== 1) {
          await rollbackJob();
          continue;
        }

        // Validate the complete audit envelope before writing the immutable row.
        const persistedGateDecision = PersistedGateDecisionSchema.parse({
          schema_version: SCHEMA_VERSION,
          canonical_job_id: job.id,
          job_version_id: job.job_version_id,
          pipeline_run_id: pipelineRunId,
          gate_version: GATE_VERSION,
          workability_policy_hash: policyResolution.policyHash,
          status: keepFlag ? "NEEDS_VERIFICATION" : gateResult.status,
          rejection_codes: keepFlag ? refresh.storedCodes : gateResult.rejection_codes,
          evidence_quotes: stampOnly ? stampQuotes : gateResult.evidence_quotes,
          workability_facts: stampOnly ? stampFacts : gateResult.workability_facts,
          evaluated_at: new Date().toISOString(),
        });

        // Write immutable gate_decisions audit row (invariant 6)
        await client.query(
          `INSERT INTO gate_decisions (
             workspace_id,
             canonical_job_id, job_version_id, pipeline_run_id, gate_version, workability_policy_hash,
             decision, rejection_codes, evidence_quotes, workability_facts,
             preference_user_id, preference_context_id, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, clock_timestamp())`,
          [
            ctx.workspaceId,
            persistedGateDecision.canonical_job_id,
            persistedGateDecision.job_version_id,
            persistedGateDecision.pipeline_run_id,
            persistedGateDecision.gate_version,
            persistedGateDecision.workability_policy_hash,
            persistedGateDecision.status,
            JSON.stringify(persistedGateDecision.rejection_codes),
            JSON.stringify(persistedGateDecision.evidence_quotes),
            JSON.stringify(persistedGateDecision.workability_facts),
            preferenceContext.contextId ? ctx.userId : null,
            preferenceContext.contextId,
          ]
        );

        if (preview) {
          const { rows: [after] } = await client.query<{ state: string | null; outcome: string | null; eligibility: string | null }>(
            `SELECT COALESCE(processing_state, processing_status) AS state, recommendation_outcome AS outcome,
                    recommendation_eligibility AS eligibility
               FROM canonical_jobs WHERE workspace_id = $1 AND id = $2`,
            [ctx.workspaceId, job.id],
          );
          await rollbackJob();
          preview({
            canonicalJobId: job.id,
            status: gateResult.status,
            rejectionCodes: gateResult.rejection_codes,
            workModeFetchSkipped,
            processingState: after?.state ?? null,
            recommendationOutcome: after?.outcome ?? null,
            recommendationEligibility: after?.eligibility ?? null,
          });
        } else {
          await client.query("COMMIT");
        }
        if (stampOnly) stampedCount++;

        const codeStr = gateResult.rejection_codes.length ? ` [${gateResult.rejection_codes.join(", ")}]` : "";
        // Job ids only: Actions logs are public, so employer names and titles are not logged.
        console.log(`-> ${preview ? "[preview] " : ""}job ${job.id} : ${gateResult.status}${codeStr}`);
      } catch (err) {
        await rollbackJob();
        errorCount++;
        console.error(`❌ Failed to gate job ${job.id}: ${publicErrorSummary(err, "pipeline")}`);
      }
    }
  } finally {
    if (preview) await client.query("ROLLBACK");
    if (ownsClient && typeof client.release === 'function') {
      client.release();
    }
  }

  console.log(
    `Hard Gates complete. Passed: ${passedCount}, Hard Rejected: ${rejectedCount}, Needs Verification: ${needsVerificationCount}, Errors: ${errorCount}`
  );
  return {
    passed: passedCount,
    hardRejected: rejectedCount,
    needsVerification: needsVerificationCount,
    errors: errorCount,
    stamped: stampedCount,
  };
}

/**
 * Gate-owned write for "the posting or feed contradicts a known work fact": the job is flagged NEEDS_VERIFICATION, with the
 * evidence stored. It is not a re-gate and never a rejection.
 *
 *  - Writes canonical_jobs (gate_decision, rejection_reason, gate_evidence_quotes, workability_facts) and the same immutable
 *    gate_decisions audit row the gate itself writes, so verificationQuestionService finds the question from the codes and
 *    quotes, exactly as for a gate NEEDS_VERIFICATION.
 *  - Idempotent: the same code with the same quote on the current gate decision is reported as ALREADY_FLAGGED.
 *  - No-op for a hard-rejected, manually removed, archived or never-gated (RAW_STAGED) job, and for a job without a job version.
 *  - A job already past matching keeps its processing state: QUEUED_FOR_AI, EVALUATING, AI_EVALUATED, EVALUATED, DEFERRED_BUDGET
 *    and NEEDS_MANUAL_REVIEW are not moved (an in-flight or finished evaluation is not disturbed); gate_decision and the audit
 *    row carry the flag and the decider treats the job as NEEDS_VERIFICATION. Earlier states move to NEEDS_VERIFICATION.
 *  - A later normal re-gate writes its own result; the flag is replaced only when the gate itself no longer needs verification.
 *
 * The caller owns the transaction: the row lock (FOR UPDATE) and the two writes (canonical_jobs, gate_decisions) must commit together.
 * The availability recheck calls this inside its own transaction.
 */
type Queryable = Pick<pg.PoolClient, "query">;

export const FLAGGABLE_REASON_CODES = ["GATE_UNKNOWN_WORK_MODE", "NEEDS_VERIFICATION_LOCATION_DETAIL"] as const;
export type FlagReasonCode = (typeof FLAGGABLE_REASON_CODES)[number];

export interface FlagNeedsVerificationInput {
  workspaceId: string;
  jobId: string;
  reasonCode: FlagReasonCode;
  evidence: {
    /** The posting or feed words that contradict the known fact. Required: the question shows it. */
    quote: string;
    /** Where the contradiction was read (for example RECHECK_AVAILABILITY). */
    source?: string;
    /** Structured facts recorded with the conflict (known value, value seen now). */
    facts?: Record<string, unknown>;
  };
}

export type FlagNeedsVerificationResult =
  | { applied: true; stateKept: boolean; gateDecisionId: string }
  | { applied: false; reason: "NOT_FOUND" | "ARCHIVED" | "HARD_REJECTED" | "MANUALLY_REMOVED" | "RAW_STAGED" | "NO_JOB_VERSION" | "ALREADY_FLAGGED" };

/** States past matching: the flag is recorded but the processing state is left alone. */
const STATES_KEPT = new Set(["QUEUED_FOR_AI", "EVALUATING", "RETRY_WAIT", "AI_EVALUATED", "EVALUATED", "DEFERRED_BUDGET", "NEEDS_MANUAL_REVIEW"]);

function uniqueStrings(values: readonly unknown[]): string[] {
  return [...new Set(values.filter((value): value is string => typeof value === "string" && value.trim() !== ""))];
}

export async function flagNeedsVerification(
  client: Queryable,
  input: FlagNeedsVerificationInput,
): Promise<FlagNeedsVerificationResult> {
  if (!FLAGGABLE_REASON_CODES.includes(input.reasonCode)) {
    throw new Error(`flagNeedsVerification: ${String(input.reasonCode)} is not a flaggable reason code.`);
  }
  const quote = input.evidence.quote.trim();
  if (!quote) throw new Error("flagNeedsVerification: evidence.quote is required.");

  const { rows } = await client.query<{
    archived_at: string | null;
    gate_decision: string | null;
    state: string | null;
    latest_job_version_id: string | null;
    workability_facts: Record<string, unknown> | null;
    gate_evidence_quotes: unknown;
  }>(
    `SELECT archived_at, gate_decision, COALESCE(processing_state, processing_status) AS state,
            latest_job_version_id, workability_facts, gate_evidence_quotes
       FROM canonical_jobs
      WHERE workspace_id = $1 AND id = $2
      FOR UPDATE`,
    [input.workspaceId, input.jobId],
  );
  const job = rows[0];
  if (!job) return { applied: false, reason: "NOT_FOUND" };
  if (job.archived_at) return { applied: false, reason: "ARCHIVED" };
  if (job.gate_decision === "HARD_REJECT" || job.state === "HARD_REJECTED") return { applied: false, reason: "HARD_REJECTED" };
  if (job.state === "MANUALLY_REMOVED") return { applied: false, reason: "MANUALLY_REMOVED" };
  if (job.state === "RAW_STAGED" || job.gate_decision === null) return { applied: false, reason: "RAW_STAGED" };
  if (!job.latest_job_version_id) return { applied: false, reason: "NO_JOB_VERSION" };

  const previous = (await client.query<{
    decision: string;
    rejection_codes: unknown;
    evidence_quotes: unknown;
    workability_policy_hash: string | null;
  }>(
    `SELECT decision, rejection_codes, evidence_quotes, workability_policy_hash
       FROM gate_decisions
      WHERE workspace_id = $1 AND canonical_job_id = $2 AND job_version_id = $3
      ORDER BY created_at DESC, id DESC
      LIMIT 1`,
    [input.workspaceId, input.jobId, job.latest_job_version_id],
  )).rows[0];

  const previousCodes = Array.isArray(previous?.rejection_codes) ? uniqueStrings(previous.rejection_codes) : [];
  const previousQuotes = Array.isArray(previous?.evidence_quotes) ? uniqueStrings(previous.evidence_quotes) : [];
  if (previous?.decision === "NEEDS_VERIFICATION" && previousCodes.includes(input.reasonCode) && previousQuotes.includes(quote)) {
    return { applied: false, reason: "ALREADY_FLAGGED" };
  }

  const codes = uniqueStrings([...(previous?.decision === "NEEDS_VERIFICATION" ? previousCodes : []), input.reasonCode, "NEEDS_VERIFICATION"]);
  const currentQuotes = Array.isArray(job.gate_evidence_quotes) ? uniqueStrings(job.gate_evidence_quotes) : [];
  const quotes = uniqueStrings([...currentQuotes, quote]);
  const facts = {
    ...(job.workability_facts ?? {}),
    facts_conflict: {
      reason_code: input.reasonCode,
      source: input.evidence.source ?? null,
      facts: input.evidence.facts ?? null,
      recorded_at: new Date().toISOString(),
    },
  };
  const stateKept = job.state !== null && STATES_KEPT.has(job.state);

  await client.query(
    `UPDATE canonical_jobs
        SET gate_decision = 'NEEDS_VERIFICATION',
            rejection_reason = $3,
            gate_evidence_quotes = $4::jsonb,
            workability_facts = $5::jsonb,
            processing_state = CASE WHEN $6::boolean THEN processing_state ELSE 'NEEDS_VERIFICATION' END,
            processing_status = CASE WHEN $6::boolean THEN processing_status ELSE 'NEEDS_VERIFICATION' END,
            updated_at = NOW()
      WHERE workspace_id = $1 AND id = $2 AND archived_at IS NULL`,
    [input.workspaceId, input.jobId, codes.join(", "), JSON.stringify(quotes), JSON.stringify(facts), stateKept],
  );
  // The same policy identity a gate run records: the workability policy hash in force and the preference context it used.
  const flagContext = await resolveWorkspaceContext(client as any);
  if (flagContext.workspaceId !== input.workspaceId) throw new Error("flagNeedsVerification: the workspace does not match the resolved workspace context.");
  const flagPreferences = await resolveWorkspacePreferenceContext(client as pg.PoolClient, flagContext, STAGE_PREFERENCE_DOMAINS.gate);
  const flagPolicy = await resolveEffectiveWorkabilityPolicy(client as any, { context: flagContext, stage3: flagPreferences.stage3 ?? {} });
  const envelope = PersistedGateDecisionSchema.parse({
    schema_version: SCHEMA_VERSION,
    canonical_job_id: input.jobId,
    job_version_id: job.latest_job_version_id,
    pipeline_run_id: crypto.randomUUID(),
    gate_version: GATE_VERSION,
    workability_policy_hash: flagPolicy.policyHash,
    status: "NEEDS_VERIFICATION",
    rejection_codes: codes,
    evidence_quotes: quotes,
    workability_facts: facts,
    evaluated_at: new Date().toISOString(),
  });
  // created_at = clock_timestamp(): within one transaction NOW() is constant, so a flag and a gate row written together would tie
  // and order by random id; the latest-decision readers order by created_at DESC.
  const audit = await client.query<{ id: string }>(
    `INSERT INTO gate_decisions (
       workspace_id, canonical_job_id, job_version_id, pipeline_run_id, gate_version, workability_policy_hash,
       decision, rejection_codes, evidence_quotes, workability_facts, preference_user_id, preference_context_id, created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, 'NEEDS_VERIFICATION', $7::jsonb, $8::jsonb, $9::jsonb, $10, $11, clock_timestamp())
     RETURNING id`,
    [
      input.workspaceId,
      envelope.canonical_job_id,
      envelope.job_version_id,
      envelope.pipeline_run_id,
      envelope.gate_version,
      envelope.workability_policy_hash,
      JSON.stringify(envelope.rejection_codes),
      JSON.stringify(envelope.evidence_quotes),
      JSON.stringify(envelope.workability_facts),
      flagPreferences.contextId ? flagContext.userId : null,
      flagPreferences.contextId,
    ],
  );
  return { applied: true, stateKept, gateDecisionId: audit.rows[0]!.id };
}
