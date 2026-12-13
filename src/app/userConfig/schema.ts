/**
 * The authoring file of a user config (`user_config_v1`): one document that holds every section. Each section is
 * validated by the schema of the module that will read it; the sections that no module owns yet (profile reference,
 * AI budget and models, sources, schedule) are defined here. Nothing reads this document yet: it is checked, never
 * published (ADR 0002, proposed, pending owner approval).
 *
 * Pure apart from the catalogues, which the caller loads and passes in. No secret, key, token, password or address may
 * appear anywhere in the document: `findForbiddenKeys` refuses any key that is named like one.
 */
import { z } from "zod";

import { LaneIntentPreferencesSchema } from "../../policy/laneIntentContracts.js";
import { Stage3WorkPreferencesSchema } from "../../policy/stage3Contracts.js";
import { ListsSchema, SectorsSchema, buildRolesSchema, type RoleKindCatalogue } from "../../modules/decision/index.js";
import {
  WorkRulesSchema,
  buildLocationReference,
  buildTitleRulesSchema,
  buildWorkModeSchema,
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
  evaluation: z.object({ daily_cap: Count }).strict().optional(),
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
 * The `stage3` section reuses `Stage3WorkPreferencesSchema` unchanged, with three differences that only the authoring
 * file has: `mobility` is refused (every field of it now lives in `work_mode`), the two freshness fields that no code
 * reads are refused (posting age never rejects), and `freshness.list_age_limit_days` is added. A key the stage3 schema
 * does not know is an error here, where the stored schema would drop it silently.
 */
const Stage3Authoring = Stage3WorkPreferencesSchema.extend({
  mobility: z.undefined({ message: "Moved: every mobility field is now under work_mode." }).optional(),
  freshness: z.object({
    max_posting_age_days: z.number().int().min(1).optional(),
    /** TODO(ADR 0002 question 17): no default and no value is settled; required once ranking is published. */
    list_age_limit_days: z.number().int().min(1).optional(),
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

const Stage3Field = z.unknown().transform((raw, context): z.infer<typeof Stage3Authoring> => {
  const result = Stage3Authoring.safeParse(raw);
  if (!result.success) {
    for (const issue of result.error.issues) context.addIssue({ ...issue, path: issue.path });
    return z.NEVER;
  }
  for (const path of findStrippedKeys(raw, result.data)) {
    context.addIssue({ code: "custom", path, message: "Unknown key: it is not part of the stage3 schema." });
  }
  return result.data;
});

/** `LaneIntentPreferencesSchema` unchanged, plus an error for a key it would drop silently (an unknown lane in lane_weights). */
const LaneIntentField = z.unknown().transform((raw, context): z.infer<typeof LaneIntentPreferencesSchema> => {
  const result = LaneIntentPreferencesSchema.safeParse(raw);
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

const PLAIN_KEY = /^(?:[a-z_][a-z0-9_]{0,63}|[A-Z][A-Z0-9_]{0,63})$/;

/** A key name is printed only when it is a plain identifier of at most 64 characters and not named like a secret. */
export function isPlainKey(key: string): boolean {
  return PLAIN_KEY.test(key) && !FORBIDDEN_KEY.test(key);
}

/** The key as it may be printed: itself when plain, else `<key>` (with its 1-based position when one is given). */
export function printableKey(key: string, position?: number): string {
  return isPlainKey(key) ? key : position === undefined ? "<key>" : `<key #${position}>`;
}

/**
 * Dotted locations of every key named like a secret or an address, with indexes as numbers. A location never holds a key
 * name that is not a plain identifier: the offending key itself is written `<key #n>`, n being its position among its
 * siblings. Never returns a value.
 */
export function findForbiddenKeys(document: unknown, path: string[] = [], printed: string[] = []): string[] {
  if (Array.isArray(document)) {
    return document.flatMap((item, index) => findForbiddenKeys(item, [...path, String(index)], [...printed, String(index)]));
  }
  if (document === null || typeof document !== "object") return [];
  return Object.entries(document as Record<string, unknown>).flatMap(([key, value], index) => {
    const here = [...path, key];
    const bad = FORBIDDEN_KEY.test(key) && !ALLOWED_KEY_PATHS.some((allowed) => allowed.test(here.join(".")));
    const shown = [...printed, bad ? printableKey(key, index + 1) : printableKey(key)];
    return [...(bad ? [shown.join(".")] : []), ...findForbiddenKeys(value, here, shown)];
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
    /** TODO(ADR 0002 questions 14, 15): never-list roles and `requires` evidence are not settled; no field yet. */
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
