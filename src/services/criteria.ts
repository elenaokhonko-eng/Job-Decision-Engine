import crypto from "crypto";
import { RawJob } from "../db/db.ts";
import { normalizeWorkMode } from "../pipeline/workModeNormalizer.js";
import { neutralizeWorkplacePerkPhrases } from "../pipeline/workplacePerkPhrases.js";
import { readOfficeDayWords } from "../pipeline/officeDayWords.js";
import { findOfficeFirstDays } from "../pipeline/officeFirstDays.js";
import { findExplicitOnsiteStatement, findOnsiteDayCount, hasOnsiteWorkModeValue, isSingaporeLocatedJob, withoutNonOfferedWorkModes } from "../pipeline/onsiteStatements.js";
import { findPostingLocationLine, isUnknownJobLocation } from "../pipeline/postingLocationLine.js";
import { findExplicitSalesDuty } from "../pipeline/customerFacingDuties.js";
import { isOccurrenceNegated } from "../requirements/clauseAnalysis.js";

export { normalizeWorkMode };
import {
  applyVerificationAnswerOverrides,
  evaluateWorkerTerritoryRequirements,
  extractExplicitWorkerTerritoryRequirements,
  extractTerritories,
  normalizeTerritories,
  splitWorkabilityClauses,
  isTerritoryAuthorized,
  isUnitedStatesOnlyLocation,
  isVerificationAnswerProvided,
  postingOpensRemoteBeyondUnitedStates,
  loadWorkabilityPolicy,
  VERIFICATION_ANSWER_KEYS,
  type VerificationAnswerContext,
  type WorkabilityPolicy,
} from "../pipeline/workabilityPolicy.js";
import { findOnsiteException, type OnsiteException } from "../pipeline/onsiteExceptions.js";
import {
  GATE_JOB_LOCATION_MISMATCH,
  GATE_ON_CALL_REQUIRED,
  GATE_SHIFT_WORK_REQUIRED,
  GATE_TRAVEL_ABOVE_LIMIT,
  travelAboveLimitEvidence,
} from "../pipeline/gateReasonCodes.js";
import { stripHtmlToText } from "../security/sanitize.js";
import type { TargetLaneKey } from "../policy/laneIntentContracts.js";

/**
 * Custom weights and criteria configuration file for the Job Decision Engine.
 * This is designed for easy open-source customization.
 * Forkers can simply edit this file to match their own profile and priorities.
 */

// ====================================================================
// NEW: HARD GATES EVALUATION (2-AXIS PREQUALIFICATION)
// ====================================================================

export interface GateEvaluationResult {
  passed: boolean;
  needsVerification: boolean;
  rejectionReason?: string;
  reasonCode?: string;
  axis1FunctionPassed: boolean;
  axis2DomainPassed: boolean;
}

// 1. Deterministic Global Title Exclusions (Applied to ALL lanes)
export const GLOBAL_TITLE_EXCLUSIONS: RegExp[] = [
  /\b(human resources?|hr|recruiter|talent acquisition|people operations?|people partner)\b/i,
  /\b(executive assistant|office manager|receptionist|admin assistant|administrative assistant)\b/i,
  // Legal practice and counsel titles stay excluded; legal-technology titles ("Legal
  // Engineer", "Legal Innovation Technologist") do not match. "Attorney-General" is an
  // agency name ("Software Engineer, Attorney-General's Office"), not a lawyer title.
  /\b(counsel|attorney(?![\s-]general)|lawyer|m&a|paralegal|contracts? manager)\b/i,
  /\b(sales\s+(?:manager|representative|rep|director|lead)|account executive|business development representative|bdr|sdr|(?<!technical\s+)account manager|customer\s+(?:success|support|service))\b/i,
  /\b(marketing manager|social media|content writer|pr manager|brand manager)\b/i,
  /\b(quality assurance coordinator|manual tester|qa tester)\b/i,
  /\b(brain researcher|neuroscientist|wet lab)\b/i,
  /\b(postdoctoral\s+(?:fellow|researcher|associate)|postdoc)\b(?!.*?\b(ai|ml|machine\s+learning|artificial\s+intelligence|data|computing|computer\s+science|nlp|robotics|computational)\b)/i,
  /\b(adjunct\s+professor|tenure\s+track|assistant\s+professor|associate\s+professor)\b/i,
  /\b(store\s+manager|cashier|retail\s+associate)\b/i,
  // Data infrastructure is out of scope; data platform, analytics and pipeline titles stay in.
  /\bdata\s+infra(?:structure)?\b/i,
];

// 1b. Non-target title families that can pass on description keywords alone (a designer or
// accountant posting that mentions SQL): customer success, accountant, payroll, support specialist,
// graphic/UX designer. A title match is a hard reject as NON_TARGET_ROLE_FAMILY +
// GATE_OUT_OF_SCOPE_DOMAIN, like the other role-family exclusions. Since 2026-11 the generic
// technical-function check (Axis 1) is not a gate. Product designers are not listed.
export const NON_TECHNICAL_FUNCTION_TITLES: RegExp[] = [
  /\bcustomer success\b/i,
  /\b(?:general ledger |gl )?accountants?\b/i,
  /\bpayroll (?:operations|specialists?|administrators?|coordinators?|officers?|managers?|leads?|associates?|analysts?|accountants?)\b/i,
  /\bsupport specialists?\b/i,
  /\b(?:graphic|visual|ux|ui|brand|motion)(?:\s*[/&,]\s*(?:graphic|visual|ux|ui|brand|motion))*\s+designers?\b/i,
  // Owner policy (2026-11-22, blind review): the owner rejects these families outright.
  // Hands-on infrastructure, DevOps/SRE and security roles. Program, project, risk, governance,
  // compliance, audit and policy titles are not infrastructure roles ("Lead TPM, Infrastructure
  // Platforms", "Tech & Cyber Risk Management"). "Platform/Cloud Infrastructure Architect" stay allowed.
  /^(?!.*\b(?:program|programme|project|risk|governance|compliance|audit|policy)\b).*\b(?:devops|dev ops|site reliability|sre|infrastructure\s+(?:engineers?|engineering|security|operations)|network\s+(?:engineers?|security)|systems?\s+administrators?|sysadmin|reliability engineers?|(?:application |product |cloud |information |it |cyber)?security\s+(?:engineers?|engineering|architects?|operations|analysts?))\b/i,
  // Support engineering (ticket-based customer or technical support).
  // "Support Engineer, Data Platform" (a data platform role) stays allowed.
  /\b(?:(?:technical|cloud|application|it|desktop|production|customer|software|product|linux|database|network)\s+support\s+(?:engineers?|analysts?|technicians?)|support\s+engineers?(?!\s*[,\-–(]\s*(?:data|ml|ai|machine learning)\b)|help\s?desk)\b/i,
  // Testing and QA roles.
  /\b(?:qa|quality\s+assurance|sdet|(?:test|testing)\s+(?:engineers?|analysts?|automation)|software\s+(?:development\s+)?engineers?\s+in\s+test|kernel\s+test)\b/i,
  // Industrial and physical engineering domains.
  /\b(?:(?:mechanical|civil|chemical|structural|aerospace|automotive|manufacturing|electrical|hardware)\s+(?:\w+\s+)?(?:engineers?|engineering|designers?)|crashworthiness|crash\s+(?:safety|simulation|analysis))\b/i,
];
const PHYSICAL_ENGINEERING_TITLE = NON_TECHNICAL_FUNCTION_TITLES[NON_TECHNICAL_FUNCTION_TITLES.length - 1];

// gate-2026-11.9: the family rule judges the main role of a title, not any word in it.
/** A role the title names in its own right, so a family word after it is a secondary mention. */
// The role word names a person, so a department ("Product Engineering") is not a role; a data centre is infrastructure.
const DISTINCT_MAIN_ROLE = /\b(?:ai|ml|llm|machine\s+learning|artificial\s+intelligence|data(?!\s+cent(?:er|re)s?\b)|full[\s-]?stack|back[\s-]?end|front[\s-]?end|product|applications?|analytics|research|quant(?:itative)?)\b[\w\s&\/+.-]{0,30}?\b(?:engineer|developer|scientist|architect|analyst|manager|lead|researcher)\b/i;
/** Families that reject wherever the title names them, a distinct leading role or not (owner decision). */
const NEVER_SECONDARY_FAMILY = /\b(?:customer success|systems?\s+administrators?|sysadmin)\b/i;
/** Punctuation that starts a qualifier. A hyphen splits only when spaced ("full-stack" stays whole). */
const TITLE_QUALIFIER_BREAK = /\s+-\s*|\s*-\s+|\s*[–—|(,:[]\s*/;
/** A second role joined after a complete first role: "AI Engineer & DevOps Lead". */
const SECOND_ROLE_AFTER = /^(.*?\b(?:engineer|developer|scientist|architect|analyst|manager|lead|researcher))\s*(?:&|\/|\+|\band\b)/i;

/** The leading role of a title, before any qualifier or second role. */
function mainRoleOfTitle(title: string): string {
  const head = title.split(TITLE_QUALIFIER_BREAK)[0] ?? title;
  return head.match(SECOND_ROLE_AFTER)?.[1] ?? head;
}

/** The matched non-technical function title phrase, or null. */
export function nonTechnicalFunctionTitle(title: string): string | null {
  const text = String(title || "");
  const mainRole = mainRoleOfTitle(text);
  // A generic head ("Senior Engineer - DevOps", "AVP, Site Reliability Engineer") is judged by the whole title.
  // Industrial and physical engineering names the domain of the work, so it rejects wherever it appears.
  const hasDistinctMainRole = DISTINCT_MAIN_ROLE.test(mainRole);
  for (const pattern of NON_TECHNICAL_FUNCTION_TITLES) {
    const match = text.match(pattern);
    if (!match) continue;
    if (hasDistinctMainRole && pattern !== PHYSICAL_ENGINEERING_TITLE && !pattern.test(mainRole) && !NEVER_SECONDARY_FAMILY.test(text)) continue;
    return match[0];
  }
  return null;
}

// 1c. Owner policy (gate-2026-11.5): a pre-sales title ("Presales Solutions Architect",
// "Solutions Engineer (Pre-Sales)") is GATE_HIGH_INTERACTION for any title, whatever the
// description says and whatever the external-client policy allows.
// gate-2026-11.7: sales-engineer titles ("Sales Engineer", "Senior Sales Engineer", "Sales Engineering Lead") are the same role
// and keep rejecting as titles; before, only the bare "sales engineering" keyword in the description (removed in 11.7) did.
// "Solutions Engineer" and "Solution Architect" are not matched.
const PRESALES_TITLE = /\b(?:pre[\s‐‑-]?sales?|sales[\s‐‑-]+engineer(?:s|ing)?)\b/i;

/** The matched pre-sales title phrase, or null. */
export function presalesTitle(title: string): string | null {
  return String(title || "").match(PRESALES_TITLE)?.[0] ?? null;
}

// 1d. Owner policy (2026-11-19): forward-deployed roles are customer-facing every day, in effect a
// sales-adjacent job, so they are GATE_HIGH_INTERACTION for any title. "Deployed Architect" and
// "Deployed Engineer" (professional-services titles for the same work) are included; "deployed" in
// other positions ("cloud-deployed systems engineer") is not.
const FORWARD_DEPLOYED_TITLE = /\b(?:fde|forward[\s‐‑-]?deployed|deployed\s+(?:software\s+)?(?:engineer(?:ing)?|architect|specialist|lead|manager|director))\b/i;

/** The matched forward-deployed title phrase, or null. */
export function forwardDeployedTitle(title: string): string | null {
  return String(title || "").match(FORWARD_DEPLOYED_TITLE)?.[0] ?? null;
}

// 2. Axis 1: Target Technical Functions (Must pass)
export const TECHNICAL_FUNCTION_KEYWORDS: RegExp[] = [
  /\b(software engineer|data engineer|ml engineer|machine learning engineer|ai engineer)\b/i,
  /\b(full[\s-]stack|backend engineer|distributed systems|platform engineer|cloud engineer)\b/i,
  /\b(research engineer|quantitative developer|quant engineer|system architect|ai architect|solution architect|solutions architect)\b/i,
  /\b(engineering|technology|technical|software|data|analytics?|ai|ml|digital|transformation|scientific)\s+(program|programme|project|product|portfolio|delivery|transformation)?\s*(manager|director|lead|head|officer|vp|vice president|owner)\b/i,
  /\b(manager|director|lead|head|officer|vp|vice president)\s+of\s+(engineering|technology|software|data|analytics?|ai|ml|platform|cloud|systems?|digital|transformation|research|science)\b/i,
  /\b(software development|software delivery|application development|data science|data platform|data architecture|data analytics|technology transformation|digital transformation|data transformation|technical delivery|engineering delivery|engineering program|technical roadmap|product development|systems design|release management|cloud platform|platform engineering|software development lifecycle|sdlc)\b/i,
  /\b(python|typescript|go|c\+\+|rust|sql|postgres|fastapi|docker|kubernetes)\b/i,
  /\b(applied scientist|research scientist|research associate|research fellow|applied researcher|bioinformatics|computational biolog(y|ist)|genomics?|biotech|drug discovery)\b/i,
  /\b(regtech|legaltech|compliance automation|contract analytics|knowledge engineer(ing)?|llm|agents?|rag|nlp|foundation models?|data pipeline)\b/i,
];

const DATA_DOMAIN_ROLE_TITLE = /\b(?:data governance|reference data|master data|knowledge graph|ontolog(?:y|ies)|data product)\b/i;
const TECHNICAL_DATA_ASSET = /\b(?:reference data|master data|metadata|knowledge graph|ontolog(?:y|ies)|taxonomy|data lineage|data quality|data model|data platform|data architecture|data pipeline|market data|data catalog|data contracts?|data controls|data standards|data schema|data integration|data warehouse|lakehouse|analytics platform|application programming interface|\bapi\b)\b/i;
const TECHNICAL_OWNERSHIP_ACTION = /\b(?:own(?:s|ed|ing|ership)?|design(?:s|ed|ing)?|architect(?:s|ed|ing)?|build(?:s|ing|built)?|implement(?:s|ed|ing|ation)?|develop(?:s|ed|ing)?|maintain(?:s|ed|ing)?|govern(?:s|ed|ing|ance)?|define(?:s|d|ing)?|lead(?:s|ing)?|deliver(?:s|ed|ing)?|manage(?:s|d|ment|ing)?|oversee|steward(?:s|ship|ing)?|establish(?:es|ed|ing)?|set(?:s|ting)?|accountable for|responsible for)\b/i;
const PRODUCT_TECHNICAL_ACTION = /\b(?:experiment(?:s|ed|ing)?|prototype(?:s|d|ing)?|evaluat(?:e|es|ed|ing)|integrat(?:e|es|ed|ing)|design(?:s|ed|ing)?|build(?:s|ing|built)?|develop(?:s|ed|ing)?|implement(?:s|ed|ing|ation)?|deploy(?:s|ed|ing|ment)?|test(?:s|ed|ing)?|validat(?:e|es|ed|ing)|benchmark(?:s|ed|ing)?|fine[- ]tun(?:e|es|ed|ing)|train(?:s|ed|ing)?|optimiz(?:e|es|ed|ing)|improv(?:e|es|ed|ing)|monitor(?:s|ed|ing)?|engineer(?:s|ed|ing)?|configure(?:s|d|ing)?|code(?:s|d|ing)?)\b/i;
// Require evidence about implementation or measurable technical behavior. Generic
// AI/ML, model/API mentions, and market research alone do not establish ownership.
const PRODUCT_TECHNICAL_ASSET = /\b(?:api integrations?|inference|latency|model performance|model reliability|training data|data pipelines?|software code|technical architecture)\b/i;

function hasProductTechnicalDutyEvidence(text: string): boolean {
  return String(text || "")
    .split(/(?<=[.!?])\s+|[\n;•]+/)
    .some((sentence) => hasNonNegatedMatch(PRODUCT_TECHNICAL_ACTION, sentence)
      && hasNonNegatedMatch(PRODUCT_TECHNICAL_ASSET, sentence));
}

function hasNearbyNonNegatedActionAssetPair(action: RegExp, asset: RegExp, sentence: string): boolean {
  const findMatches = (pattern: RegExp): Array<{ start: number; end: number }> => {
    const globalPattern = new RegExp(pattern.source, `${pattern.flags.replace(/[gy]/g, "")}g`);
    const matches: Array<{ start: number; end: number }> = [];
    for (const match of sentence.matchAll(globalPattern)) {
      if (match.index === undefined) continue;
      const prefix = sentence.slice(0, match.index);
      const coordinatedNegation = /(?:^|[\s,;:(])(?:no|not|never|without|zero|doesn't|does\s+not|don't|do\s+not|won't|will\s+not|isn't|is\s+not|aren't|are\s+not)(?:\s+[\w'-]+){0,8}\s*$/i.test(prefix);
      if (!coordinatedNegation && !isOccurrenceNegated(sentence, match.index, match[0].length)) {
        matches.push({ start: match.index, end: match.index + match[0].length });
      }
    }
    return matches;
  };
  const actionMatches = findMatches(action);
  const assetMatches = findMatches(asset);
  const allowedGapWords = new Set([
    "a", "an", "the", "and", "new", "modern", "scalable", "secure", "reliable",
    "high-performance", "highly", "technical", "custom", "enterprise", "production", "robust", "innovative",
  ]);
  return actionMatches.some((actionMatch) => assetMatches.some((assetMatch) => {
    if (assetMatch.start < actionMatch.end) return false;
    const gap = sentence.slice(actionMatch.end, assetMatch.start);
    const interveningWords = gap.trim()
      ? gap.trim().split(/\s+/).map((word) => word.replace(/^[^\w-]+|[^\w-]+$/g, "").toLowerCase())
      : [];
    return interveningWords.length <= 3 && interveningWords.every((word) => allowedGapWords.has(word));
  }));
}

function hasTechnicalArchitectureDutyEvidence(text: string): boolean {
  const implementationAction = /\b(?:build(?:s|ing|built)?|implement(?:s|ed|ing|ation)?|deploy(?:s|ed|ing|ment)?|integrat(?:e|es|ed|ing)|prototype(?:s|d|ing)?|test(?:s|ed|ing)?|configure(?:s|d|ing)?|code(?:s|d|ing)?|engineer(?:s|ed|ing)?|deliver(?:s|ed|ing)?)\b/i;
  const implementationAsset = /\b(?:llms?|large language models?|(?:ai|ml|machine learning|foundation) models?|apis?|software systems?|applications?|software code|data platforms?|data pipelines?|cloud systems?|technical solutions?|ai systems?|ml systems?|infrastructure|technical architecture|solution architecture)\b/i;
  const designAction = /\b(?:design(?:s|ed|ing)?|develop(?:s|ed|ing)?|architect(?:s|ed|ing)?)\b/i;
  const commercialMessagingPhrases = [
    /\b(?:go[- ]to[- ]market|market research|customer demand|customer\s+(?:enablement|onboarding|education|success|training)|sales\s+(?:presentations?|messaging)|(?:value\s+propositions?|buyer\s+messaging))\b/i,
    /\b(?:pitch|sales|marketing|customer|product|solution)\s+(?:materials?|decks?|collateral|content|copy|brochures?|one[- ]pagers?|sell sheets?|battlecards?|whitepapers?)\b/i,
    /\b(?:customer|client|sales)\s+(?:case\s+studies|success\s+stories|testimonials?)\b/i,
    /\b(?:faqs?|support articles?|help articles?|customer guides?|user guides?|tutorials?|walkthroughs?|knowledge base articles?)\b/i,
    /\b(?:roi|return on investment|business case|commercial case)(?:\s+(?:analysis|analyses|assessment|model|models|proposal|proposals))?\b/i,
    /\b(?:business|operating|commercial|pricing|licensing|subscription|revenue|monetization)\s+models?\b/i,
    /\bunit[- ]economics\b/i,
    /\b(?:deliver|provide|conduct|lead|run|teach|train|facilitate)\s+(?:technical\s+)?(?:customer\s+)?(?:training|education|enablement|onboarding)\b/i,
    /\b(?:deliver|provide|conduct|lead|run|host|facilitate)\s+(?:(?:technical|customer|product|solution)\s+)*(?:llms?\s+)?(?:product\s+)?(?:demos?|demonstrations?|workshops?)\b/i,
    /\b(?:design|develop|create|write|build)\s+(?:(?:technical|customer|product|solution|sales)\s+)*(?:llms?\s+)?(?:product\s+)?(?:demo(?:nstration)?\s+scripts?|demo(?:nstration)?\s+materials?|presentation\s+(?:materials?|decks?)|sales\s+decks?)\b/i,
    /\b(?:onboarding|enablement|training|education)\s+(?:materials|content|campaigns?|program(?:me)?s?|curricul(?:um|a)|courses?|coursework|guides?|documentation)\b/i,
    /\b(?:customer\s+)?adoption\s+(?:program(?:me)?s?|initiatives?|campaigns?|workstreams?|frameworks?|methodologies|blueprints?|architectures?|strategy|plan|roadmap|playbook)\b/i,
    /\b(?:market|customer adoption|market entry|launch|product|business|commercial)\s+(?:strategy|plan|roadmap|playbook)|\b(?:strategy|plan|roadmap|playbook|positioning)\b/i,
  ];
  const handsOnImplementationAction = /\b(?:implement(?:s|ed|ing|ation)?|deploy(?:s|ed|ing|ment)?|integrat(?:e|es|ed|ing)|prototype(?:s|d|ing)?|test(?:s|ed|ing)?|configure(?:s|d|ing)?|code(?:s|d|ing)?|engineer(?:s|ed|ing)?)\b/i;
  // Broad technical nouns such as "AI systems" are insufficient when paired
  // with design/develop, which can describe go-to-market or product strategy.
  const designAsset = /\b(?:llms?|large language models?|(?:ai|ml|machine learning|foundation) models?|api integrations?|software systems?|applications?|software code|data platforms?|data pipelines?|cloud systems?|infrastructure|technical architecture|solution architecture)\b/i;
  return String(text || "")
    .split(/(?<=[.!?])\s+|[\n;•]+/)
    .some((sentence) => {
      const hasTechnicalHandsOnPair = hasNearbyNonNegatedActionAssetPair(
        handsOnImplementationAction, implementationAsset, sentence,
      );
      const strategyOnly = commercialMessagingPhrases.some((phrase) => hasNonNegatedMatch(phrase, sentence))
        && !hasTechnicalHandsOnPair;
      if (strategyOnly) return false;
      return hasNearbyNonNegatedActionAssetPair(implementationAction, implementationAsset, sentence)
        || hasNearbyNonNegatedActionAssetPair(designAction, designAsset, sentence);
    });
}

function maximumMatchedPercentage(text: string, patterns: RegExp[]): { percentage: number; evidence: string } | null {
  let result: { percentage: number; evidence: string } | null = null;
  for (const pattern of patterns) {
    const globalPattern = new RegExp(pattern.source, `${pattern.flags.replace(/[gy]/g, "")}g`);
    for (const match of text.matchAll(globalPattern)) {
      const percentage = Number(match[1]);
      if (!Number.isFinite(percentage)) continue;
      if (!result || percentage > result.percentage) {
        result = { percentage, evidence: match[0] };
      }
    }
  }
  return result;
}

function hasTechnicalDataOwnershipEvidence(text: string): boolean {
  return String(text || "").toLowerCase()
    .split(/(?<=[.!?])\s+|[\n;•]+/)
    .some((sentence) => hasNonNegatedMatch(TECHNICAL_OWNERSHIP_ACTION, sentence)
      && hasNonNegatedMatch(TECHNICAL_DATA_ASSET, sentence));
}

function hasNonNegatedMatch(pattern: RegExp, text: string): boolean {
  const globalPattern = new RegExp(pattern.source, `${pattern.flags.replace(/g/g, "")}g`);
  for (const match of text.matchAll(globalPattern)) {
    if (match.index === undefined) continue;
    const prefix = text.slice(0, match.index);
    const coordinatedNegation = /(?:^|[\s,;:(])(?:no|not|never|without|zero|doesn't|does\s+not|don't|do\s+not|won't|will\s+not|isn't|is\s+not|aren't|are\s+not)(?:\s+[\w'-]+){0,8}\s*$/i.test(prefix);
    if (!coordinatedNegation && !isOccurrenceNegated(text, match.index, match[0].length)) return true;
  }
  return false;
}

/**
 * Unified Technical Role Recognition (Axis 1)
 */
export function isTechnicalRole(title: string, description: string): { isTechnical: boolean; hasBuildingEvidence: boolean; reason?: string } {
  const t = (title || "").toLowerCase();
  const d = (description || "").toLowerCase();
  const dataDomainRole = DATA_DOMAIN_ROLE_TITLE.test(t);
  const technicalDataOwnership = hasTechnicalDataOwnershipEvidence(description || "");
  const dataProductLeadershipTitle =
    /\bdata[-\s]+product\s+(?:owner|lead)\b/i.test(t)
    || (/\b(?:technical|technology)\s+product\s+(?:owner|lead)\b/i.test(t) && /\bdata\b/i.test(t))
    || (/\bproduct\s+(?:owner|lead)\b/i.test(t) && /\bdata\b/i.test(t));
  const isProductLeadershipTitle = /\bproduct\s+(?:manager|owner|lead|director)\b/i.test(t);
  const technicalProductLeadershipTitle = /\b(?:technical|technology)\s+product\s+(?:manager|owner|lead|director|head)\b/i.test(t);
  const productTitleEvidence = isProductLeadershipTitle
    ? d.replace(/\b(?:ai|ml|genai|machine learning|generative ai)\s+product\s+(?:manager|owner|lead|director)\b/gi, " ")
    : d;

  // Lane-aware technical title families, including technical leadership and delivery roles.
  const isTechnicalTitle = !isProductLeadershipTitle && /\b(engineer|engineering|developer|architect|data scientist|data analyst|analytics engineer|business intelligence|machine learning|applied scientist|research scientist|research associate|research fellow|applied researcher|scientist|quantitative researcher|quant researcher|quant developer|quantitative developer|quantitative engineer|ai researcher|software engineer|data engineer|ml platform|systems engineer|systems analyst|programmer|statistician|bioinformatician|bioinformatics scientist|bioinformatics|computational biolog(y|ist)|scientific ml|legal ai|regtech|compliance automation|contract analytics|knowledge engineer(ing)?|test automation|automation engineer|qa automation|technical consultant|technology consultant|solutions? consultant|ai consultant|data consultant)\b/i.test(t);
  const requiresTechnicalDataOwnership = dataDomainRole || dataProductLeadershipTitle;
  const hasTechnicalLeadershipTitle = !isProductLeadershipTitle && !dataDomainRole
    && /\b(manager|director|lead|head|officer|vp|vice president)\b/i.test(t)
    && /\b(engineer(?:ing)?|technology|technical|software|data|analytics?|ai|ml|machine learning|platform|cloud|systems?|digital|transformation|research|scientific|science)\b/i.test(t);
  const hasTechnicalProgramTitle = !isProductLeadershipTitle && !dataDomainRole
    && /\b(technical|technology|engineering|software|data|ai|ml|digital|transformation)\s+(program|programme|project|product|portfolio|delivery|transformation)\s+(manager|director|lead|head|officer|vp|vice president|owner)\b/i.test(t);

  // Technical building / engineering / data / modeling keywords
  const buildingKeywords = [
    "python", "typescript", "javascript", "go", "golang", "c++", "rust", "sql", "postgres",
    "pytorch", "tensorflow", "scikit-learn", "keras", "jax", "pandas", "numpy", "spark",
    "fastapi", "docker", "kubernetes", "aws", "gcp", "azure", "distributed systems",
    "data pipeline", "etl", "data warehouse", "data lake", "lakehouse", "data science", "data platform", "data architecture", "data analytics",
    "model training", "fine-tuning", "rag", "agents", "agentic", "llm", "nlp", "prompt engineering",
    "bioinformatics", "genomics", "cheminformatics", "computational biology", "drug discovery",
    "regtech", "legaltech", "compliance automation", "contract analytics", "document intelligence",
    "time-series", "portfolio analytics", "algorithmic trading", "market microstructure",
    "architecture", "software engineering", "software development", "software delivery", "application development", "technology transformation", "digital transformation", "data transformation", "technical delivery", "engineering delivery", "engineering program", "technical roadmap", "product development", "systems design", "release management", "cloud platform", "platform engineering", "software development lifecycle", "sdlc", "mlops", "ci/cd"
  ];

  const shortToken = /^[a-z0-9]{1,3}$/;
  const hasKeyword = (text: string, kw: string): boolean => {
    if (shortToken.test(kw)) {
      const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`\\b${escaped}\\b`, "i").test(text);
    }
    return text.includes(kw);
  };

  const hasBuildingEvidence = isProductLeadershipTitle
    ? hasProductTechnicalDutyEvidence(productTitleEvidence)
    : buildingKeywords.some(kw => hasKeyword(t, kw) || hasKeyword(productTitleEvidence, kw))
      || TECHNICAL_FUNCTION_KEYWORDS.some(p => p.test(t) || p.test(productTitleEvidence));
  const isTechnical = requiresTechnicalDataOwnership
    ? technicalDataOwnership
    : isTechnicalTitle || hasTechnicalLeadershipTitle || hasTechnicalProgramTitle || technicalProductLeadershipTitle || hasBuildingEvidence;

  return {
    isTechnical,
    hasBuildingEvidence,
    reason: isTechnical ? undefined : "Axis 1 Failed: Role lacks evidence of technical, building, or engineering function"
  };
}

export interface HybridAttendanceFacts {
  office_days_min: number;
  office_days_max: number;
  evidence: string[];
  basis: "EMPLOYER_STATED" | "POLICY_HYBRID_3_2";
  contradictory: boolean;
}

function numericRange(match: RegExpMatchArray): [number, number] {
  const first = Number(match[1]);
  const second = match[2] === undefined ? first : Number(match[2]);
  return [Math.min(first, second), Math.max(first, second)];
}

/** Extract only attendance phrases; unrelated durations such as annual leave are ignored. */
export function extractHybridAttendance(description: string): HybridAttendanceFacts | null {
  const text = String(description || "").toLowerCase();
  // Same length as `text`; office counts spelled in words become digits (gate-2026-11.10).
  const officeText = readOfficeDayWords(text);
  const ranges: Array<{ range: [number, number]; evidence: string }> = [];
  const officePatterns = [
    /\b(\d+)(?:\s*(?:-|–|to)\s*(\d+))?\s*(?:days?|d)\s*(?:per\s*week|a\s*week|\/week)?\s*(?:in|at)\s+(?:the\s+)?(?:office|on-?site|onsite)\b/gi,
    /\b(\d+)(?:\s*(?:-|–|to)\s*(\d+))?\s*(?:days?|d)\s*(?:per\s*week|a\s*week|\/week)?\s*(?:on-?site|onsite|in-?office)\b/gi,
    /\b(\d+)(?:\s*(?:-|–|to)\s*(\d+))?\s*(?:days?|d)\s*(?:per\s*week|a\s*week|\/week)?\s*(?:on-?site|onsite)\b/gi,
    /\b(\d+)(?:\s*(?:-|–|to)\s*(\d+))?\s*(?:office|on-?site|onsite)\s+days?\b/gi,
  ];
  const wfhPatterns = [
    /\b(\d+)(?:\s*(?:-|–|to)\s*(\d+))?\s*(?:days?|d)\s*(?:per\s*week|a\s*week|\/week)?\s*(?:wfh|work\s+from\s+home|from\s+home|remote)\b/gi,
    /\b(?:wfh|work\s+from\s+home|from\s+home|remote)\s*(\d+)(?:\s*(?:-|–|to)\s*(\d+))?\s*(?:days?|d)\b/gi,
  ];

  for (const pattern of officePatterns) {
    for (const match of officeText.matchAll(pattern)) {
      const range = numericRange(match);
      ranges.push({ range, evidence: text.slice(match.index, match.index + match[0].length) });
    }
  }
  for (const pattern of wfhPatterns) {
    for (const match of text.matchAll(pattern)) {
      const [wfhMin, wfhMax] = numericRange(match);
      ranges.push({ range: [5 - wfhMax, 5 - wfhMin], evidence: match[0] });
    }
  }

  if (ranges.length === 0) return null;

  const intersectionMin = Math.max(...ranges.map(({ range }) => range[0]));
  const intersectionMax = Math.min(...ranges.map(({ range }) => range[1]));
  const contradictory = intersectionMin > intersectionMax;
  const officeMin = contradictory ? Math.min(...ranges.map(({ range }) => range[0])) : intersectionMin;
  const officeMax = contradictory ? Math.max(...ranges.map(({ range }) => range[1])) : intersectionMax;
  return {
    office_days_min: Math.max(0, officeMin),
    office_days_max: Math.min(7, officeMax),
    evidence: [...new Set(ranges.map(({ evidence }) => evidence))],
    basis: "EMPLOYER_STATED",
    contradictory,
  };
}

export interface TravelRequirement {
  max_pct: number;
  evidence: string;
}

/** Return the upper bound of a travel requirement, preserving range semantics. */
export function extractTravelRequirement(description: string): TravelRequirement | null {
  const patterns = [
    /(?:travel|travelling|traveling)(?:[^.;\n%]{0,40}?)(\d+)\s*%\s*(?:-|–|to)\s*(\d+)\s*%/i,
    /(\d+)\s*%\s*(?:-|–|to)\s*(\d+)\s*%(?:[^.;\n%]{0,40}?)(?:travel|travelling|traveling)/i,
    /(?:travel|travelling|traveling)(?:[^.;\n%]{0,40}?)(\d+)\s*%/i,
    /(\d+)\s*%(?:[^.;\n%]{0,40}?)(?:travel|travelling|traveling)/i,
  ];
  for (const clause of splitWorkabilityClauses(description)) {
    if (/\b(?:no|without)\s+(?:required\s+|regular\s+|business\s+)?(?:travel|business trips?)\b|\b(?:travel|business trips?)\b[^.;\n]{0,40}\b(?:not required|not expected|not needed|isn't required|is not required|is not expected)\b/i.test(clause)) {
      continue;
    }
    const text = clause.toLowerCase();
    for (const pattern of patterns) {
      const match = pattern.exec(text);
      if (!match) continue;
      const first = Number(match[1]);
      const second = match[2] === undefined ? first : Number(match[2]);
      return { max_pct: Math.max(first, second), evidence: clause };
    }
  }
  return null;
}

export interface WorkabilityEvaluation {
  workable: boolean;
  needsVerify: boolean;
  reason?: string;
  reasonCode?: string;
  /**
   * The open-fact code of a needs-verification outcome other than an unknown work mode:
   * which fact the employer must confirm (hiring territory, office days or travel).
   */
  verificationCode?: WorkabilityVerificationCode;
  facts?: Partial<GateResult["workability_facts"]>;
  /** Codes of a rejection that names its own (the default pair is UNWORKABLE_LOCATION_MODEL and GATE_HIGH_OFFICE_DAYS). */
  rejectionCodes?: string[];
  /** Set when an on-site exception lifted an on-site / office-day rejection. */
  onsiteExceptionApplied?: OnsiteException;
  /** The on-site / office-day conflict that the exception lifted. */
  suppressedOnsiteReason?: string;
}

export { findExplicitOnsiteStatement, isSingaporeLocatedJob };

/**
 * Open-fact codes a gate verification can carry (src/pipeline/verificationRouting.ts routes
 * them; migration 110's v_job_verification_checks_scoped maps them to confirmable facts).
 */
export type WorkabilityVerificationCode =
  | "NEEDS_VERIFICATION_HIRING_TERRITORY"
  | "NEEDS_VERIFICATION_OFFICE_DAYS"
  | "NEEDS_VERIFICATION_TRAVEL";

/**
 * A work-arrangement hybrid only: hybrid work/working/role/position/job/arrangement/schedule/
 * days/model (not "hybrid model for ranking"), a work-mode label value ("Work Type: Hybrid"),
 * "arrangements (hybrid)", "hybrid, 3 days" or "is/a hybrid role". "A hybrid workforce of
 * humans and AI agents" or "hybrid RAG" is not.
 */
const OFFERED_HYBRID = /\bhybrid[ \t-]+(?:work(?:ing)?|roles?|positions?|jobs?|arrangements?|schedules?|set-?up|basis|policy|pattern|days?|work[ \t-]+model|working[ \t-]+model)\b|\bhybrid[ \t]+model\b(?![ \t]+(?:for|to|that|which|of|trained|using|with)\b)|\b(?:work(?:ing)?[ \t]+(?:type|model|mode|arrangements?|setting|style|pattern)|workplace(?:[ \t]+type)?|location)[ \t]*:[ \t]*(?:\w+[ \t]+)?hybrid\b|\barrangements?[ \t]*\([ \t]*hybrid[ \t]*\)|\bhybrid\b[ \t]*[,(–-]?[ \t]*(?:[1-4]|one|two|three|four)[ \t]*(?:days?|x)\b|\b(?:is|a)[ \t]+hybrid[ \t]+(?:role|position|job|opportunity)\b|(?:^|[\n|·•])[ \t]*hybrid[ \t]*(?:$|[\n|·•,.;])/im;

/** "Hybrid" naming a technique or a thing rather than this job's work mode. */
const TECHNICAL_HYBRID =/\bhybrid[ \t-]+(?:cloud|multi-?cloud|rag|search|retrieval|models?|modell?ing|architectures?|approach(?:es)?|systems?|infrastructure|ai|ml|deployments?|environments?|integrations?|solutions?|methods?|algorithms?|quantum|networks?|vehicles?|events?|meetings?|apps?|applications?|it|workloads?|data|storage|ranking|recommenders?|pipelines?|frameworks?|reasoning|agents?)\b/gi;

// 3. Workability Requirements (Zero tolerance for on-premises-only lab/clinic)
export function evaluateWorkability(
  location: string,
  workplaceType: string,
  description: string,
  employmentType?: string,
  policy: WorkabilityPolicy = loadWorkabilityPolicy(),
  answerContext?: VerificationAnswerContext | null,
  companyName?: string,
  onsiteException?: OnsiteException | null,
): WorkabilityEvaluation {
  const strict = evaluateWorkabilityRules(location, workplaceType, description, employmentType, policy, answerContext, companyName, false);
  if (!onsiteException || strict.workable || strict.reasonCode !== "GATE_HIGH_OFFICE_DAYS") return strict;
  // The exception lifts only the on-site / office-day conflict. Every other
  // rule (territory, contract placement, unknown facts) is evaluated again.
  // The strict rejection proves explicit on-site evidence, so an unset
  // workplace field is read as on-site rather than as an unknown work mode.
  const exceptedWorkplace = normalizeWorkMode(workplaceType) === "UNKNOWN"
    || String(workplaceType || "").toUpperCase() === "ASSUMED_HYBRID"
    ? "ONSITE"
    : workplaceType;
  const excepted = evaluateWorkabilityRules(location, exceptedWorkplace, description, employmentType, policy, answerContext, companyName, true);
  return { ...excepted, onsiteExceptionApplied: onsiteException, suppressedOnsiteReason: strict.reason };
}

/** The sentence of the original text that holds the snippet (read case-insensitively), or null. */
function sentenceContaining(original: string, snippet: string): string | null {
  const needle = String(snippet || "").trim().toLowerCase();
  if (!needle) return null;
  const text = String(original || "");
  const at = text.toLowerCase().indexOf(needle);
  if (at < 0) return null;
  const start = Math.max(text.lastIndexOf(". ", at) + 2, text.lastIndexOf("\n", at) + 1, 0);
  const endDot = text.indexOf(". ", at + needle.length);
  const endNl = text.indexOf("\n", at + needle.length);
  const ends = [endDot >= 0 ? endDot + 1 : text.length, endNl >= 0 ? endNl : text.length];
  return text.slice(start, Math.min(...ends)).trim() || null;
}

/** The sentence that states office days ("Two days per week in the office"), or null. */
function officeAttendanceSentence(original: string): string | null {
  const match = /\b(?:one|two|three|four|five|[1-5])\s+days?\b[^.\n]{0,40}\boffice\b/i.exec(String(original || ""));
  return match ? sentenceContaining(original, match[0]) : null;
}

/** A work-mode field value that the posting text itself repeats ("Location: Remote"), or null when only the label says it. */
function workModeFieldQuote(mode: string, lowerText: string, original: string): string | null {
  const word = mode === "ONSITE" ? "on-?site" : mode.toLowerCase();
  const match = new RegExp(String.raw`\b${word}\b`, "i").exec(lowerText);
  return match ? sentenceContaining(original, match[0]) : null;
}

function evaluateWorkabilityRules(
  location: string,
  workplaceType: string,
  description: string,
  employmentType: string | undefined,
  policy: WorkabilityPolicy,
  answerContext: VerificationAnswerContext | null | undefined,
  companyName: string | undefined,
  onsiteAccepted: boolean,
): WorkabilityEvaluation {
  const effectivePolicy = applyVerificationAnswerOverrides(policy, answerContext);
  const officeDaysAnswerUnknown = isVerificationAnswerProvided(
    answerContext,
    VERIFICATION_ANSWER_KEYS.workplaceOfficeDays,
  ) && answerContext?.overrides.workplaceOfficeDaysCap === null;
  const wpRaw = normalizeWorkMode(workplaceType);
  const loc = (location || "").toLowerCase().trim();
  const d = (description || "").toLowerCase().trim();
  const emp = (employmentType || "").toUpperCase().trim();
  const employer = String(companyName || "").toLowerCase().trim();
  const removeNonEmploymentContractPhrases = (text: string): string =>
    text
      .replace(/\bsmart contracts?\b/g, " ")
      .replace(/\bcontract (analysis|analytics|management|automation|lifecycle|intelligence|review)\b/g, " ")
      .replace(/\bcontracts (analysis|analytics|management|review)\b/g, " ")
      .replace(/\s+/g, " ")
      .trim();

  const normalizedEmp = (() => {
    if (emp.includes("CONTRACT")) return "CONTRACT" as const;
    if (emp.includes("PERMANENT") || emp.includes("FULL_TIME") || emp === "FTE") return "PERMANENT" as const;

    const cleaned = removeNonEmploymentContractPhrases(d);
    const isContractEmployment = /\bcontract[- ]to[- ]hire\b/i.test(cleaned)
      || /\b\d{1,2}\s*(?:month|months|mo|week|weeks|wk|day|days)\s+contract\b/i.test(cleaned)
      || /\bcontract\s+(?:role|position|assignment|opportunity)\b/i.test(cleaned)
      || /\bfixed[- ]term\b/i.test(cleaned)
      || /\btemporary\b/i.test(cleaned)
      || /\bcontractor\b/i.test(cleaned);

    if (isContractEmployment) return "CONTRACT" as const;

    const isPermanentEmployment = /\bfull[- ]?time\b/i.test(d) || /\bpermanent\b/i.test(d) || /\bfte\b/i.test(d);
    if (isPermanentEmployment) return "PERMANENT" as const;

    return "UNKNOWN" as const;
  })();

  const baseFacts: Partial<GateResult["workability_facts"]> = {
    employment_type: normalizedEmp,
  };

  const companyTokens = employer.replace(/[^a-z0-9]+/g, " ").trim();
  const employerIsListedAgency = effectivePolicy.employmentAgencyCompanyNames.some((name) => {
    const agencyTokens = name.replace(/[^a-z0-9]+/g, " ").trim();
    return agencyTokens.length > 0 &&
      (` ${companyTokens} `).includes(` ${agencyTokens} `);
  });
  const agencyMention = d.match(/\b(?:employment|recruitment|staffing)\s+agency\b/i);
  const agencyRelationship = employerIsListedAgency || agencyMention !== null;
  const clientPlacementEvidence = d.match(/\b(?:on behalf of (?:our |the )?client|our client\b|client\s*[:=]|(?:the |our )?client employer\b)\b/i);
  if (
    normalizedEmp === "CONTRACT" &&
    effectivePolicy.rejectAgencyContractPlacements &&
    agencyRelationship &&
    (employerIsListedAgency || clientPlacementEvidence)
  ) {
    return {
      workable: false,
      needsVerify: false,
      reason: employerIsListedAgency
        ? `Contract employment through the employment agency "${companyName}" is not eligible.${clientPlacementEvidence ? ` Posting evidence: "${clientPlacementEvidence[0]}".` : ""}`
        : `Agency contract placement for a third-party client is not eligible: "${clientPlacementEvidence?.[0]}"`,
      reasonCode: "GATE_CONTRACT_ROLE",
      facts: baseFacts,
    };
  }

  const unknownWorkModeOutcome = (assumedHybrid = false) => {
    const facts: Partial<GateResult["workability_facts"]> = {
      ...baseFacts,
      office_days_min: assumedHybrid ? 3 : null,
      office_days_max: assumedHybrid ? 3 : null,
      attendance_basis: assumedHybrid ? "OWNER_POLICY_DEFAULT_SG_UNKNOWN_WORK_MODE" : "UNKNOWN",
    };
    return {
      workable: true,
      needsVerify: true,
      reason: "Workplace model is unspecified; employer evidence needs verification",
      reasonCode: "GATE_UNKNOWN_WORK_MODE",
      facts,
    };
  };

  // 1. Explicit ONSITE structured field or work-mode heading/text -> HARD REJECT.
  // Source adapters frequently leave workplace_type UNKNOWN while the posting
  // itself says "Full-time · Onsite" or "Location: On-site". Those are still
  // explicit work-location evidence and must be evaluated here.
  // Workplace perks ("onsite gym", "on-site cafe") are neutral, never work-mode evidence.
  const workModeText = neutralizeWorkplacePerkPhrases(d);
  const officeDayText = readOfficeDayWords(workModeText);
  const officeDaysMatch = officeDayText.match(/\b([1-5])\s*days?\s*(?:per\s*week|a\s*week|\/week)?\s*(?:in|at)?\s*(?:the\s*)?office\b/i)
    || officeDayText.match(/\b([1-5])\s*days?\s*(?:per\s*week|a\s*week|\/week)?\s*on-?site\b/i);
  const onsiteStatement = findExplicitOnsiteStatement(workModeText, d, {
    singapore: isSingaporeLocatedJob(loc, d),
    location: loc,
    // An assumed hybrid is not employer evidence, so it never suppresses a statement.
    structuredWorkMode: String(workplaceType || "").toUpperCase() === "ASSUMED_HYBRID" ? null : wpRaw,
  });
  // The posting's own offered hybrid ("Work Type: Hybrid Working") is employer evidence,
  // so it is read as hybrid below rather than as the assumed default (gate-2026-11.4).
  // A technical "hybrid" ("hybrid RAG", "hybrid cloud", "hybrid model") is not a work mode,
  // so a posting silent on its work mode keeps the assumed default and stays NEEDS_VERIFICATION.
  const postingOffersHybrid = OFFERED_HYBRID.test(
    withoutNonOfferedWorkModes(workModeText).replace(TECHNICAL_HYBRID, (match) => " ".repeat(match.length)),
  );
  // "Hybrid work model ... 4 days in the office" is a hybrid with 4 office days, not an on-site posting (gate-2026-12.1);
  // the hybrid section below rejects it for its office days only.
  const isExplicitOnsiteText = onsiteStatement !== null
    || (officeDaysMatch !== null && !postingOffersHybrid && Number(officeDaysMatch[1]) >= effectivePolicy.hardFailOfficeDaysPerWeek);

  // An inferred hybrid signal is never affirmative employer evidence, and it
  // never overrides an explicit on-site statement (owner rule 2026-11): such a
  // job is read as on-site below, with no work-mode field.
  const isAssumedHybrid = String(workplaceType || "").toUpperCase() === "ASSUMED_HYBRID";
  if (isAssumedHybrid && !isExplicitOnsiteText && !postingOffersHybrid) {
    return unknownWorkModeOutcome(true);
  }
  const wp = isAssumedHybrid ? "UNKNOWN" : wpRaw;

  // A listing label alone is not evidence (gate-2026-12.1): an on-site label (the structured work-mode field, or "(On-site)" in the
  // location) with a posting text that is silent on the work mode needs verification; it is never a rejection.
  // The posting's own words at a match of the lowercased, digit-read text (same length as the original).
  const originalSlice = (match: RegExpMatchArray): string =>
    description.trim().slice(match.index ?? 0, (match.index ?? 0) + match[0].length);
  const onsiteTextQuote = onsiteStatement
    ?? (officeDaysMatch && !postingOffersHybrid ? sentenceContaining(description, originalSlice(officeDaysMatch)) : null)
    ?? findOnsiteDayCount(workModeText)?.quote
    ?? null;
  const postingTextStatesOnsite = isExplicitOnsiteText || hasOnsiteWorkModeValue(workModeText) || findOnsiteDayCount(workModeText) !== null
    || (officeDaysMatch !== null && !postingOffersHybrid);
  if (!onsiteAccepted && !effectivePolicy.allowedWorkModes.includes("ONSITE") && !postingTextStatesOnsite && !postingOffersHybrid
    && (wp === "ONSITE" || (wp === "UNKNOWN" && /\(\s*on-?site\s*\)/i.test(loc)))) {
    const label = wp === "ONSITE" ? `work-mode field "${String(workplaceType || wp).trim()}"` : `location label "${String(location || "").trim()}"`;
    return {
      workable: true,
      needsVerify: true,
      reason: `Work mode comes only from the listing label (${label}); the posting text does not state a work mode`,
      reasonCode: "GATE_UNKNOWN_WORK_MODE",
      facts: { ...baseFacts, office_days_min: null, office_days_max: null, attendance_basis: "UNKNOWN" },
    };
  }

  if (wp !== "UNKNOWN" && !effectivePolicy.allowedWorkModes.includes(wp) && !(onsiteAccepted && wp === "ONSITE")) {
    // A rejection quotes the posting text. A work mode that only the engine's policy names has no quote, so it needs verification.
    const attendanceEvidence = extractHybridAttendance(description)?.evidence[0] ?? null;
    const officeDaysQuote = (officeDaysMatch ? sentenceContaining(description, originalSlice(officeDaysMatch)) : null)
      ?? (attendanceEvidence ? sentenceContaining(description, attendanceEvidence) : null)
      ?? officeAttendanceSentence(description);
    const modeQuote = wp === "ONSITE" ? onsiteTextQuote : (workModeFieldQuote(wp, d, description) ?? officeDaysQuote);
    if (!modeQuote) {
      return {
        workable: true,
        needsVerify: true,
        reason: `Work mode ${wp} is not stated by the posting text; needs verification`,
        reasonCode: "GATE_UNKNOWN_WORK_MODE",
        facts: { ...baseFacts, office_days_min: null, office_days_max: null, attendance_basis: "UNKNOWN" },
      };
    }
    return {
      workable: false,
      needsVerify: false,
      reason: `${wp.toLowerCase()} work mode is not included in the active work-mode preference. Posting evidence: "${modeQuote}"`,
      reasonCode: wp === "REMOTE" ? "GATE_LOCATION_RESTRICTED" : "GATE_HIGH_OFFICE_DAYS",
      facts: { ...baseFacts, workplace_type: wp },
    };
  }

  if (!onsiteAccepted && ((!effectivePolicy.allowedWorkModes.includes("ONSITE") && wp === "ONSITE") || (!effectivePolicy.allowedWorkModes.includes("ONSITE") && isExplicitOnsiteText))) {
    // Office days come from the posting; an unknown count is never defaulted to a rejecting number. A statement that the role is
    // on-site (with no count) means every working day, which is what the statement says, so it is stored as 5.
    const stated = officeDaysMatch ? Number(officeDaysMatch[1]) : findOnsiteDayCount(workModeText)?.officeDaysMin ?? null;
    const minDays = stated ?? 5;
    const maxDays = officeDaysMatch ? Number(officeDaysMatch[1]) : findOnsiteDayCount(workModeText)?.officeDaysMax ?? 5;
    const textQuote = onsiteTextQuote;
    if (!textQuote) {
      return {
        workable: true,
        needsVerify: true,
        reason: "Work mode is not stated by the posting text; needs verification",
        reasonCode: "GATE_UNKNOWN_WORK_MODE",
        facts: { ...baseFacts, office_days_min: null, office_days_max: null, attendance_basis: "UNKNOWN" },
      };
    }
    return {
      workable: false,
      needsVerify: false,
      reason: `Requires 100% on-premises / on-site presence (ONSITE mode not workable). Posting evidence: "${textQuote}"`,
      reasonCode: "GATE_HIGH_OFFICE_DAYS",
      facts: { ...baseFacts, office_days_min: minDays, office_days_max: maxDays }
    };
  }

  // 2. Determine explicit remote evidence before applying territory rules. A
  // remote employer location is not the worker's required work territory.
  const isExplicitRemoteText = /\b(?:fully\s+remote|remote[- ]first|remote\s+(?:position|role|job|work|opportunity)|remote\s+(?:from|in)\b|work\s+from\s+home|work\s+remotely)\b/i.test(d)
    || /(?:^|[|·•:])\s*remote\b/i.test(d)
    || /\b(?:location|workplace|work\s+location)\s*:\s*remote\b/i.test(d);
  const isRemote = wp === "REMOTE" || (wp === "UNKNOWN" && (/\bremote\b/i.test(loc) || isExplicitRemoteText));

  // 3. Apply the same per-condition territory evaluation used by readiness. A
  // country alternative is scoped to its worker-eligibility clause; separate
  // clauses remain independent mandatory restrictions.
  const authorizedRegions = new Set(normalizeTerritories(effectivePolicy.authorizedRegions));
  const locationTerritories = normalizeTerritories(extractTerritories(loc));
  // A remote job located only in the United States (country, state or city, with or
  // without a "Remote" label) hires there unless the posting opens the role worldwide
  // or to an authorized region; that is a location mismatch, not a guess.
  const usOnlyRemoteLocation = isRemote && isUnitedStatesOnlyLocation(loc);
  const remoteOpenBeyondUs = usOnlyRemoteLocation
    && postingOpensRemoteBeyondUnitedStates(d, [...authorizedRegions]);
  const remoteLocationTerritories = usOnlyRemoteLocation
    ? (remoteOpenBeyondUs ? [] : ["UNITED_STATES"])
    : isRemote && /\b(remote|worldwide|global|anywhere)\b/i.test(loc)
      ? locationTerritories
      : [];
  const relevantLocationTerritories = isRemote ? remoteLocationTerritories : locationTerritories;
  // The text as written: capitals tell the country "US" from the pronoun "us".
  const workerTerritoryRequirements = extractExplicitWorkerTerritoryRequirements(description || "", {
    jobLocation: loc,
    authorizedRegions: [...authorizedRegions],
    splitIgnoringCase: true,
  });
  const workerTerritoryEvaluation = evaluateWorkerTerritoryRequirements(
    workerTerritoryRequirements,
    [...authorizedRegions],
    effectivePolicy.rejectExplicitForeignTerritory,
  );
  const disallowedLocationTerritories = relevantLocationTerritories.filter((territory) =>
    effectivePolicy.rejectExplicitForeignTerritory
    && authorizedRegions.size > 0
    && !isTerritoryAuthorized(territory, authorizedRegions)
  );
  const explicitlyDisallowedTerritories: string[] = [...workerTerritoryEvaluation.incompatibleTerritories];
  if (explicitlyDisallowedTerritories.length > 0 || workerTerritoryEvaluation.status === "INCOMPATIBLE") {
    const territory = explicitlyDisallowedTerritories[0] ?? workerTerritoryEvaluation.incompatibleTerritories[0] ?? "UNKNOWN";
    return {
      workable: false,
      needsVerify: false,
      reason: `Explicit work-authorization restriction conflicts with the active preference: ${territory}${quotedRestrictionEvidence(workerTerritoryEvaluation)}`,
      reasonCode: "WORK_AUTHORIZATION_INCOMPATIBLE",
      facts: { ...baseFacts, location_restriction: territory }
    };
  }
  // An explicit worker restriction is reported first. A job located only
  // outside the authorized regions is a location mismatch, not a
  // work-authorization restriction. A location that also names an authorized
  // region ("Singapore / Kuala Lumpur") is not a mismatch.
  const locationIncludesAuthorizedRegion = relevantLocationTerritories.some((territory) =>
    isTerritoryAuthorized(territory, authorizedRegions)
  );
  if (disallowedLocationTerritories.length > 0 && !locationIncludesAuthorizedRegion) {
    const territory = disallowedLocationTerritories[0] ?? "UNKNOWN";
    return {
      workable: false,
      needsVerify: false,
      reason: `Job location is outside the authorized region (${[...authorizedRegions].join(", ")}): ${territory}. Posting evidence: "${String(location || "").trim()}"`,
      reasonCode: GATE_JOB_LOCATION_MISMATCH,
      facts: { ...baseFacts, location_restriction: territory },
    };
  }
  if (workerTerritoryEvaluation.status === "NEEDS_VERIFICATION") {
    return {
      workable: true,
      needsVerify: true,
      reason: "Worker-territory conditions are recognized but their alternatives remain unresolved",
      reasonCode: "WORK_AUTHORIZATION_INCOMPATIBLE",
      verificationCode: "NEEDS_VERIFICATION_HIRING_TERRITORY",
      facts: { ...baseFacts, location_restriction: null },
    };
  }

  const territoryEvidenceMissing = relevantLocationTerritories.length === 0 && workerTerritoryRequirements.length === 0;
  // A hybrid or on-site role needs an office in a known country; without one, verify it.
  const officeTerritoryUnknown = !isRemote && (wp === "HYBRID" || wp === "ONSITE");
  if ((effectivePolicy.unknownWorkAuthorizationNeedsVerification || officeTerritoryUnknown) && territoryEvidenceMissing) {
    return {
      workable: true,
      needsVerify: true,
      reason: "Worker hiring territory is not established by employer or source evidence",
      reasonCode: "WORK_AUTHORIZATION_INCOMPATIBLE",
      verificationCode: "NEEDS_VERIFICATION_HIRING_TERRITORY",
      facts: { ...baseFacts, location_restriction: null },
    };
  }

  // 4. REMOTE structured field or explicit remote work-mode text -> PASS.
  if (isRemote) {
    if (relevantLocationTerritories.length === 0 && workerTerritoryRequirements.length === 0 && !effectivePolicy.remoteWithoutTerritoryAllowed) {
      return {
        workable: true,
        needsVerify: true,
        reason: "Remote worker territory is not stated and this preference mode requires it",
        verificationCode: "NEEDS_VERIFICATION_HIRING_TERRITORY",
        facts: { ...baseFacts, office_days_min: 0, office_days_max: 0, attendance_basis: "REMOTE" }
      };
    }
    return {
      workable: true,
      needsVerify: false,
      facts: { ...baseFacts, office_days_min: 0, office_days_max: 0, attendance_basis: "REMOTE" }
    };
  }

  // 5. HYBRID checks. Explicit employer attendance wins; otherwise the
  // owner-approved 3 onsite / 2 WFH assumption is persisted as evidence.
  if (wp === "HYBRID" || /\bhybrid\b/i.test(d) || /\bhybrid\b/i.test(loc)) {
    const attendance = extractHybridAttendance(d);
    if (attendance) {
      if (!onsiteAccepted && (attendance.contradictory || attendance.office_days_max >= effectivePolicy.hardFailOfficeDaysPerWeek)) {
        return {
          workable: false,
          needsVerify: false,
          reason: `${attendance.contradictory
            ? "Hybrid attendance statements contradict one another"
            : "Hybrid arrangement requires 4-5 days in-office"}. Posting evidence: "${sentenceContaining(description, attendance.evidence[0] ?? "") ?? attendance.evidence[0] ?? ""}"`,
          reasonCode: "GATE_HIGH_OFFICE_DAYS",
          rejectionCodes: ["GATE_HIGH_OFFICE_DAYS"],
          facts: { ...baseFacts, workplace_type: "HYBRID", office_days_min: attendance.office_days_min, office_days_max: attendance.office_days_max, attendance_basis: "EMPLOYER_STATED" }
        };
      }
      if (officeDaysAnswerUnknown) {
        return {
          workable: true,
          needsVerify: true,
          reason: "Office-day cap answer is unknown; needs manual verification",
          verificationCode: "NEEDS_VERIFICATION_OFFICE_DAYS",
          facts: { ...baseFacts, office_days_min: attendance.office_days_min, office_days_max: attendance.office_days_max, attendance_basis: "EMPLOYER_STATED" },
        };
      }
      if (!onsiteAccepted && attendance.office_days_max > effectivePolicy.maxOfficeDaysPerWeek) {
        return {
          workable: false,
          needsVerify: false,
          reason: `Hybrid arrangement exceeds the accepted office-day cap. Posting evidence: "${sentenceContaining(description, attendance.evidence[0] ?? "") ?? attendance.evidence[0] ?? ""}"`,
          reasonCode: "GATE_HIGH_OFFICE_DAYS",
          rejectionCodes: ["GATE_HIGH_OFFICE_DAYS"],
          facts: { ...baseFacts, workplace_type: "HYBRID", office_days_min: attendance.office_days_min, office_days_max: attendance.office_days_max, attendance_basis: "EMPLOYER_STATED" }
        };
      }
      return {
        workable: true,
        needsVerify: false,
        facts: { ...baseFacts, office_days_min: attendance.office_days_min, office_days_max: attendance.office_days_max, attendance_basis: "EMPLOYER_STATED" }
      };
    }

    if (officeDaysAnswerUnknown) {
      return {
        workable: true,
        needsVerify: true,
        reason: "Office-day cap answer is unknown; needs manual verification",
        verificationCode: "NEEDS_VERIFICATION_OFFICE_DAYS",
        facts: { ...baseFacts, office_days_min: 3, office_days_max: 3, attendance_basis: "POLICY_HYBRID_3_2" },
      };
    }
    if (effectivePolicy.hybridWithoutOfficeDaysAllowed) {
      return {
        workable: true,
        needsVerify: false,
        reason: "Hybrid attendance unspecified; applied the 3 onsite / 2 WFH policy assumption",
        facts: { ...baseFacts, office_days_min: 3, office_days_max: 3, attendance_basis: "POLICY_HYBRID_3_2" }
      };
    }
    return {
      workable: true,
      needsVerify: true,
      reason: "Hybrid arrangement listed without explicit office-day count",
      verificationCode: "NEEDS_VERIFICATION_OFFICE_DAYS",
      facts: { ...baseFacts, office_days_min: null, office_days_max: null, attendance_basis: "UNKNOWN" }
    };
  }

  // 6. Ambiguous location / office expectations are unresolved workplace-model
  // evidence. Apply the configured disposition rather than bypassing policy.
  const ambiguousClues = [
    "office based", "office-based", "in-office", "in office",
    "office expectations", "workplace arrangement", "workplace expectations",
    "office to be evaluated", "partner discussions", "location flexible", "location tbd"
  ];
  // An on-site job accepted by an on-site exception has a known work mode, so its
  // "office-based" wording ("Work Type: Office-based Working") is not ambiguous.
  const exceptedOnsite = onsiteAccepted && wp === "ONSITE";
  if (!exceptedOnsite && ambiguousClues.some(c => workModeText.includes(c) || loc.includes(c))) {
    return unknownWorkModeOutcome();
  }

  // 7. Never infer a work mode from a non-empty location label. Apply the
  // configured policy when no accepted work-mode evidence was established.
  if (wp === "UNKNOWN") {
    return unknownWorkModeOutcome();
  }

  return { workable: true, needsVerify: false, facts: baseFacts };
}

export function evaluateHardGates(title: string, description: string, location: string, workplaceType: string): GateEvaluationResult {
  const job = {
    id: "eval-gate",
    title,
    raw_description: description,
    location,
    workplace_type: workplaceType,
    company_name: "Generic"
  };

  const gateResult = applyGlobalGates(job as any);

  return {
    passed: gateResult.status === "PASS",
    needsVerification: gateResult.status === "NEEDS_VERIFICATION",
    rejectionReason: gateResult.evidence_quotes?.[0] || gateResult.rejection_codes?.[0] || undefined,
    reasonCode: gateResult.rejection_codes?.[0] || (gateResult.status === "NEEDS_VERIFICATION" ? "NEEDS_VERIFICATION" : undefined),
    axis1FunctionPassed: gateResult.status === "PASS" || gateResult.status === "NEEDS_VERIFICATION",
    axis2DomainPassed: gateResult.status === "PASS" || gateResult.status === "NEEDS_VERIFICATION"
  };
}

// ====================================================================
// PROGRAMMATIC DETERMINISTIC GATES
// ====================================================================

export function generateContentHash(company: string, title: string, rawDesc: string): string {
  const normalizedCompany = (company || "").toLowerCase().trim();
  const normalizedTitle = (title || "").toLowerCase().trim();
  const normalizedDesc = (rawDesc || "").toLowerCase().trim().slice(0, 1000);
  const payload = `${normalizedCompany}|${normalizedTitle}|${normalizedDesc}`;
  return crypto.createHash("sha256").update(payload).digest("hex");
}

export interface GateResult {
  passed: boolean;
  status: "PASS" | "NEEDS_VERIFICATION" | "HARD_REJECT";
  rejection_code?: string;
  rejection_codes: string[];
  evidence_quotes: string[];
  workability_facts: {
    office_days_min: number | null;
    office_days_max: number | null;
    travel_pct_max: number | null;
    employment_type: "PERMANENT" | "CONTRACT" | "UNKNOWN";
    location_restriction: string | null;
    attendance_basis?: "EMPLOYER_STATED" | "POLICY_HYBRID_3_2" | "REMOTE" | "UNKNOWN" | "OWNER_POLICY_DEFAULT_SG_UNKNOWN_WORK_MODE";
    workplace_type?: "REMOTE" | "HYBRID" | "ONSITE" | "ASSUMED_HYBRID" | "UNKNOWN" | null;
  };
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
      attendance_basis: "UNKNOWN",
      ...extraFacts
    }
  };
}

function makeReject(codes: string[], evidence: string[], facts?: Partial<GateResult["workability_facts"]>): GateResult {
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
      attendance_basis: "UNKNOWN",
      ...facts
    }
  };
}

function makeVerification(codes: string[], evidence: string[], facts?: Partial<GateResult["workability_facts"]>): GateResult {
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
      attendance_basis: "UNKNOWN",
      ...facts
    }
  };
}

/**
 * Extract a readable text corpus from a raw job (handles string, JSON-string, or object descriptions).
 */
/** The posting's own words for each incompatible worker condition, quoted for the gate evidence. */
function quotedRestrictionEvidence(evaluation: { readonly incompatibleRequirements: readonly { readonly evidenceText: string }[] }): string {
  const quotes = [...new Set(evaluation.incompatibleRequirements.map((requirement) => requirement.evidenceText.trim().toLowerCase()).filter(Boolean))]
    .slice(0, 3)
    .map((quote) => `"${quote.slice(0, 300)}"`);
  return quotes.length > 0 ? `. Evidence: ${quotes.join("; ")}` : "";
}

export function extractDescriptionText(job: RawJob): string {
  return descriptionCorpus(job).toLowerCase();
}

/** The description text as written (case kept), before the gate lower-cases it. */
function descriptionCorpus(job: RawJob): string {
  if (!job.raw_description) return "";
  if (typeof job.raw_description === "object") {
    const d = job.raw_description as any;
    const merged = [
      d.job_description || "",
      ...(d.key_responsibilities || []),
      ...(d.technical_skills || []),
      ...(d.qualifications_education || []),
      ...(d.nice_to_haves || [])
    ].join("\n");
    return stripHtmlToText(merged);
  }
  if (typeof job.raw_description === "string") {
    if (job.raw_description.trim().startsWith("{")) {
      try {
        const parsed = JSON.parse(job.raw_description);
        const merged = [
          parsed.job_description || "",
          ...(parsed.key_responsibilities || []),
          ...(parsed.technical_skills || []),
          ...(parsed.qualifications_education || []),
          ...(parsed.nice_to_haves || [])
        ].join("\n");
        return stripHtmlToText(merged);
      } catch {
        return stripHtmlToText(job.raw_description);
      }
    }
    return stripHtmlToText(job.raw_description);
  }
  return "";
}

/** Find the first matching snippet from the description text for an evidence quote. */
function findEvidence(d: string, keywords: string[]): string[] {
  const quotes: string[] = [];
  for (const kw of keywords) {
    const idx = d.indexOf(kw);
    if (idx !== -1) {
      const start = Math.max(0, idx - 20);
      const end = Math.min(d.length, idx + kw.length + 40);
      quotes.push(`"…${d.substring(start, end)}…"`);
    }
  }
  return quotes;
}

/** Non-negated occurrences of the keywords, as the global gate reads them (also used by postingStatedFacts). */
export function findNonNegatedEvidence(d: string, keywords: string[]): string[] {
  const quotes: string[] = [];
  for (const kw of keywords) {
    let startPos = 0;
    while (startPos < d.length) {
      const idx = d.indexOf(kw, startPos);
      if (idx === -1) break;
      if (!isOccurrenceNegated(d, idx, kw.length)) {
        const start = Math.max(0, idx - 20);
        const end = Math.min(d.length, idx + kw.length + 40);
        quotes.push(`"…${d.substring(start, end)}…"`);
      }
      startPos = idx + kw.length;
    }
  }
  return quotes;
}

export function isConsultancyRole(title: string, description: string = ""): boolean {
  const t = (title || "").toLowerCase();
  const d = (description || "").toLowerCase();
  const consultancyTitle = /\b(consult(?:ant|ancy)|advis(?:er|ory))\b/i.test(t);
  if (!consultancyTitle) return false;

  const hasArchitectOrEngineerTitle = /\b(engineer(?:ing)?|architect(?:ure)?|developer|scientist|specialist)\b/i.test(t);
  const hasApprovedTechnicalConsultancyTitle =
    /\b(?:technical|technology|engineering|software|data|ai|ml|solution|solutions|digital|transformation|cloud|systems?|platform)\s+(?:consult(?:ant|ancy)|advis(?:er|ory))\b/i.test(t) ||
    (/\b(?:technical|technology|engineering|software|data|ai|ml|digital|transformation)\b/i.test(t) &&
      /\b(?:program(?:me)?|project|product|delivery|transformation)\b/i.test(t));
  const isApprovedTechnicalConsultancy =
    hasArchitectOrEngineerTitle ||
    hasApprovedTechnicalConsultancyTitle ||
    isTechnicalRole(title, d).hasBuildingEvidence;

  return !isApprovedTechnicalConsultancy;
}

export function applyGlobalGates(
  job: RawJob & { location?: string; workplace_type?: string; employment_type?: string },
  policy: WorkabilityPolicy = loadWorkabilityPolicy(),
  answerContext?: VerificationAnswerContext | null,
): GateResult {
  // A structured location of "Unknown" or empty is filled from the posting's own
  // "Job Location:" / "Location:" header line when that line names a known territory
  // (gate-2026-11.4). The quote is stored as evidence of the location the gate used.
  const postingLocation = isUnknownJobLocation(job.location) ? findPostingLocationLine(descriptionCorpus(job)) : null;
  if (!postingLocation) return evaluateGlobalGates(job, policy, answerContext);
  const result = evaluateGlobalGates({ ...job, location: postingLocation.location }, policy, answerContext);
  const evidence = `Job location from the posting: "${postingLocation.quote}"`;
  return result.evidence_quotes.includes(evidence)
    ? result
    : { ...result, evidence_quotes: [...result.evidence_quotes, evidence] };
}

function evaluateGlobalGates(
  job: RawJob & { location?: string; workplace_type?: string; employment_type?: string },
  policy: WorkabilityPolicy,
  answerContext?: VerificationAnswerContext | null,
): GateResult {
  const effectivePolicy = applyVerificationAnswerOverrides(policy, answerContext);
  const travelAnswerProvided = isVerificationAnswerProvided(
    answerContext,
    VERIFICATION_ANSWER_KEYS.travelPercentage,
  );
  const travelAnswerUnknown = travelAnswerProvided && answerContext?.overrides.travelPercentageCap === null;
  const t = (job.title || "").toLowerCase();
  const c = (job.company_name || "").toLowerCase();
  const d = extractDescriptionText(job);
  const loc = (job.location || "").toLowerCase();
  const wp = (job.workplace_type || "").toUpperCase();
  const emp = (job.employment_type || "").toUpperCase();
  // Every pending verification names the open fact it needs (getPendingVerificationCodes);
  // each open fact is kept, so an unknown territory and an unresolved travel are both asked.
  const pendingVerifications: PendingVerification[] = [];

  // ── 0. Global Title Exclusions ──
  for (const pattern of GLOBAL_TITLE_EXCLUSIONS) {
    if (pattern.test(job.title || "")) {
      return makeReject(["NON_TARGET_ROLE_FAMILY", "GATE_OUT_OF_SCOPE_DOMAIN"], [`Non-target title exclusion: "${job.title}"`]);
    }
  }
  const nonTargetFunctionTitle = nonTechnicalFunctionTitle(job.title || "");
  if (nonTargetFunctionTitle) {
    return makeReject(["NON_TARGET_ROLE_FAMILY", "GATE_OUT_OF_SCOPE_DOMAIN"], [`Non-target title family "${nonTargetFunctionTitle}" in "${job.title}"`]);
  }
  const presalesTitlePhrase = presalesTitle(job.title || "");
  if (presalesTitlePhrase) {
    return makeReject(["GATE_HIGH_INTERACTION"], [`Pre-sales title "${presalesTitlePhrase}" in "${job.title}"`]);
  }

  // FDE is a global exclusion when the role itself is an FDE-family role.
  // Do NOT reject merely because FDE is an adjacent team, collaborator, or prior background.
  const fdeTitlePhrase = forwardDeployedTitle(job.title || "");
  if (fdeTitlePhrase) {
    return makeReject(["GATE_HIGH_INTERACTION", "GATE_OUT_OF_SCOPE_DOMAIN"], [`FDE title: "${fdeTitlePhrase}"`]);
  }
  const isFdeTitle = false;
  const isFdeRoleIdentity = /\b(?:this\s+role\s+is|hiring\s+for\s+(?:an?|the)\s+role\s+of|looking\s+for\s+an?|seeking\s+an?)\s+(?:forward[- ]deployed\s+(?:software\s+)?engineer|fde)\b/i.test(d);
  if (isFdeTitle || isFdeRoleIdentity) {
    const titleMatch = (job.title || "").match(/\b(?:fde|forward[- ]deployed(?:\s+(?:software\s+)?(?:engineer(?:ing)?|architect|specialist|lead|manager|director))?)\b/i);
    return makeReject(["GATE_OUT_OF_SCOPE_DOMAIN"], [titleMatch ? `FDE title: "${titleMatch[0]}"` : `FDE role identity detected in description for "${job.title}"`]);
  }

  // Generic consultancy/advisory work is outside the target role families;
  // technically substantive delivery, architecture, and technology consulting roles remain eligible.
  if (isConsultancyRole(job.title || "", d)) {
    return makeReject(["NON_TARGET_ROLE_FAMILY", "GATE_OUT_OF_SCOPE_DOMAIN"], [`Generic consultancy/advisory title: "${job.title}"`]);
  }

  // ── 0a. Workability Check (location / workplace / employment type) ──
  // A research/university role or a user-listed employer lifts on-site and
  // office-day rejections only; the exception is recorded as evidence.
  const onsiteException = findOnsiteException(
    { title: job.title, company_name: job.company_name, description: d },
    effectivePolicy,
  );
  const exceptionEvidence: string[] = [];
  const recordOnsiteException = (suppressed: string | undefined) => {
    if (!onsiteException) return;
    const line = `${onsiteException.evidence}${suppressed ? ` Lifted conflict: ${suppressed}` : ""}`;
    if (!exceptionEvidence.includes(line)) exceptionEvidence.push(line);
  };
  const workability = evaluateWorkability(
    job.location || "",
    job.workplace_type || "",
    descriptionCorpus(job),
    job.employment_type || "",
    effectivePolicy,
    answerContext,
    job.company_name || "",
    onsiteException,
  );
  if (workability.onsiteExceptionApplied) recordOnsiteException(workability.suppressedOnsiteReason);
  if (!workability.workable) {
    if (workability.reasonCode === "GATE_UNKNOWN_WORK_MODE") {
      pendingVerifications.push({
        reason: workability.reason || "Workplace model is unspecified; needs manual verification",
        reasonCode: workability.reasonCode,
        facts: workability.facts,
      });
    } else {
      if (workability.reasonCode === "GATE_CONTRACT_ROLE") {
        return makeReject(["GATE_CONTRACT_ROLE"], [workability.reason || "Contract role is not eligible"], workability.facts);
      }
      if (workability.reasonCode === "GATE_LOCATION_RESTRICTED") {
        return makeReject(["GATE_LOCATION_RESTRICTED"], [workability.reason || "Geographic restriction detected"], workability.facts);
      }
      if (workability.reasonCode === "WORK_AUTHORIZATION_INCOMPATIBLE") {
        return makeReject(["WORK_AUTHORIZATION_INCOMPATIBLE"], [workability.reason || "Explicit work-authorization restriction detected"], workability.facts);
      }
      if (workability.reasonCode === GATE_JOB_LOCATION_MISMATCH) {
        return makeReject([GATE_JOB_LOCATION_MISMATCH], [workability.reason || "Job location is outside the authorized region"], workability.facts);
      }
      return makeReject(workability.rejectionCodes ?? ["UNWORKABLE_LOCATION_MODEL", "GATE_HIGH_OFFICE_DAYS"], [workability.reason || "Unworkable location/workplace model"], workability.facts);
    }
  }

  // ── 0c. Technical-function signal (Axis 1) ──
  // Not a hard gate: a non-technical role is acceptable when it fits a lane and
  // the candidate's experience, and hard gates run before lane routing. Lane
  // routing decides fit; unrouted jobs end as SKIP/UNCLASSIFIED there. The
  // signal still guards the title-family exclusions below.
  const techCheck = isTechnicalRole(job.title || "", d);

  if (workability.needsVerify) {
    pendingVerifications.push({
      reason: workability.reason || "Workplace model unspecified; needs manual verification",
      reasonCode: workability.reasonCode,
      verificationCode: workability.verificationCode,
      facts: workability.facts,
    });
  }

  if (effectivePolicy.blacklistedCompanies.some((company) => c === company || c.includes(company))) {
    return makeReject(["GATE_BLACKLISTED_COMPANY"], [`Company is configured as blacklisted: "${job.company_name}"`]);
  }

  const buildingPctBefore = d.match(/(\d+(?:\.\d+)?)\s*%\s*(?:of\s+)?(?:time\s+)?(?:spent\s+on\s+)?(?:in\s+)?(?:building|research|hands-on|implementation|technical delivery|architecture)/i);
  const buildingPctAfter = d.match(/(?:building|research|hands-on|implementation|technical delivery|architecture)\s*(?:is|:|accounts\s+for|\()\s*(\d+(?:\.\d+)?)\s*%/i);
  const buildingPct = buildingPctBefore ? Number(buildingPctBefore[1]) : (buildingPctAfter ? Number(buildingPctAfter[1]) : null);
  const buildingSnippet = buildingPctBefore?.[0] ?? buildingPctAfter?.[0] ?? null;

  const interactionShare = maximumMatchedPercentage(d, [
    /(\d+(?:\.\d+)?)\s*%\s*(?:of\s+)?(?:time\s+)?(?:spent\s+on\s+)?(?:in\s+)?(?:customer\s+interaction|interaction|stakeholder|client-facing|client facing|customer-facing|customer facing)/i,
    /(\d+(?:\.\d+)?)\s*%\s+of\s+(?:the\s+)?(?:role|time)\s+(?:is\s+)?(?:spent\s+)?(?:customer-facing|customer facing|client-facing|client facing)/i,
    /(?:customer\s+interaction|interaction|stakeholder|client-facing|client facing|customer-facing|customer facing)(?:\s+work)?\s*(?:is|:|accounts\s+for|\()\s*(\d+(?:\.\d+)?)\s*%/i,
  ]);
  const interactionPct = interactionShare?.percentage ?? null;
  const interactionSnippet = interactionShare?.evidence ?? null;

  const isBuildingFailed = buildingPct !== null && buildingPct < effectivePolicy.minimumBuildingResearchPct;
  const isInteractionFailed = interactionPct !== null && interactionPct > effectivePolicy.maximumInteractionPct;

  if (isBuildingFailed && isInteractionFailed) {
    return makeReject(
      ["GATE_BUILDING_RESEARCH_RATIO", "GATE_HIGH_INTERACTION"],
      [buildingSnippet ?? `${buildingPct}% building`, interactionSnippet ?? `${interactionPct}% interaction`]
    );
  }
  if (isBuildingFailed) {
    return makeReject(["GATE_BUILDING_RESEARCH_RATIO"], [buildingSnippet ?? `${buildingPct}% building`]);
  }
  if (isInteractionFailed) {
    return makeReject(["GATE_HIGH_INTERACTION"], [interactionSnippet ?? `${interactionPct}% interaction`]);
  }

  const travelRequirement = extractTravelRequirement(d);
  const frequentTravelEvidence = findNonNegatedEvidence(d, ["frequent travel", "travel extensively"]);
  if (travelRequirement && travelAnswerUnknown) {
    pendingVerifications.push({
      reason: "Travel cap answer is unknown; needs manual verification",
      verificationCode: "NEEDS_VERIFICATION_TRAVEL",
      facts: { travel_pct_max: travelRequirement.max_pct },
    });
  } else if (travelRequirement && travelRequirement.max_pct > effectivePolicy.maxTravelPct) {
    return makeReject(
      [GATE_TRAVEL_ABOVE_LIMIT],
      [travelAboveLimitEvidence(effectivePolicy.maxTravelPct, travelRequirement.max_pct), travelRequirement.evidence],
      { travel_pct_max: travelRequirement.max_pct }
    );
  } else if (frequentTravelEvidence.length > 0 && !effectivePolicy.frequentTravelAllowed && !travelAnswerProvided) {
    return makeReject(
      [GATE_TRAVEL_ABOVE_LIMIT],
      [travelAboveLimitEvidence(effectivePolicy.maxTravelPct, null), ...frequentTravelEvidence],
      { travel_pct_max: null }
    );
  } else if (!effectivePolicy.minimalTravelAllowed && /\bminimal\s+(?:business\s+)?travel\b/i.test(d)) {
    pendingVerifications.push({
      reason: "The policy does not accept qualitative minimal travel without an explicit percentage",
      verificationCode: "NEEDS_VERIFICATION_TRAVEL",
      facts: { travel_pct_max: null },
    });
  }

  // ── 1. Deterministic Non-Technical Title-Family Exclusions ──

  // A. Human Resources / Recruiting / People Ops
  const hrTitleRegex = /\b(human resources|hr manager|hr generalist|hr business partner|hrbp|talent acquisition|recruiter|recruitment|people ops|people operations|people partner)\b/i;
  if (hrTitleRegex.test(t)) {
    return makeReject(["GATE_OUT_OF_SCOPE_DOMAIN"], [`Non-technical title: HR / Talent role "${job.title}"`]);
  }

  // B. Executive Assistant / Administrative / Office Management
  const adminTitleRegex = /\b(executive assistant|personal assistant|office manager|administrative assistant|admin assistant|receptionist|workplace coordinator|workplace manager|facilities manager)\b/i;
  if (adminTitleRegex.test(t)) {
    return makeReject(["GATE_OUT_OF_SCOPE_DOMAIN"], [`Non-technical title: Administrative / Office Management "${job.title}"`]);
  }

  // C. Legal Practice (Attorneys / Legal Counsel / Paralegals)
  const legalPracticeRegex = /\b(attorney|associate attorney|m&a attorney|counsel|corporate counsel|legal counsel|general counsel|lawyer|paralegal|legal assistant)\b/i;
  if (legalPracticeRegex.test(t) && !techCheck.isTechnical) {
    return makeReject(["GATE_OUT_OF_SCOPE_DOMAIN"], [`Non-technical title: Legal Practice / Counsel "${job.title}"`]);
  }

  // D. Sales / Marketing / BD
  const salesTitleRegex = /\b(account executive|sales manager|sales director|business development manager|business development executive|bdr|sdr|marketing manager|marketing director|product marketing manager|growth marketing|event coordinator)\b/i;
  if (salesTitleRegex.test(t) && !techCheck.isTechnical) {
    return makeReject(["GATE_OUT_OF_SCOPE_DOMAIN"], [`Non-technical title: Sales / Marketing "${job.title}"`]);
  }

  // E. Non-technical QA Coordination / Operations Management
  const coordTitleRegex = /\b(quality assurance coordinator|qa coordinator|compliance coordinator|operations coordinator|administrative coordinator|logistics coordinator)\b/i;
  if (coordTitleRegex.test(t) && !techCheck.isTechnical) {
    return makeReject(["GATE_OUT_OF_SCOPE_DOMAIN"], [`Non-technical title: Non-technical Coordinator "${job.title}"`]);
  }

  // F. Qualitative Finance / Banking
  const financeQualRegex = /\b(private equity associate|private equity analyst|investment banking analyst|investment banking associate|m&a analyst|m&a associate|deal advisory|commercial banker|loan officer|credit underwriter)\b/i;
  if (financeQualRegex.test(t) && !techCheck.isTechnical) {
    return makeReject(["GATE_OUT_OF_SCOPE_DOMAIN"], [`Non-technical title: Traditional Finance / Banking "${job.title}"`]);
  }

  // ── 2. Title-level intern/trainee guard ──
  // Use word-boundary token matching to avoid false positives on 'internal' or 'international'.
  const juniorTitleRegex = /\b(?:intern|internship|graduate\s+trainee|apprentice|apprenticeship)\b/i;
  const juniorMatch = (job.title || "").match(juniorTitleRegex);
  if (juniorMatch) {
    return makeReject(["GATE_EXPERIENCE_TOO_LOW"], [`Title contains junior role term: "${juniorMatch[0]}"`]);
  }

  // ── 3. Office days / on-site detection (100% on-premises strictly rejected) ──
  const hardOnsiteKw = [
    "100% onsite", "100% on-site", "5 days on-site", "5 days onsite", "5 days a week in the office",
    "5 days per week on-site", "5 days per week onsite", "5 days a week on-site", "mandatory 5 days",
    "on-site only", "onsite only", "4 days in office", "4 days a week in the office",
    "4 days on-site", "4 days onsite", "fully on-site", "fully onsite", "on-premises only"
  ];
  const hardOnsiteRegex = /\b([45])\s*days?\s*(?:per\s*week|a\s*week|\/week)?\s*on-?site\b/i;
  const configuredOfficeDaysRegex = new RegExp(
    `\\b(\\d+)\\s*days?\\s*(?:per\\s*week|a\\s*week|\\/week)?\\s*(?:in|at)?\\s*(?:the\\s*)?(?:office|on-?site)\\b`,
    "i"
  );
  // Workplace perks ("in-office snacks", "onsite gym") are neutral for office-day reads.
  const workModeText = neutralizeWorkplacePerkPhrases(d);
  const officeDayText = readOfficeDayWords(workModeText);
  const configuredOfficeDaysMatch = officeDayText.match(configuredOfficeDaysRegex);
  // Evidence is the posting's own words at the matched offset.
  const postingWords = (match: RegExpMatchArray): string => workModeText.slice(match.index, (match.index ?? 0) + match[0].length);
  const configuredOfficeDaysConflict = configuredOfficeDaysMatch !== null && (Number(configuredOfficeDaysMatch[1]) >= effectivePolicy.hardFailOfficeDaysPerWeek
    || Number(configuredOfficeDaysMatch[1]) > effectivePolicy.maxOfficeDaysPerWeek);
  if (configuredOfficeDaysConflict && onsiteException) {
    recordOnsiteException(`"${configuredOfficeDaysMatch ? postingWords(configuredOfficeDaysMatch) : ""}"`);
  } else if (configuredOfficeDaysMatch && configuredOfficeDaysConflict) {
    // A posting that offers a hybrid model is a hybrid with these office days: the quote is its sentence (gate-2026-12.1).
    const offersHybrid = OFFERED_HYBRID.test(withoutNonOfferedWorkModes(workModeText).replace(TECHNICAL_HYBRID, (m) => " ".repeat(m.length)));
    return makeReject(
      ["GATE_HIGH_OFFICE_DAYS"],
      [(offersHybrid ? sentenceContaining(descriptionCorpus(job), postingWords(configuredOfficeDaysMatch)) : null) ?? postingWords(configuredOfficeDaysMatch)],
      {
        office_days_min: Number(configuredOfficeDaysMatch[1]),
        office_days_max: Number(configuredOfficeDaysMatch[1]),
        ...(offersHybrid ? { workplace_type: "HYBRID" as const, attendance_basis: "EMPLOYER_STATED" as const } : {}),
      }
    );
  }
  // The count after the office ("in the office four days a week"), judged by the same thresholds.
  const officeFirst = findOfficeFirstDays(workModeText);
  const officeFirstConflict = officeFirst !== null && (officeFirst.max >= effectivePolicy.hardFailOfficeDaysPerWeek
    || officeFirst.max > effectivePolicy.maxOfficeDaysPerWeek);
  if (officeFirst && officeFirstConflict && onsiteException) {
    recordOnsiteException(`"${officeFirst.quote}"`);
  } else if (officeFirst && officeFirstConflict) {
    return makeReject(["GATE_HIGH_OFFICE_DAYS"], [officeFirst.quote], { office_days_min: officeFirst.min, office_days_max: officeFirst.max });
  }
  const hardOnsiteKeyword = hardOnsiteKw.find((kw) => workModeText.includes(kw));
  const hardOnsiteMatch = officeDayText.match(hardOnsiteRegex);
  const hardOnsiteWords = hardOnsiteMatch ? postingWords(hardOnsiteMatch) : undefined;
  const hardOnsiteDays = hardOnsiteKeyword?.match(/\b([45])\s*days?\b/i)?.[1] ?? hardOnsiteMatch?.[1];
  const hardOnsiteAllowedByAnswer =
    hardOnsiteDays !== undefined && effectivePolicy.maxOfficeDaysPerWeek >= Number(hardOnsiteDays);
  if ((hardOnsiteKeyword !== undefined || hardOnsiteMatch !== null) && !hardOnsiteAllowedByAnswer && onsiteException) {
    recordOnsiteException(`"${hardOnsiteKeyword ?? hardOnsiteWords ?? "on-site requirement"}"`);
  } else if ((hardOnsiteKeyword !== undefined || hardOnsiteMatch !== null) && !hardOnsiteAllowedByAnswer) {
    const evidenceKeyword = hardOnsiteKeyword ?? hardOnsiteWords ?? "on-site requirement";
    return makeReject(["GATE_HIGH_OFFICE_DAYS"], findEvidence(d, [evidenceKeyword]), { office_days_min: 4, office_days_max: 5 });
  }

  // Ambiguous office expectations produce NEEDS_VERIFICATION
  const ambiguousOfficeKw = [
    "office based", "office-based", "in-office", "in office",
    "office expectations", "workplace arrangement", "workplace expectations",
    "office to be evaluated", "partner discussions", "location flexible", "location tbd"
  ];
  const hasExplicitDays = hardOnsiteKw.some(k => workModeText.includes(k))
    || hardOnsiteRegex.test(officeDayText)
    || /\b[1-5]\s*(?:day|days)\s*(?:per week|a week|\/week)?\s*(?:in|at)?\s*(?:the\s*)?office/i.test(officeDayText)
    || d.includes("1 day/week") || d.includes("2 days/week") || d.includes("3 days/week")
    || d.includes("remote-first") || d.includes("fully remote") || d.includes("work from home");

  // A hybrid posting without an exact office-day count is explicitly accepted
  // by policy. Phrases such as "office expectations" commonly occur in those
  // postings as context and must not override the hybrid policy. They remain
  // verification clues only when the posting has no accepted remote/hybrid
  // work-mode signal at all.
  const hasAcceptedFlexibleWorkMode = /\bhybrid\b/i.test(d)
    || /\b(remote|remote-first|fully remote|work from home)\b/i.test(d)
    || wp === "REMOTE"
    || wp === "HYBRID";
  // An on-site exception already proved explicit on-site evidence, so "office-based"
  // wording ("Work Type: Office-based Working") is not ambiguous for that job.
  if (!hasExplicitDays && ambiguousOfficeKw.some(k => workModeText.includes(k)) && pendingVerifications.length === 0 && !hasAcceptedFlexibleWorkMode && !workability.onsiteExceptionApplied) {
    pendingVerifications.push({
      reason: "Workplace model ambiguous/unspecified; needs manual verification",
      verificationCode: "NEEDS_VERIFICATION_OFFICE_DAYS",
      facts: { office_days_min: null, office_days_max: null },
    });
  }

  // ── 4. Geographic restrictions ──
  const authorizedRegions = new Set(normalizeTerritories(effectivePolicy.authorizedRegions));
  const locationTerritories = normalizeTerritories(extractTerritories(String(job.location || "")));
  const explicitlyRemote = wp === "REMOTE" || /\b(fully\s+remote|remote[- ]first|remote\s+(?:position|role|job|work|opportunity)|work\s+from\s+home|work\s+remotely)\b/i.test(d);
  // Same remote United States location rule as evaluateWorkability.
  const usOnlyRemoteLocation = explicitlyRemote && isUnitedStatesOnlyLocation(loc);
  const remoteLocationTerritories = usOnlyRemoteLocation
    ? (postingOpensRemoteBeyondUnitedStates(d, [...authorizedRegions]) ? [] : ["UNITED_STATES"])
    : explicitlyRemote && /\b(remote|worldwide|global|anywhere)\b/i.test(loc)
      ? locationTerritories
      : [];
  const relevantLocationTerritories = explicitlyRemote ? remoteLocationTerritories : locationTerritories;
  const workerTerritoryRequirements = extractExplicitWorkerTerritoryRequirements(descriptionCorpus(job), {
    jobLocation: String(job.location || ""),
    authorizedRegions: [...authorizedRegions],
    splitIgnoringCase: true,
  });
  const disallowedLocationTerritories = relevantLocationTerritories.filter((territory) =>
    effectivePolicy.rejectExplicitForeignTerritory
    && authorizedRegions.size > 0
    && !isTerritoryAuthorized(territory, authorizedRegions)
  );
  const workerTerritoryEvaluation = evaluateWorkerTerritoryRequirements(
    workerTerritoryRequirements,
    [...authorizedRegions],
    effectivePolicy.rejectExplicitForeignTerritory,
  );
  const disallowedTerritories: string[] = [...workerTerritoryEvaluation.incompatibleTerritories];
  if (disallowedTerritories.length > 0 || workerTerritoryEvaluation.status === "INCOMPATIBLE") {
    const territory = disallowedTerritories[0] ?? workerTerritoryEvaluation.incompatibleTerritories[0] ?? "UNKNOWN";
    return makeReject(["WORK_AUTHORIZATION_INCOMPATIBLE"], [`Explicit worker-territory restriction: ${territory}${quotedRestrictionEvidence(workerTerritoryEvaluation)}`], {
      location_restriction: territory,
    });
  }
  const locationIncludesAuthorizedRegion = relevantLocationTerritories.some((territory) =>
    isTerritoryAuthorized(territory, authorizedRegions)
  );
  if (disallowedLocationTerritories.length > 0 && !locationIncludesAuthorizedRegion) {
    const territory = disallowedLocationTerritories[0] ?? "UNKNOWN";
    return makeReject([GATE_JOB_LOCATION_MISMATCH], [`Job location is outside the authorized region: ${territory}. Posting evidence: "${String(job.location || "").trim()}"`], {
      location_restriction: territory,
    });
  }
  if (workerTerritoryEvaluation.status === "NEEDS_VERIFICATION") {
    pendingVerifications.push({
      reason: "The posting lists worker-territory conditions whose alternatives are ambiguous",
      verificationCode: "NEEDS_VERIFICATION_HIRING_TERRITORY",
      facts: { location_restriction: null },
    });
  }
  // A hybrid or on-site role needs an office in a known country; without one, verify it.
  const officeTerritoryUnknown = !explicitlyRemote && (wp === "HYBRID" || wp === "ONSITE");
  if ((effectivePolicy.unknownWorkAuthorizationNeedsVerification || officeTerritoryUnknown)
    && relevantLocationTerritories.length === 0
    && workerTerritoryRequirements.length === 0) {
    pendingVerifications.push({
      reason: "Worker hiring territory is not established by employer or source evidence",
      verificationCode: "NEEDS_VERIFICATION_HIRING_TERRITORY",
      facts: { location_restriction: null },
    });
  }

  // ── 5. Lifestyle incompatibilities ──
  const lifestyleKw = ["shift work", "on-call rotation", "regular on-call", "24/7 support", "travel extensively", "frequent travel", "up to 50% travel", "up to 25% travel"];
  for (const kw of lifestyleKw) {
    if (d.includes(kw)) {
      const isShiftConflict = ["shift work"].includes(kw) && !effectivePolicy.shiftWorkAllowed;
      const isOnCallConflict = ["on-call rotation", "regular on-call", "24/7 support"].includes(kw) && !effectivePolicy.regularOnCallAllowed;
      const isTravelConflict = ["travel extensively", "frequent travel", "up to 50% travel", "up to 25% travel"].includes(kw) && !effectivePolicy.frequentTravelAllowed;
      if (!isShiftConflict && !isOnCallConflict && !isTravelConflict) continue;
      const evidence = findNonNegatedEvidence(d, [kw]);
      if (evidence.length === 0) continue; // Negated or optional occurrence

      // Filter out retrospective/historical on-call experience ("has been on-call previously", "leadership through incidents")
      let activeEvidence = evidence;
      if (isOnCallConflict) {
        activeEvidence = evidence.filter((snippet) => {
          const lower = snippet.toLowerCase();
          const isHistorical =
            /\b(?:previously|prior\s+experience|has\s+been|past\s+experience|experience\s+(?:participating|with|in))\s+(?:on[- ]call|an\s+on[- ]call)/i.test(lower) ||
            /\b(?:leadership|experience)\s+(?:through|with|during)\s+production\s+incidents\b/i.test(lower);
          return !isHistorical;
        });
        if (activeEvidence.length === 0) continue;
      }

      const travelPct = kw.includes("50%") ? 50 : kw.includes("25%") ? 25 : null;
      const hasTravelAnswer = answerContext?.overrides.travelPercentageCap !== null
        && answerContext?.overrides.travelPercentageCap !== undefined
        || isVerificationAnswerProvided(answerContext, VERIFICATION_ANSWER_KEYS.travelPercentage);
      if (hasTravelAnswer && travelPct === null) {
        pendingVerifications.push({
          reason: "Travel expectation is stated without a deterministic percentage; needs manual verification",
          verificationCode: "NEEDS_VERIFICATION_TRAVEL",
          facts: { travel_pct_max: null },
        });
        continue;
      }
      // A numeric travel requirement has already been checked against the
      // answer-adjusted maxTravelPct above; do not apply the legacy generic
      // frequent-travel reject a second time.
      if (hasTravelAnswer && travelPct !== null) continue;
      // A stated percentage within the configured limit is not a conflict.
      if (isTravelConflict && travelPct !== null && travelPct <= effectivePolicy.maxTravelPct) continue;
      const lifestyleCode = isShiftConflict
        ? GATE_SHIFT_WORK_REQUIRED
        : isOnCallConflict
          ? GATE_ON_CALL_REQUIRED
          : GATE_TRAVEL_ABOVE_LIMIT;
      const lifestyleEvidence = lifestyleCode === GATE_TRAVEL_ABOVE_LIMIT
        ? [travelAboveLimitEvidence(effectivePolicy.maxTravelPct, travelPct), ...activeEvidence]
        : activeEvidence;
      return makeReject([lifestyleCode], lifestyleEvidence, { travel_pct_max: travelPct });
    }
  }

  // ── 6. Sales / Client-facing ──
  // Owner decision 2026-11-25 (gate-2026-11.7, decision #213): a bare customer-engagement or pre-sales duty phrase
  // ("own the customer journey", "works with the pre-sales team", "sales engineering experience") is not a
  // workability fact. It lowers the rank (role-shape CUSTOMER_FACING_DELIVERY) and never rejects. A hard reject needs
  // explicit evidence: a stated quota, sales target, commission-based pay or cold outbound duty, a pre-sales or
  // forward-deployed title, or an interaction share over the cap (the rules above and below).
  const explicitSalesDuty = effectivePolicy.externalClientPrimaryAllowed ? null : findExplicitSalesDuty(d);
  if (explicitSalesDuty) {
    return makeReject(["GATE_HIGH_INTERACTION"], [`Explicit sales-target duty: "${explicitSalesDuty}"`]);
  }
  // Bare keywords "sales engineering", "presales" and "pre-sales" are no longer here (same decision); the keywords below
  // are unchanged and still reject on the phrase alone (reported to the owner).
  const highInteractionKw = ["client relationship management", "manage large teams", "escalations manager"];
  const targetTechnicalClientRole = isTechnicalRole(job.title || "", d).isTechnical
    && /\barchitect\b/i.test(t)
    && /\b(?:ai|ml|genai|machine learning|data|bioinformatics|genomics|regtech|legaltech|quant|fintech|trading|market data|software|cloud|technology)\b/i.test(`${t}\n${d}`)
    && hasTechnicalArchitectureDutyEvidence(d);
  for (const kw of highInteractionKw) {
    if (d.includes(kw) && !effectivePolicy.externalClientPrimaryAllowed) {
      const evidence = findNonNegatedEvidence(d, [kw]);
      if (evidence.length === 0) continue;
      if (targetTechnicalClientRole && interactionPct !== null && interactionPct <= effectivePolicy.maximumInteractionPct) {
        continue;
      }
      if (targetTechnicalClientRole && interactionPct === null) {
        // Owner-reviewed exception: substantive AI/data architects may advance
        // when a posting omits an interaction percentage. An explicit share over
        // the configured cap is still rejected by the earlier ratio gate.
        continue;
      }
      return makeReject(["GATE_HIGH_INTERACTION"], evidence);
    }
  }

  // ── 7. Hardware / SRE / Construction ──
  const hardwareStrictTitle = ["hardware", "hardware architect", "gpu hardware", "gpu architect", "infrastructure data center", "sre", "site reliability", "construction"];
  const hardwareStrictDesc = ["hardware engineering", "infrastructure data center", "data center construction", "construction project"];
  for (const kw of hardwareStrictTitle) {
    if (t.includes(kw)) {
      return makeReject(["GATE_HARDWARE_INFRASTRUCTURE"], [`Title contains: "${kw}"`]);
    }
  }
  for (const kw of hardwareStrictDesc) {
    if (d.includes(kw)) {
      return makeReject(["GATE_HARDWARE_INFRASTRUCTURE"], findEvidence(d, [kw]));
    }
  }

  // ── 8. FDE (Forward Deployed Engineering) ──
  // Check title or explicit role identity rather than arbitrary description mentions.
  if (isFdeTitle || isFdeRoleIdentity) {
    const titleMatch = (job.title || "").match(/\b(?:fde|forward[- ]deployed(?:\s+(?:software\s+)?(?:engineer(?:ing)?|architect|specialist|lead|manager|director))?)\b/i);
    return makeReject(["GATE_OUT_OF_SCOPE_DOMAIN"], [titleMatch ? `FDE title: "${titleMatch[0]}"` : `FDE role identity detected in description for "${job.title}"`]);
  }

  // Employer category alone is not a career conflict. Generic advisory roles
  // remain excluded by isConsultancyRole; technical target roles are judged by
  // their function, domain, and explicit workability evidence.

  // ── 9. IT Outsourcing ──
  const outsourcingKw = ["deployed to client", "work for our clients", "hired resource"];
  if (c.includes("red hat") || outsourcingKw.some(k => d.includes(k))) {
    const found = c.includes("red hat") ? [`Company: "red hat"`] : findEvidence(d, outsourcingKw.filter(k => d.includes(k)));
    return makeReject(["GATE_OUTSOURCING"], found);
  }

  // Contract status is governed by the workability policy. A title or recruiter
  // mention alone is not a career rejection.

  // ── 11. Heavy management / Kitchen-sink ──
  const mgmtKw = ["manage large teams", "manage client teams", "manage client expectations", "client relationship management"];
  for (const kw of mgmtKw) {
    if (d.includes(kw) && !effectivePolicy.peopleManagementPrimaryAllowed) {
      return makeReject(["GATE_HEAVY_MANAGEMENT"], findEvidence(d, [kw]));
    }
  }
  let rolesCount = 0;
  if (d.includes("project manager") || d.includes("scrum master") || d.includes("project management")) rolesCount++;
  if (d.includes("people manager") || d.includes("people management") || d.includes("line manager")) rolesCount++;
  if (d.includes("client manager") || d.includes("delivery manager") || d.includes("account manager")) rolesCount++;
  if (d.includes("architect") || d.includes("architecture")) rolesCount++;
  if (d.includes("developer") || d.includes("engineer")) rolesCount++;
  if (rolesCount >= 4) {
    return makeReject(["GATE_KITCHEN_SINK"], [`Role combines ${rolesCount} distinct function types`]);
  }

  // ── 13. Pure Governance / Zero Technical Work Guard ──
  const pureGovKw = ["zero hands-on", "zero technical work", "steering committees", "vendor steering", "political change management"];
  for (const kw of pureGovKw) {
    if (d.includes(kw) || t.includes(kw)) {
      // A keyword only in the title quotes the title (posting text); one in the description quotes the description.
      const governanceEvidence = d.includes(kw) ? findEvidence(d, [kw]) : [`Job title: "${(job.title || "").trim()}"`];
      return makeReject(["GATE_PURE_GOVERNANCE_ZERO_BUILD"], governanceEvidence);
    }
  }

  // ── 14. Universal Negative Domain Exclusions ──
  // Payments is neutral (owner decision, gate-2026-11.11): no payments title is rejected here,
  // and none is preferred anywhere.
  const universalNegativeKw = ["consumer lending"];
  for (const kw of universalNegativeKw) {
    if (t.includes(kw)) {
      return makeReject(["GATE_OUT_OF_SCOPE_DOMAIN"], [`Universal negative domain in title: "${kw}"`]);
    }
  }

  // ── 15. TWO-AXIS PREQUALIFICATION ──
  // Axis 2: Target Domain Validation
  const aiDataShortRegex = /\b(?:ai|ml|nlp|llm|rag)\b/i;
  const targetDomainPhrases = [
    "artificial intelligence", "machine learning", "data engineering", "data pipeline",
    "data warehouse", "etl", "sql", "quantitative", "quantitative research", "time-series",
    "time series", "portfolio analytics", "algorithmic trading", "market microstructure",
    "trading systems", "fintech", "order book", "computational biology", "bioinformatics",
    "cheminformatics", "genomics", "drug discovery", "clinical trial", "regtech",
    "legaltech", "fraud detection", "kyc", "aml", "compliance automation",
    "contract analytics", "digital trust", "deep learning", "agentic", "market data",
    "data governance", "reference data", "master data", "knowledge graph", "knowledge graphs", "ontology", "ontologies", "data product", "data contract", "data model", "data quality", "data lineage", "data controls", "metadata", "transaction platform",
    "trading infrastructure", "software development", "software platform", "data science", "data analytics", "business intelligence", "data platform", "data architecture", "technology transformation", "digital transformation", "data transformation", "technical program", "technical project",
    "cloud", "cloud infrastructure", "cloud architecture", "solutions architect", "enterprise architect", "cloud architect", "microservices", "software architecture", "technical delivery", "techno-functional", "devops", "platform engineering", "engineering delivery", "systems architecture", "hands-on architecture", "technical discovery", "hands-on engineering",
    "technical transformation", "engineering transformation", "devops modernization", "cloud migration", "technical deployment", "technical client deployment", "systems engineering", "systems engineer", "data engineer", "data scientist", "data platform", "lakehouse", "ai engineer", "ml engineer", "machine learning engineer", "high-throughput", "core infrastructure"
  ];
  const hasDomainRelevance = aiDataShortRegex.test(t) || aiDataShortRegex.test(d) ||
    targetDomainPhrases.some(kw => t.includes(kw) || d.includes(kw)) ||
    (/\bproduct\s+(?:manager|owner|lead|director)\b/i.test(t)
      && hasProductTechnicalDutyEvidence(d)
      && /\b(?:ai|ml|genai|machine learning|generative ai|llm|large language model|data|analytics?)\b/i.test(`${t}\n${d}`));

  // Axis 2 is not a hard gate either. A role without an AI/data signal can
  // still fit a lane (legal, health, markets) and the candidate's experience;
  // lane routing decides, and unrouted jobs end as SKIP/UNCLASSIFIED.
  void hasDomainRelevance;

  // ── All deterministic gates passed ──
  if (pendingVerifications.length > 0) {
    const codes = [...new Set(pendingVerifications.flatMap(getPendingVerificationCodes))];
    const reasons = [...new Set(pendingVerifications.map((pending) => pending.reason))];
    const facts = Object.assign({}, ...pendingVerifications.map((pending) => pending.facts ?? {}));
    return makeVerification(codes, [...reasons, ...exceptionEvidence], facts);
  }

  const passed = makePass(workability.facts);
  return exceptionEvidence.length > 0 ? { ...passed, evidence_quotes: exceptionEvidence } : passed;
}

/**
 * The stored codes of a pending verification. Each verification names its own open fact
 * (gate-2026-11.4); before, every reason other than an unknown work mode was labelled
 * NEEDS_VERIFICATION_OFFICE_DAYS, so a hiring-territory or travel check showed as an
 * office-days check. Every code here is routable (src/pipeline/verificationRouting.ts).
 */
interface PendingVerification {
  readonly reason: string;
  readonly reasonCode?: string;
  readonly verificationCode?: WorkabilityVerificationCode;
  readonly facts?: Partial<GateResult["workability_facts"]>;
}

function getPendingVerificationCodes(pending: PendingVerification): string[] {
  if (pending.reasonCode === "GATE_UNKNOWN_WORK_MODE") return ["GATE_UNKNOWN_WORK_MODE", "NEEDS_VERIFICATION"];
  if (pending.reasonCode === "GATE_HIGH_INTERACTION") return ["GATE_HIGH_INTERACTION", "NEEDS_VERIFICATION"];
  if (!pending.verificationCode) {
    throw new Error(`Gate verification without an open-fact code (reason code ${pending.reasonCode ?? "none"})`);
  }
  return ["NEEDS_VERIFICATION", pending.verificationCode];
}

// One entry per lane in config/lanes/registry.yml; the AI evaluation prompts list every lane from here.
export const MULTI_LANE_SCORECARDS: Readonly<Record<TargetLaneKey, { description: string; criteria: string }>> = {
  HEALTH_BIO_PHARMA: {
    description: "Life sciences, health and scientific ML",
    criteria: "Requires evidence of pharma, bioinformatics, biotech, or medical research domain AND a substantive AI/ML/data engineering function."
  },
  LEGAL_REGTECH: {
    description: "LegalTech, RegTech, fraud and digital trust",
    criteria: "Requires evidence of compliance, regulatory tech, fraud detection, KYC/AML, or legal domain AND a substantive AI/ML/data engineering function."
  },
  INVESTMENT_MARKETS_FINTECH: {
    description: "Investment management, asset management, wealth management, public markets, institutional investing, WealthTech, and market infrastructure.",
    criteria: "Must contain substantive AI, ML, quantitative research, time-series modelling, investment-data engineering, portfolio/risk analytics, research automation, or technical architecture work (sector membership alone is insufficient). Excludes payments, cards, merchant acquiring, remittance, BNPL, consumer lending, corporate finance, treasury, M&A, private equity, investment banking, deal advisory, and unrelated fintech."
  },
  CORE_AI_DATA: {
    description: "General AI/data platforms and ML architecture",
    criteria: "General lane. Requires evidence of strong AI/Data platforms, ML architecture, or agentic workflows."
  },
  SOCIAL_IMPACT_MULTILATERAL: {
    description: "Multilateral, public-sector and social-impact technology",
    criteria: "Requires a multilateral, government, non-profit, climate or digital-public-infrastructure context AND a substantive technical, data or AI function."
  },
  UNIVERSITY_AI_RESEARCH: {
    description: "University and research-institute AI research",
    criteria: "Requires an academic institution, research institute or university laboratory context AND AI, machine learning or research engineering work."
  },
  TECHNICAL_PRODUCT_TRANSFORMATION: {
    description: "Technical product, programme and transformation leadership",
    criteria: "Requires a product management or ownership, technical programme/project delivery, transformation leadership or product policy function AND a technology, data or AI component. Sector membership alone is insufficient."
  },
  INVESTIGATIONS_ENFORCEMENT: {
    description: "Investigations, enforcement and forensic roles",
    criteria: "Requires an investigation, enforcement, forensic or fraud/financial-crime investigation function in a regulatory, statutory or compliance context."
  }
};

export const LANE_VOCABULARIES = {
  CORE_AI_DATA: {
    positive: ["machine learning engineer", "applied ai engineer", "research engineer", "applied scientist", "data scientist", "ml platform engineer", "ai evaluation engineer", "agent or rag engineer", "data/ai platform architect", "model evaluation", "training-data"],
    negative: ["presales", "solutions consulting", "customer success", "fde", "technical account management", "programme governance", "people-management-heavy"]
  },
  LEGAL_REGTECH: {
    positive: ["legal ai", "legaltech", "regulatory technology", "claims and disputes technology", "legal knowledge engineering", "fraud", "scams", "financial crime", "aml", "kyc", "compliance automation", "digital trust", "legal nlp", "document intelligence", "knowledge graphs"],
    negative: ["traditional legal", "compliance operations", "attorney", "paralegal"]
  },
  HEALTH_BIO_PHARMA: {
    positive: ["computational biology", "bioinformatics", "scientific ml", "cheminformatics", "clinical nlp", "healthcare data science", "medical ai", "imaging", "research software engineering", "health-data platforms", "pharmaceutical ai", "data engineering", "healthcare models"],
    negative: ["laboratory-bound", "patient-facing", "clinical-operations", "wet lab"]
  },
  INVESTMENT_MARKETS_FINTECH: {
    positive: ["quantitative research", "time-series ml", "investment-data engineering", "portfolio analytics", "optimisation", "risk modelling", "trading technology", "market-data platforms", "investment-research automation", "wealthtech", "investtech", "asset/fund-management ai", "digital-asset analytics", "custody", "trading infrastructure"],
    negative: ["payments", "cards", "consumer lending", "bnpl", "corporate finance", "treasury", "m&a", "private equity", "investment banking", "deal advisory", "fundraising", "generic commercial banking", "retail banking"]
  }
};

// Independent Axis: Neurodivergent-Friendliness (0-100)
export const ND_FRIENDLY_DIMENSIONS = {
  highSupportiveFactors: [
    "Clear, direct, and written communication mentioned",
    "Asynchronous work patterns (Slack/written spec first)",
    "Protected focus blocks (e.g., 'No-meeting Wednesdays', 'Deep Work')",
    "Results-Oriented Work Environment (ROWE)",
    "Remote-first or explicit low office attendance (0-2 days)",
    "Strong global ND or disability inclusion program (e.g., AstraZeneca, Microsoft, SAP, IBM)"
  ],
  redFlags: [
    "Open office environment explicitly mentioned",
    "Heavy emphasis on 'highly collaborative physical workspaces' or 'constant video calls'",
    "Mandatory social team-bonding"
  ]
};

// Independent Axis: Politics & Stress Risk (0-100)
export const POLITICS_STRESS_RISK_DIMENSIONS = {
  highRiskFactors: [
    "High corporate politics, backchannel alignment, and unwritten rules",
    "Frequent presentation/storytelling to steer committees",
    "Managing stakeholders without direct authority ('highly matrixed')",
    "Wearing dual hats as both a technical specialist and a sales/client-facing representative",
    "Buzzword: 'Fast-paced, dynamic environment' (Minor penalty unless combined with other flags)",
    "Buzzword: 'Thrive under pressure' or 'Comfortable with ambiguity'",
    "Buzzword: 'Wear many hats' or 'Roll up your sleeves' (High context-switching)",
    "Buzzword: 'Work hard, play hard' (Boundary bleed)",
    "Over-emphasis on Agile/Scrum ceremonies, daily standups, and constant collaboration"
  ],
  protectiveFactors: [
    "Clear KPIs, deliverables, and role boundaries",
    "High technical autonomy with SME authority",
    "Low cross-departmental coordination overhead",
    "Stable product roadmap (not constant pivot fire drills)",
    "Technical-first leadership (engineers managing engineers)"
  ]
};
