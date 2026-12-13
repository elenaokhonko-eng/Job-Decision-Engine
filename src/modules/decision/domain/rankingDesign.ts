/**
 * The ranking design: the owner's role types, statuses, sectors and employer lists. It is profile data and lives in
 * private/profile/ranking_design.json; the repository holds only this schema and an invented example
 * (fixtures/ranking_design.example.json). No preference has a default here: a missing or invalid design fails. Pure.
 */
import { z } from "zod";

/** What a title says the job is. The design maps each kind to one of its role types. */
export const ROLE_KINDS = [
  "AI_ENGINEERING",
  "ARCHITECTURE",
  "RESEARCH_ENGINEERING",
  "DATA_ML",
  "SOFTWARE",
  "PRODUCT",
  "DELIVERY_MANAGEMENT",
  "AI_STRATEGY_LEADERSHIP",
  "ENGINEERING_MANAGEMENT",
  "FORWARD_DEPLOYED",
] as const;
export type RoleKind = (typeof ROLE_KINDS)[number];

/** Lane tags of config/companies.yml that describe what a role does, not what the employer does: never an industry. */
export const FUNCTION_TAGS: readonly string[] = ["CORE_AI_DATA", "TECHNICAL_PRODUCT_TRANSFORMATION"];

const Name = z.string().trim().min(1);
const Status = z.enum(["TARGET", "NEUTRAL", "TRANSITION", "NEVER"]);
export type RoleStatus = z.infer<typeof Status>;

export const RoleTypeSchema = z.object({
  key: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
  label: Name,
  priority: z.number().int().positive(),
  /** The status when no conditional status below applies. */
  status: Status,
  kinds: z.array(z.enum(ROLE_KINDS)).min(1),
  ordering: z.enum(["STANDARD", "LOAD_AWARE"]),
  /** Conditional statuses, tried in this order. */
  status_when: z.object({
    external_client_facing: Status.optional(),
    consulting_employer: Status.optional(),
    in_house: Status.optional(),
  }).strict().optional(),
  /** A known fact against a requirement leaves the job out of the lists. An unknown fact never does. */
  requires: z.object({
    work_modes: z.array(z.enum(["REMOTE", "HYBRID", "ONSITE"])).min(1).optional(),
    max_travel_percent: z.number().min(0).max(100).optional(),
    top_technology_employer: z.boolean().optional(),
  }).strict().optional(),
}).strict();
export type RoleType = z.infer<typeof RoleTypeSchema>;

/** The sector fields of a design, shared by the ranking design and the `sectors` section of a user config. */
export const sectorFields = {
  industries: z.object({ preferred: z.array(Name).min(1), neutral: z.array(Name), never: z.array(Name) }).strict(),
  /** config/companies.yml tag to industry, for the tags that really name the employer's industry. */
  company_tag_industries: z.record(Name, Name),
  /** The private employer-industry list. `names` are the ways the employer is written. */
  employers: z.array(z.object({ industry: Name, names: z.array(Name).min(1) }).strict()),
  /** Words in an employer's name that state its industry. */
  employer_name_words: z.array(z.object({ industry: Name, words: z.array(Name).min(1) }).strict()),
  /**
   * Employers with their own sector decision, which overrides every other source. A design that holds the list is
   * unusable until it is approved; a design without it overrides nothing.
   */
  employer_override: z.object({ approved: z.boolean(), industry: Name, employers: z.array(Name).min(1) }).strict().optional(),
  consulting: z.object({ employers: z.array(Name), employer_name_words: z.array(Name) }).strict(),
  top_technology_employers: z.array(Name),
};

/** The list-size fields, shared by the ranking design and the `lists` section of a user config. */
export const listFields = {
  size: z.number().int().positive(),
  overall_size: z.number().int().positive(),
  comparison_size: z.number().int().nonnegative(),
  /** How many of the comparison jobs have an unknown role type; the rest have a known one. */
  comparison_unknown_role_size: z.number().int().nonnegative(),
  comparison_band: z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)]),
  /**
   * No longer a choice: the overall list always takes saved jobs. `false` is still accepted from a design that states
   * it; `true` is refused.
   */
  overall_from_unsaved_only: z.literal(false).optional(),
  seed: Name,
};

type Fail = (message: string) => void;
type Sectors = z.infer<ReturnType<typeof z.object<typeof sectorFields>>>;

/** Industries are declared once and used only if declared; a function tag is never an industry. */
export function refineSectors(sectors: Sectors, fail: Fail): void {
  const declared = [...sectors.industries.preferred, ...sectors.industries.neutral, ...sectors.industries.never];
  if (new Set(declared).size !== declared.length) fail("An industry is listed twice in `industries`.");
  const referenced = [
    ...Object.values(sectors.company_tag_industries),
    ...sectors.employers.map((entry) => entry.industry),
    ...sectors.employer_name_words.map((entry) => entry.industry),
    ...(sectors.employer_override ? [sectors.employer_override.industry] : []),
  ];
  if (referenced.some((industry) => !declared.includes(industry))) fail("An industry is used but not declared in `industries`.");
  for (const tag of Object.keys(sectors.company_tag_industries)) {
    if (FUNCTION_TAGS.includes(tag)) fail(`Tag ${tag} describes the role, not the employer's industry.`);
  }
}

/** Each role kind belongs to exactly one role type; keys and priorities are unique. */
export function refineRoleTypes(roleTypes: readonly { key: string; priority: number; kinds: readonly string[] }[],allKinds: readonly string[], fail: Fail): void {
  const kinds: string[] = roleTypes.flatMap((type) => type.kinds);
  for (const kind of allKinds) {
    const uses = kinds.filter((value) => value === kind).length;
    if (uses !== 1) fail(`Role kind ${kind} must belong to exactly one role type (found ${uses}).`);
  }
  for (const field of ["key", "priority"] as const) {
    if (new Set(roleTypes.map((type) => type[field])).size !== roleTypes.length) {
      fail(`Role type ${field} values must be unique.`);
    }
  }
}

export function refineLists(lists: { comparison_band: [number, number]; comparison_size: number; comparison_unknown_role_size: number }, fail: Fail): void {
  if (lists.comparison_band[0] >= lists.comparison_band[1]) fail("lists.comparison_band must be increasing.");
  if (lists.comparison_unknown_role_size > lists.comparison_size) {
    fail("lists.comparison_unknown_role_size cannot exceed lists.comparison_size.");
  }
}

export const RankingDesignSchema = z.object({
  schema_version: z.literal("ranking_design_v1"),
  ...sectorFields,
  /** Title words or phrases that put a role out of every list. */
  never_role_title_phrases: z.array(Name),
  /** A people-management role, or an engineering-management title, whose posting shows no hands-on work. */
  management_without_hands_on: z.enum(["NEVER", "KEEP"]),
  role_types: z.array(RoleTypeSchema).min(1),
  /** An unknown role never leaves the pool, so it cannot be NEVER. */
  unknown_role_status: z.enum(["TARGET", "NEUTRAL", "TRANSITION"]),
  stakeholder_heavy_min_mentions: z.number().int().positive(),
  lists: z.object(listFields).strict(),
}).strict().superRefine((design, context) => {
  const fail = (message: string) => context.addIssue({ code: "custom", message });
  refineSectors(design, fail);
  refineRoleTypes(design.role_types, ROLE_KINDS, fail);
  refineLists(design.lists, fail);
});
export type RankingDesign = z.infer<typeof RankingDesignSchema>;

/** Parses the design. Errors name fields and rules, never the private values around them. */
export function parseRankingDesign(text: string): RankingDesign {
  let raw: unknown;
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("The ranking design is not valid JSON.");
  }
  const result = RankingDesignSchema.safeParse(raw);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => `  ${issue.path.join(".") || "(design)"}: ${issue.message}`);
    throw new Error(`The ranking design is invalid:\n${problems.join("\n")}`);
  }
  return result.data;
}

/** The override list decides sectors, so no list is built until the owner has approved it. */
export function requireApprovedDesign(design: RankingDesign): void {
  if (design.employer_override && !design.employer_override.approved) {
    throw new Error(
      "Refusing to build review lists: employer_override.approved is false in the ranking design. " +
      "The owner approves that employer list, then sets it to true.",
    );
  }
}
