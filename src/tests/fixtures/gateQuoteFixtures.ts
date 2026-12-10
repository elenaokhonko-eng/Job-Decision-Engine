import type { PersistedRequirement } from "../../pipeline/hardGate.js";

/**
 * Invented jobs only (gate-2026-12.3). One fixture per hard-rejection code (and per way a code is produced). `expected` is what the
 * gate decided before gate-2026-12.3 (status and codes); the evidence test proves the new evidence changed nothing else.
 * `trigger` is the posting text that must be the evidence: a sentence of the description, or a field (title, employer, location).
 */
export interface GateQuoteFixture {
  readonly name: string;
  readonly job: {
    readonly title: string;
    readonly company_name: string;
    readonly description: string;
    readonly location: string;
    readonly workplace_type: string | null;
    readonly employment_type: string | null;
    readonly compensation_raw: string | null;
  };
  readonly requirements?: readonly PersistedRequirement[];
  readonly stage3Preferences?: Record<string, unknown>;
  readonly expected: { readonly status: "HARD_REJECT" | "NEEDS_VERIFICATION" | "PASS"; readonly codes: readonly string[] };
  /** The evidence lines the rejection must store, in order (a sentence of the description, or a field line). */
  readonly evidence?: readonly string[];
  /** The trigger term every evidence line must contain (for a sentence longer than 300 characters, the window must still hold it). */
  readonly trigger?: string;
}

const FILLER_A = "Build data pipelines and evaluation tooling for an internal analytics platform.";
const FILLER_B = "You will work with a small team of engineers and write production Python.";
const FILLER_C = "We offer learning budgets and flexible leave.";

function job(over: Partial<GateQuoteFixture["job"]> & { sentence?: string; before?: string; after?: string }): GateQuoteFixture["job"] {
  const { sentence, before, after, ...rest } = over;
  const middle = sentence ? [sentence] : [];
  return {
    title: "Data Platform Engineer",
    company_name: "Example Analytics",
    location: "Singapore",
    workplace_type: "REMOTE",
    employment_type: "PERMANENT",
    compensation_raw: null,
    description: [before ?? FILLER_A, ...middle, after ?? FILLER_B, FILLER_C].join(" "),
    ...rest,
  };
}

function requirement(type: string, quote: string | null, text = "Extracted engine wording for the requirement.", structured: Record<string, unknown> | null = null): PersistedRequirement {
  return {
    requirement_key: `${type.toLowerCase()}-1`,
    requirement_type: type,
    importance: "REQUIRED",
    requirement_text: text,
    quote_text: quote,
    structured_value: structured,
  };
}

const LONG_LEAD = "The team keeps a long and detailed rota that is described at length in many words ".repeat(7).trim();
const LONG_TAIL = " afterwards a lengthy handover note is written for the next person on the rota and filed away with care and".repeat(4).trim() + " so on.";
const TRAVEL_SENTENCE = "The role needs up to 40% travel to customer sites each quarter.";
const OFFICE_SENTENCE = "You will be in the office four days a week.";
const ONCALL_SENTENCE = "Engineers join a regular on-call rotation for production incidents.";
const SHIFT_SENTENCE = "This position involves shift work across weekends.";
const GOVERNANCE_SENTENCE = "The role has zero hands-on delivery and chairs the vendor steering group.";
const MANAGEMENT_SENTENCE = "You will manage client teams across several regions.";
const LARGE_TEAMS_SENTENCE = "You will manage large teams across several regions.";
const HARDWARE_SENTENCE = "Day to day you lead hardware engineering for the new site.";
const OUTSOURCING_SENTENCE = "Staff will work for our clients on their premises.";
const BUILDING_SENTENCE = "Only 20% hands-on work is expected, the rest is coordination.";
const INTERACTION_SENTENCE = "About 80% of the role is customer-facing.";
const SALES_SENTENCE = "The role carries a quarterly quota and commission on closed deals.";
const AGENCY_SENTENCE = "You will be employed by our staffing agency and placed with a partner.";
const SALARY_SENTENCE = "The pay is SGD 5,000 - 6,000 per month gross base salary.";
const AUTH_SENTENCE = "Applicants must be authorized to work in the United States.";

export const GATE_QUOTE_FIXTURES: readonly GateQuoteFixture[] = [
  {
    name: "excluded employer by name (short name)",
    job: job({ company_name: "AIA Singapore" }),
    stage3Preferences: { watchlist: { excluded_employers: ["AIA"] } },
    expected: { status: "HARD_REJECT", codes: ["GATE_EXCLUDED_EMPLOYER"] },
    evidence: ['Employer name (matches the excluded-employer list): "AIA Singapore"'],
  },
  {
    name: "excluded employer by name (long name)",
    job: job({ company_name: "Blocked Holdings Pte Ltd" }),
    stage3Preferences: { watchlist: { excluded_employers: ["Blocked Holdings"] } },
    expected: { status: "HARD_REJECT", codes: ["GATE_EXCLUDED_EMPLOYER"] },
    evidence: ['Employer name (matches the excluded-employer list): "Blocked Holdings Pte Ltd"'],
  },
  {
    name: "excluded staffing model quotes the sentence",
    job: job({ sentence: AGENCY_SENTENCE, after: "Our recruitment agency works with several partner firms." }),
    stage3Preferences: { watchlist: { excluded_operating_models: ["STAFFING_AGENCY_EMPLOYMENT"] } },
    expected: { status: "HARD_REJECT", codes: ["GATE_EXCLUDED_EMPLOYER"] },
    evidence: [AGENCY_SENTENCE],
  },
  {
    name: "compensation below the floor quotes the salary sentence",
    job: job({ company_name: "Northern University", sentence: SALARY_SENTENCE, compensation_raw: "SGD 5,000 - 6,000 per month gross base salary" }),
    stage3Preferences: { compensation: { target_salary_basis: "GROSS", commercial_min_annual_sgd: 240000, university_research_min_annual_sgd: 240000, mission_multilateral_min_annual_sgd: 240000, disposition_below_floor: "HARD_REJECT" } },
    expected: { status: "HARD_REJECT", codes: ["COMPENSATION_BELOW_USER_FLOOR"] },
    evidence: [SALARY_SENTENCE],
  },
  {
    name: "compensation below the floor, posting silent: the listing's compensation field",
    job: job({ company_name: "Northern University", compensation_raw: "SGD 5,000 - 6,000 per month gross base salary" }),
    stage3Preferences: { compensation: { target_salary_basis: "GROSS", commercial_min_annual_sgd: 240000, university_research_min_annual_sgd: 240000, mission_multilateral_min_annual_sgd: 240000, disposition_below_floor: "HARD_REJECT" } },
    expected: { status: "HARD_REJECT", codes: ["COMPENSATION_BELOW_USER_FLOOR"] },
    evidence: ['Listed compensation: "SGD 5,000 - 6,000 per month gross base salary"'],
  },
  {
    name: "non-target title family (title line)",
    job: job({ title: "Senior Accountant" }),
    expected: { status: "HARD_REJECT", codes: ["NON_TARGET_ROLE_FAMILY", "GATE_OUT_OF_SCOPE_DOMAIN"] },
    evidence: ['Job title: "Senior Accountant"'],
  },
  {
    name: "pre-sales title (title line)",
    job: job({ title: "Pre-Sales Quillfeather Specialist" }),
    expected: { status: "HARD_REJECT", codes: ["GATE_HIGH_INTERACTION"] },
    evidence: ['Job title: "Pre-Sales Quillfeather Specialist"'],
  },
  {
    name: "forward-deployed title (title line)",
    job: job({ title: "Forward Deployed Engineer" }),
    expected: { status: "HARD_REJECT", codes: ["GATE_HIGH_INTERACTION", "GATE_OUT_OF_SCOPE_DOMAIN"] },
    evidence: ['Job title: "Forward Deployed Engineer"'],
  },
  {
    name: "travel percentage in the description",
    job: job({ sentence: TRAVEL_SENTENCE }),
    expected: { status: "HARD_REJECT", codes: ["GATE_TRAVEL_ABOVE_LIMIT"] },
    evidence: [TRAVEL_SENTENCE],
  },
  {
    name: "travel percentage in a persisted requirement with two sentences",
    job: job({}),
    requirements: [requirement("TRAVEL", `We value teamwork. ${TRAVEL_SENTENCE}`)],
    expected: { status: "HARD_REJECT", codes: ["GATE_TRAVEL_ABOVE_LIMIT"] },
    evidence: [TRAVEL_SENTENCE],
  },
  {
    name: "office days in the description",
    job: job({ sentence: OFFICE_SENTENCE, workplace_type: "HYBRID" }),
    expected: { status: "HARD_REJECT", codes: ["GATE_HIGH_OFFICE_DAYS"] },
    evidence: [OFFICE_SENTENCE],
  },
  {
    name: "office days in a persisted requirement",
    job: job({ workplace_type: "HYBRID" }),
    requirements: [requirement("OFFICE_DAYS", "Hybrid with five days in the office each week.", "Hybrid", { office_days_per_week: 5 })],
    expected: { status: "HARD_REJECT", codes: ["UNWORKABLE_LOCATION_MODEL", "GATE_HIGH_OFFICE_DAYS"] },
    evidence: ["Hybrid with five days in the office each week."],
  },
  {
    name: "on-call in the description",
    job: job({ sentence: ONCALL_SENTENCE }),
    expected: { status: "HARD_REJECT", codes: ["GATE_ON_CALL_REQUIRED"] },
    evidence: [ONCALL_SENTENCE],
  },
  {
    name: "on-call in a persisted requirement",
    job: job({}),
    requirements: [requirement("ON_CALL", `Pager duty is shared. ${ONCALL_SENTENCE}`)],
    expected: { status: "HARD_REJECT", codes: ["GATE_ON_CALL_REQUIRED"] },
    evidence: [ONCALL_SENTENCE],
  },
  {
    name: "shift work in the description",
    job: job({ sentence: SHIFT_SENTENCE }),
    expected: { status: "HARD_REJECT", codes: ["GATE_SHIFT_WORK_REQUIRED"] },
    evidence: [SHIFT_SENTENCE],
  },
  {
    name: "work authorization in the description",
    job: job({ sentence: AUTH_SENTENCE, location: "Remote" }),
    expected: { status: "HARD_REJECT", codes: ["WORK_AUTHORIZATION_INCOMPATIBLE"] },
    evidence: [AUTH_SENTENCE],
  },
  {
    name: "pure governance (description)",
    job: job({ sentence: GOVERNANCE_SENTENCE }),
    expected: { status: "HARD_REJECT", codes: ["GATE_PURE_GOVERNANCE_ZERO_BUILD"] },
    evidence: [GOVERNANCE_SENTENCE],
  },
  {
    name: "high interaction by a management phrase (description)",
    job: job({ sentence: LARGE_TEAMS_SENTENCE }),
    expected: { status: "HARD_REJECT", codes: ["GATE_HIGH_INTERACTION"] },
    evidence: [LARGE_TEAMS_SENTENCE],
  },
  {
    name: "heavy management (description)",
    job: job({ sentence: MANAGEMENT_SENTENCE }),
    expected: { status: "HARD_REJECT", codes: ["GATE_HEAVY_MANAGEMENT"] },
    evidence: [MANAGEMENT_SENTENCE],
  },
  {
    name: "hardware infrastructure (description)",
    job: job({ sentence: HARDWARE_SENTENCE }),
    expected: { status: "HARD_REJECT", codes: ["GATE_HARDWARE_INFRASTRUCTURE"] },
    evidence: [HARDWARE_SENTENCE],
  },
  {
    name: "outsourcing (description)",
    job: job({ sentence: OUTSOURCING_SENTENCE }),
    expected: { status: "HARD_REJECT", codes: ["GATE_OUTSOURCING"] },
    evidence: [OUTSOURCING_SENTENCE],
  },
  {
    name: "building share below the floor (description)",
    job: job({ sentence: BUILDING_SENTENCE }),
    expected: { status: "HARD_REJECT", codes: ["GATE_BUILDING_RESEARCH_RATIO"] },
    evidence: [BUILDING_SENTENCE],
  },
  {
    name: "building share in a persisted requirement",
    job: job({}),
    requirements: [requirement("RESPONSIBILITY", "Only 20% of the time is hands-on, the rest is coordination.", "Engine wording", { building_research_pct: 20 })],
    expected: { status: "HARD_REJECT", codes: ["GATE_BUILDING_RESEARCH_RATIO"] },
    evidence: ["Only 20% of the time is hands-on, the rest is coordination."],
  },
  {
    name: "interaction share above the cap (description)",
    job: job({ sentence: INTERACTION_SENTENCE }),
    expected: { status: "HARD_REJECT", codes: ["GATE_HIGH_INTERACTION"] },
    evidence: [INTERACTION_SENTENCE],
  },
  {
    name: "explicit sales target (description)",
    job: job({ sentence: SALES_SENTENCE }),
    expected: { status: "HARD_REJECT", codes: ["GATE_HIGH_INTERACTION"] },
    evidence: [SALES_SENTENCE],
  },
  {
    name: "fully on-site statement in the description",
    job: job({ sentence: "This position is fully on-site at our office.", workplace_type: null, location: "Singapore" }),
    expected: { status: "HARD_REJECT", codes: ["UNWORKABLE_LOCATION_MODEL", "GATE_HIGH_OFFICE_DAYS"] },
    evidence: ["This position is fully on-site at our office."],
  },
  {
    name: "five days on-site keyword in the description",
    job: job({ sentence: "Expect 5 days on-site every week.", workplace_type: "HYBRID" }),
    expected: { status: "HARD_REJECT", codes: ["UNWORKABLE_LOCATION_MODEL", "GATE_HIGH_OFFICE_DAYS"] },
    evidence: ["Expect 5 days on-site every week."],
  },
  {
    name: "on-site only work mode in a persisted requirement",
    job: job({ workplace_type: "HYBRID" }),
    requirements: [requirement("WORK_MODE", "This is an on-site only role. Relocation help is offered.")],
    expected: { status: "HARD_REJECT", codes: ["GATE_HIGH_OFFICE_DAYS", "UNWORKABLE_LOCATION_MODEL"] },
    evidence: ["This is an on-site only role."],
  },
  {
    name: "shift work in a persisted requirement",
    job: job({}),
    requirements: [requirement("SHIFT_WORK", `We run a follow-the-sun desk. ${SHIFT_SENTENCE}`)],
    expected: { status: "HARD_REJECT", codes: ["GATE_SHIFT_WORK_REQUIRED"] },
    evidence: [SHIFT_SENTENCE],
  },
  {
    name: "work authorization in a persisted requirement",
    job: job({ location: "Remote" }),
    requirements: [requirement("WORK_AUTH", `Benefits start on day one. ${AUTH_SENTENCE}`)],
    expected: { status: "HARD_REJECT", codes: ["WORK_AUTHORIZATION_INCOMPATIBLE"] },
    evidence: [AUTH_SENTENCE],
  },
  {
    name: "interaction share in a persisted requirement",
    job: job({}),
    requirements: [requirement("RESPONSIBILITY", "Roughly 80% of the role is client-facing work.", "Engine wording", { interaction_pct: 80 })],
    expected: { status: "HARD_REJECT", codes: ["GATE_HIGH_INTERACTION"] },
    evidence: ["Roughly 80% of the role is client-facing work."],
  },
  {
    name: "travel share in a persisted requirement's structured value",
    job: job({}),
    requirements: [requirement("RESPONSIBILITY", "Travel is part of the job. Expect roughly 45% travel.", "Engine wording", { max_travel_pct: 45 })],
    expected: { status: "HARD_REJECT", codes: ["GATE_TRAVEL_ABOVE_LIMIT"] },
    evidence: ["Expect roughly 45% travel."],
  },
  {
    name: "site-reliability title (title line)",
    job: job({ title: "Site Reliability Engineer" }),
    expected: { status: "HARD_REJECT", codes: ["NON_TARGET_ROLE_FAMILY", "GATE_OUT_OF_SCOPE_DOMAIN"] },
    evidence: ['Job title: "Site Reliability Engineer"'],
  },
  {
    name: "outsourcing by employer name (employer line)",
    // The outsourcing rule is keyed on this employer name (criteria.ts), so the real name is used here and nowhere else.
    job: job({ company_name: "Red Hat Pte Ltd" }),
    expected: { status: "HARD_REJECT", codes: ["GATE_OUTSOURCING"] },
    evidence: ['Employer name: "Red Hat Pte Ltd"'],
  },
  {
    name: "consumer lending title (title line)",
    job: job({ title: "Consumer Lending Data Scientist" }),
    expected: { status: "HARD_REJECT", codes: ["GATE_OUT_OF_SCOPE_DOMAIN"] },
    evidence: ['Job title: "Consumer Lending Data Scientist"'],
  },
  {
    name: "a very long sentence is quoted as a verbatim window of at most 300 characters",
    job: job({ sentence: `${"The team keeps a long and detailed rota that is described at length in many words ".repeat(5)}and engineers join a regular on-call rotation for production incidents ${"after which a lengthy handover note is written for the next person on the rota ".repeat(4)}and so on.` }),
    expected: { status: "HARD_REJECT", codes: ["GATE_ON_CALL_REQUIRED"] },
  },
  {
    name: "a long sentence: the 60% travel trigger sits past character 500",
    job: job({ sentence: `${LONG_LEAD} and the role needs up to 60% travel to customer sites each quarter, ${LONG_TAIL}` }),
    expected: { status: "HARD_REJECT", codes: ["GATE_TRAVEL_ABOVE_LIMIT"] },
    trigger: "60% travel",
  },
  {
    name: "a long sentence: the residency trigger sits past character 500",
    job: job({ location: "Remote", sentence: `${LONG_LEAD} and candidates must reside in Germany for tax reasons, ${LONG_TAIL}` }),
    stage3Preferences: { mobility: { employment_home_base: "SINGAPORE", requires_residency_in_home_base: true } },
    expected: { status: "HARD_REJECT", codes: ["WORK_AUTHORIZATION_INCOMPATIBLE", "UNWORKABLE_LOCATION_MODEL"] },
    trigger: "must reside in Germany",
  },
  {
    name: "a long sentence: the on-call trigger sits past character 500",
    job: job({ sentence: `${LONG_LEAD} and engineers join a regular on-call rotation for production incidents, ${LONG_TAIL}` }),
    expected: { status: "HARD_REJECT", codes: ["GATE_ON_CALL_REQUIRED"] },
    trigger: "regular on-call rotation",
  },
  {
    name: "excluded staffing model in an HTML posting: both parts of the rule are shown",
    job: job({ description: "<p>Build data pipelines for analytics.</p><ul><li>You will be employed by our partner firm and placed with a client.</li><li>Our staffing agency has offices across the region.</li></ul><p>Apply online.</p>" }),
    stage3Preferences: { watchlist: { excluded_operating_models: ["STAFFING_AGENCY_EMPLOYMENT"] } },
    expected: { status: "HARD_REJECT", codes: ["GATE_EXCLUDED_EMPLOYER"] },
    evidence: ["You will be employed by our partner firm and placed with a client.", "Our staffing agency has offices across the region."],
  },
  {
    name: "a posting that passes stays a pass",
    job: job({}),
    expected: { status: "PASS", codes: [] },
  },
];
