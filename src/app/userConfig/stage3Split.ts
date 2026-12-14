/**
 * Storage split of the `stage3` section (ADR 0002 decision 1, owner amendment 4). The user edits ONE `stage3` section
 * in the file. Publishing (a later change) stores it as two preference domains: `stage3` (every field the hard gate
 * or the recommendation decider reads) and `stage3_ranking` (the fields only ranking reads), so an edit to a
 * ranking-only field provably changes no gate revision and re-gates nothing. Same pattern as `splitWorkMode`.
 *
 * Every field of the stored `Stage3WorkPreferencesSchema` sits on exactly one side, with no rename and no new field.
 * `mobility` moved to `work_mode` and `freshness` is retired; the file refuses both, so neither payload carries them.
 * Pure: no database, no clock, no environment.
 */
import type { Stage3WorkPreferences } from "../../policy/stage3Contracts.js";
import type { Stage3Section } from "./schema.js";

/**
 * Who reads each top-level field of `Stage3WorkPreferencesSchema`.
 * GATE: the hard gate (src/pipeline/hardGate.ts) or the recommendation decider (src/pipeline/recommendationDecider.ts)
 *   reads it, so a change can re-gate or re-decide jobs.
 * RANK: only ranking reads it (src/services/applicationRankingMaterializer.ts), or nothing in production reads it yet.
 * MOVED: not a stage3 field in the file any more (work_mode holds it). RETIRED: posting age never rejects.
 * `satisfies` makes a new field of the stored schema a compile error until it is classified here.
 */
export const STAGE3_FIELD_EFFECT = {
  schema_version: "GATE",
  profile_key: "GATE",
  mobility: "MOVED",
  employment_structure: "RANK",
  compensation: "GATE",
  freshness: "RETIRED",
  application_priority_weights: "RANK",
  company_stage_preferences: "RANK",
  market_opportunities: "RANK",
  research_geographies: "RANK",
  watchlist: "GATE",
  culture_priorities: "RANK",
} as const satisfies Record<keyof Stage3WorkPreferences, "GATE" | "RANK" | "MOVED" | "RETIRED">;

/**
 * The same classification one level down, for every field of an object section. A section sits on one side as a
 * whole; a test checks that this table lists exactly the keys of each section schema and agrees with its parent, so a
 * field added to a section cannot go unclassified. Keys are `section.field`.
 */
export const STAGE3_LEAF_EFFECT = {
  "employment_structure.structure_ranking": "RANK",
  "employment_structure.stability_ranking": "RANK",
  "compensation.target_salary_basis": "GATE",
  "compensation.fx_rate_max_age_days": "GATE",
  "compensation.startup_min_cash_salary_monthly_sgd": "GATE",
  "compensation.commercial_min_annual_sgd": "GATE",
  "compensation.commercial_target_annual_sgd": "GATE",
  "compensation.university_research_min_annual_sgd": "GATE",
  "compensation.mission_multilateral_min_annual_sgd": "GATE",
  "compensation.disposition_below_floor": "GATE",
  "application_priority_weights.base_rank_pct": "RANK",
  "application_priority_weights.freshness_pct": "RANK",
  "application_priority_weights.remote_freedom_pct": "RANK",
  "company_stage_preferences.preferred": "RANK",
  "company_stage_preferences.conditional": "RANK",
  "company_stage_preferences.excluded": "RANK",
  "company_stage_preferences.underfunded_startup_prevents_apply_now": "RANK",
  "market_opportunities.preferred": "RANK",
  "market_opportunities.excluded": "RANK",
  "research_geographies.preferred_regions": "RANK",
  "research_geographies.excluded_regions": "RANK",
  "research_geographies.excluded_institution_countries": "RANK",
  "watchlist.watchlist_companies": "GATE",
  "watchlist.preferred_categories": "GATE",
  "watchlist.excluded_employers": "GATE",
  "watchlist.excluded_operating_models": "GATE",
  "watchlist.allowed_exceptions": "GATE",
} as const satisfies Record<string, "GATE" | "RANK">;

type Effect = (typeof STAGE3_FIELD_EFFECT)[keyof typeof STAGE3_FIELD_EFFECT];
type KeysWith<E extends Effect> = {
  [K in keyof typeof STAGE3_FIELD_EFFECT]: (typeof STAGE3_FIELD_EFFECT)[K] extends E ? K : never;
}[keyof typeof STAGE3_FIELD_EFFECT];

/** The part the gate and the decider read: the `stage3` domain. */
export type Stage3GatePayload = Pick<Stage3Section, Extract<KeysWith<"GATE">, keyof Stage3Section>>;
/** The part only ranking reads: the `stage3_ranking` domain. */
export type Stage3RankingPayload = Pick<Stage3Section, Extract<KeysWith<"RANK">, keyof Stage3Section>>;

const has = (object: object, key: string): boolean => Object.prototype.hasOwnProperty.call(object, key);

/**
 * Splits a validated `stage3` section into the two domain payloads. Every present field lands in exactly one of them
 * and `joinStage3` returns the input. Throws on a field the table does not know or that has no side (`mobility`,
 * `freshness`): the file refuses those, so reaching this function with one is a bug, never a silent drop.
 */
export function splitStage3(section: Stage3Section): { stage3: Stage3GatePayload; stage3_ranking: Stage3RankingPayload } {
  const gate: Record<string, unknown> = {};
  const rank: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(section)) {
    const effect = has(STAGE3_FIELD_EFFECT, key) ? STAGE3_FIELD_EFFECT[key as keyof typeof STAGE3_FIELD_EFFECT] : undefined;
    if (effect === "GATE") gate[key] = structuredClone(value);
    else if (effect === "RANK") rank[key] = structuredClone(value);
    else throw new Error(`stage3 field "${key}" has no storage side (${effect ?? "not classified"}).`);
  }
  return { stage3: gate as Stage3GatePayload, stage3_ranking: rank as Stage3RankingPayload };
}

/**
 * Joins the two payloads back into the section. The inverse of `splitStage3`; it does not validate. The payloads hold
 * different fields, so a key in both is a collision and throws: neither side may silently overwrite the other.
 */
export function joinStage3(gate: Stage3GatePayload, ranking: Stage3RankingPayload): Stage3Section {
  const joined: Record<string, unknown> = structuredClone(gate) as Record<string, unknown>;
  for (const [key, value] of Object.entries(ranking)) {
    if (has(joined, key)) throw new Error(`stage3 payloads collide on "${key}": both carry it.`);
    joined[key] = structuredClone(value);
  }
  return joined as Stage3Section;
}
