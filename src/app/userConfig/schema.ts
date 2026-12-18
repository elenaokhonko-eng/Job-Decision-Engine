/**
 * The authoring file of a user config (`user_config_v1`): one document that holds every section. Each section is
 * validated by the schema of the module that will read it; the sections that no module owns yet (profile reference,
 * AI budget and models, sources, schedule) are defined here. Nothing reads this document yet: it is checked, never
 * published (ADR 0002, approved by the owner on 2026-12-14 with amendments; publishing is a later change).
 *
 * Two sections are one section in the file and two preference domains in storage (ADR 0002 decision 1): `work_mode`
 * (`splitWorkMode`) and `stage3` (`splitStage3`, ./stage3Split.ts). Each field sits on one side: the gate side holds
 * what the gate or the decider reads, the ranking side what only ranking reads.
 *
 * Pure apart from the catalogues, which the caller loads and passes in. No secret, key, token, password or address may
 * appear anywhere in the document: `findForbiddenKeys` refuses any key that is named like one.
 */
import { z } from "zod";

import { LaneIntentPreferencesSchema, TARGET_LANE_KEYS } from "../../policy/laneIntentContracts.js";
import { Stage3WorkPreferencesSchema } from "../../policy/stage3Contracts.js";
import { ListsSchema, SectorsSchema, buildRolesSchema, type RoleKindCatalogue } from "../../modules/decision/index.js";
import {
  WorkRulesSchema,
  buildLocationReference,
  buildTitleRulesSchema,
  buildWorkModeSchema,
  neverListRuleProblems,
  type IsoCountryCatalogue,
  type M49Catalogue,
  type RejectRuleCatalogue,
} from "../../modules/policy/index.js";

export const USER_CONFIG_VERSION = "user_config_v1";

export interface UserConfigCatalogues {
  iso: IsoCountryCatalogue;
  m49: M49Catalogue;
  rejectRules: RejectRuleCatalogue;
  roleKinds: RoleKindCatalogue;
  /** `source_key` of each file in config/source-plugins. */
  sourcePluginKeys: readonly string[];
  /** `id` of each company in config/companies.yml. */
  employerBoardIds: readonly string[];
}

/** The model routes the engine has (src/api/v2/setupRouter.ts). */
export const MODEL_ROUTE_KEYS = ["embedding_default", "routing_default", "evaluation_default", "document_default", "extraction_default"] as const;

const PlainName = (max: number) =>
  z.string().trim().min(1).max(max).refine((value) => !/[<>]|:\/\/|\bwww\./i.test(value), { message: "A name may not hold a link or markup." });
const Count = z.number().int().min(0).max(1_000_000);

export const ProfileRefSchema = z.object({ profile_key: z.string().regex(/^[a-z_][a-z0-9_]{0,63}$/) }).strict();

/** Caps only. The AI switch, its cut-off and its score policy stay environment settings and are not config fields. */
export const AiBudgetSchema = z.object({
  requirements: z.object({ daily_budget: Count, per_pass_cap: Count }).strict().optional(),
  embedding: z.object({ total_cap: Count }).strict().optional(),
  /**
   * `daily_cap`: the most jobs sent to AI evaluation in one day. A positive whole number, no default (the owner sets
   * the starting value). It sits BESIDE the per-run limit (`maximum_ai_interpretations_per_run` in each lane file), it
   * does not replace it: the lower of the two applies. Enforcement is a later change; today this is only validated.
   */
  evaluation: z.object({ daily_cap: z.number().int().positive().max(1_000_000) }).strict().optional(),
}).strict().superRefine((budget, context) => {
  if (budget.requirements && budget.requirements.per_pass_cap > budget.requirements.daily_budget) {
    context.addIssue({ code: "custom", path: ["requirements", "per_pass_cap"], message: "per_pass_cap cannot exceed daily_budget." });
  }
});

const Provider = z.enum(["gemini", "openai"]);
export const AiModelsSchema = z.record(
  z.enum(MODEL_ROUTE_KEYS),
  z.object({
    primary_provider: Provider,
    primary_model: z.string().trim().min(1).max(120),
    fallback_provider: Provider,
    fallback_model: z.string().trim().min(1).max(120),
  }).strict(),
);

export const ScheduleSchema = z.record(
  z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
  z.object({
    min_interval_minutes: z.number().int().min(1).max(10080),
    active_hours_utc: z.object({ start: z.number().int().min(0).max(23), end: z.number().int().min(0).max(23) }).strict().optional(),
    paused: z.boolean(),
  }).strict().superRefine((entry, context) => {
    if (entry.active_hours_utc && entry.active_hours_utc.start === entry.active_hours_utc.end) {
      context.addIssue({ code: "custom", path: ["active_hours_utc"], message: "start and end must differ." });
    }
  }),
);

export function buildSourcesSchema(catalogues: Pick<UserConfigCatalogues, "sourcePluginKeys" | "employerBoardIds">) {
  const plugins = new Set(catalogues.sourcePluginKeys);
  const boards = new Set(catalogues.employerBoardIds);
  return z.object({
    plugins: z.array(z.object({ id: z.string(), enabled: z.boolean() }).strict()).optional(),
    employer_boards: z.object({ enabled: z.array(z.string()) }).strict().optional(),
    gmail: z.object({ enabled: z.boolean(), folders: z.array(PlainName(80)).max(20).optional() }).strict().optional(),
    searchapi: z.object({ enabled: z.boolean(), daily_credit_cap: Count }).strict().optional(),
  }).strict().superRefine((sources, context) => {
    const seen = new Set<string>();
    for (const [index, plugin] of (sources.plugins ?? []).entries()) {
      if (!plugins.has(plugin.id)) context.addIssue({ code: "custom", path: ["plugins", index, "id"], message: "Not a source plugin the engine has." });
      if (seen.has(plugin.id)) context.addIssue({ code: "custom", path: ["plugins", index, "id"], message: "A plugin is listed twice." });
      seen.add(plugin.id);
    }
    const listed = new Set<string>();
    for (const [index, id] of (sources.employer_boards?.enabled ?? []).entries()) {
      if (!boards.has(id)) context.addIssue({ code: "custom", path: ["employer_boards", "enabled", index], message: "Not an employer board the engine has." });
      if (listed.has(id)) context.addIssue({ code: "custom", path: ["employer_boards", "enabled", index], message: "A board is listed twice." });
      listed.add(id);
    }
  });
}

/**
 * The `stage3` section reuses `Stage3WorkPreferencesSchema` unchanged, with differences that only the authoring file
 * has: `mobility` is refused (every field of it now lives in `work_mode`); every `freshness` field is refused, because
 * posting age never rejects and the one age number, the list limit, is `lists.list_age_limit_days` (ADR 0002 decisions
 * 3 and 12). `stage3` gets no new field. The stored `Stage3WorkPreferencesSchema` is not touched, so a stored revision
 * that holds `freshness.max_posting_age_days` still parses; only the converter that writes a file drops it. A key the
 * stage3 schema does not know is an error here, where the stored schema would drop it silently.
 */
const Stage3Authoring = Stage3WorkPreferencesSchema.extend({
  mobility: z.undefined({ message: "Moved: every mobility field is now under work_mode." }).optional(),
  freshness: z.object({
    max_posting_age_days: z.undefined({ message: "Dropped: it was information only. The one age number is lists.list_age_limit_days." }).optional(),
    list_age_limit_days: z.undefined({ message: "Moved: it is lists.list_age_limit_days." }).optional(),
    stale_gate_disposition: z.undefined({ message: "Retired: posting age never rejects, so this setting no longer exists." }).optional(),
    freshness_ranking_weight: z.undefined({ message: "Retired: the Top 10 weight is application_priority_weights.freshness_pct." }).optional(),
  }).strict().default({}),
});

/** Paths of keys present in `input` and absent from `parsed`: what a non-strict schema stripped. */
export function findStrippedKeys(input: unknown, parsed: unknown, path: (string | number)[] = []): (string | number)[][] {
  if (Array.isArray(input)) {
    const list = Array.isArray(parsed) ? parsed : [];
    return input.flatMap((item, index) => findStrippedKeys(item, list[index], [...path, index]));
  }
  if (input !== null && typeof input === "object") {
    const out: Record<string, unknown> = parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    return Object.entries(input as Record<string, unknown>).flatMap(([key, value]) =>
      key in out ? findStrippedKeys(value, out[key], [...path, key]) : [[...path, key]]);
  }
  return [];
}

/**
 * A validated `stage3` section as the file holds it. `mobility` and `freshness` are removed from the parsed value: both
 * are refused in the file (the first moved to `work_mode`, the second is retired), so they can only be empty.
 */
export type Stage3Section = Omit<z.infer<typeof Stage3Authoring>, "mobility" | "freshness">;

const Stage3Field = z.unknown().transform((raw, context): Stage3Section => {
  const result = Stage3Authoring.safeParse(raw);
  if (!result.success) {
    for (const issue of result.error.issues) context.addIssue({ ...issue, path: issue.path });
    return z.NEVER;
  }
  for (const path of findStrippedKeys(raw, result.data)) {
    context.addIssue({ code: "custom", path, message: "Unknown key: it is not part of the stage3 schema." });
  }
  const { mobility: _mobility, freshness: _freshness, ...section } = result.data;
  return section;
});

/**
 * The weights of the lanes the user has turned on, as the file holds them: any subset of the target lanes, total 100,
 * or none. The stored schema (`LaneIntentPreferencesSchema`) needs the six original lanes, so publishing stores the
 * full set with 0 for every lane that is not enabled (`toStoredLaneWeights`, ./laneWeights.ts). Whether the keys equal
 * the derived enabled set is checked by `resolveLaneWeights` once the derivation exists. An unknown lane is an error.
 */
const FileLaneWeights = z.object(
  Object.fromEntries(TARGET_LANE_KEYS.map((lane) => [lane, z.number().min(0).max(100).optional()])) as Record<(typeof TARGET_LANE_KEYS)[number], z.ZodOptional<z.ZodNumber>>,
).superRefine((weights, context) => {
  const total = Object.values(weights).reduce<number>((sum, weight) => sum + (weight ?? 0), 0);
  if (total !== 100) context.addIssue({ code: "custom", message: `Lane preference weights must total 100; received ${total}.` });
});

/**
 * `LaneIntentPreferencesSchema` with one difference: `lane_weights` may be left out, or hold only the enabled lanes
 * (ADR 0002 decision 4). Left out, `resolveLaneWeights` (./laneWeights.ts) gives each enabled lane an equal share once
 * the enabled set is derived. The stored schema is not touched.
 */
const LaneIntentAuthoring = LaneIntentPreferencesSchema.extend({ lane_weights: FileLaneWeights.optional() });

/** `LaneIntentAuthoring`, plus an error for a key it would drop silently (an unknown lane in lane_weights). */
const LaneIntentField = z.unknown().transform((raw, context): z.infer<typeof LaneIntentAuthoring> => {
  const result = LaneIntentAuthoring.safeParse(raw);
  if (!result.success) {
    for (const issue of result.error.issues) context.addIssue({ ...issue, path: issue.path });
    return z.NEVER;
  }
  for (const path of findStrippedKeys(raw, result.data)) {
    context.addIssue({ code: "custom", path, message: "Unknown key: it is not part of the lane_intent schema." });
  }
  return result.data;
});

/** Key names that mean a secret or an address. A secret never belongs in this file. */
const FORBIDDEN_KEY = /(secret|token|passw(or)?d|credential|api[-_]?key|private[-_]?key|access[-_]?key|bearer|dsn|connection|(^|[-_])key$|(^|[-_])url$)/i;
const ALLOWED_KEY_PATHS = [/^profile_ref\.profile_key$/, /^roles\.role_types\.\d+\.key$/];

/**
 * Sections whose schema is applied inside a transform, so a walk of the top-level schema cannot see their keys. The
 * checker uses these to know which keys of the section the schema defines.
 */
export const OPAQUE_SECTION_SCHEMAS: Readonly<Record<string, z.ZodTypeAny>> = {
  stage3: Stage3Authoring,
  lane_intent: LaneIntentAuthoring,
};

/**
 * Paths (keys and array indexes) of every key named like a secret or an address. The last segment is the offending key
 * itself: a caller must never print it. Never returns a value.
 */
export function findForbiddenKeyPaths(document: unknown, path: (string | number)[] = []): (string | number)[][] {
  if (Array.isArray(document)) return document.flatMap((item, index) => findForbiddenKeyPaths(item, [...path, index]));
  if (document === null || typeof document !== "object") return [];
  return Object.entries(document as Record<string, unknown>).flatMap(([key, value]) => {
    const here = [...path, key];
    const bad = FORBIDDEN_KEY.test(key) && !ALLOWED_KEY_PATHS.some((allowed) => allowed.test(here.join(".")));
    return [...(bad ? [here] : []), ...findForbiddenKeyPaths(value, here)];
  });
}

export function buildUserConfigSchema(catalogues: UserConfigCatalogues) {
  const places = buildLocationReference(catalogues.iso, catalogues.m49);
  return z.object({
    schema_version: z.literal(USER_CONFIG_VERSION),
    /** A label for people. Not an identity. */
    config_name: PlainName(80),
    profile_ref: ProfileRefSchema,
    work_mode: buildWorkModeSchema(places),
    work_rules: WorkRulesSchema.optional(),
    /** A rule with match kind NEVER_LIST takes its phrases from roles.never_title_phrases (see crossSectionProblems). */
    title_rules: buildTitleRulesSchema(catalogues.rejectRules).optional(),
    stage3: Stage3Field.optional(),
    lane_intent: LaneIntentField,
    roles: buildRolesSchema(catalogues.roleKinds),
    sectors: SectorsSchema.optional(),
    lists: ListsSchema.optional(),
    ai_budget: AiBudgetSchema.optional(),
    ai_models: AiModelsSchema.optional(),
    sources: buildSourcesSchema(catalogues).optional(),
    schedule: ScheduleSchema.optional(),
  }).strict();
}
export type UserConfig = z.infer<ReturnType<typeof buildUserConfigSchema>>;

/**
 * Problems that need two sections at once, so no single section schema can see them. Pure; paths and fixed messages
 * only, never a value.
 */
export function crossSectionProblems(config: UserConfig): { path: (string | number)[]; message: string }[] {
  const problems: { path: (string | number)[]; message: string }[] = [];
  const consulting = config.sectors?.consulting;
  const hasConsultingList = consulting !== undefined && (consulting.employers.length > 0 || consulting.employer_name_words.length > 0);
  for (const [index, rule] of (config.title_rules ?? []).entries()) {
    const needsList = rule.requires?.some((entry) => entry.kind === "EMPLOYER_IN_LIST" && entry.list === "consulting") ?? false;
    const hasSentence = rule.requires?.some((entry) => entry.kind === "POSTING_SENTENCE") ?? false;
    if (needsList && !hasSentence && !hasConsultingList) {
      problems.push({ path: ["title_rules", index, "requires"], message: "The rule needs the consulting employer list, and sectors.consulting holds no employer and no employer-name word, so it can never reject." });
    }
  }
  const neverPhrases = config.roles.never_title_phrases;
  for (const problem of neverListRuleProblems(config.title_rules ?? [], neverPhrases)) {
    problems.push({ ...problem, path: ["title_rules", ...problem.path] });
  }
  return problems;
}

/** Things worth a second look across sections that are not errors. Never holds a value from the file. */
export function crossSectionWarnings(config: UserConfig): string[] {
  const warnings: string[] = [];
  if (config.lists === undefined) {
    warnings.push("lists is missing, so no list age limit is set (lists.list_age_limit_days has no default); set it before ranking is published.");
  }
  return warnings;
}
