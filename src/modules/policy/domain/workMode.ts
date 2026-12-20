/**
 * The work-mode section of a user config: accepted modes, office days as an accepted set, home base and places as
 * ISO 3166-1 alpha-2 codes, remote scope, travel and exceptions. Every place is checked against the catalogues passed
 * in. Pure: the catalogues are arguments, nothing is read here.
 *
 * Four rules are not settings and have no field here: an unknown work mode never rejects, a listing label alone is not
 * evidence, unstated office days never reject, and a place that cannot be normalised is unknown, not foreign.
 */
import { z } from "zod";

import type { LocationReference } from "./catalogues.js";

export const WORK_MODES = ["REMOTE", "HYBRID", "ONSITE"] as const;
export type WorkMode = (typeof WORK_MODES)[number];

/** Same values as `ToleranceOptionSchema` in src/policy/stage3Contracts.ts; a test keeps the two equal. */
export const TOLERANCE_OPTIONS = ["ACCEPTABLE", "ACCEPTABLE_LOW_PREFERENCE", "UNACCEPTABLE", "PREFER_NOT"] as const;
/** Same values as `TimezoneRegionSchema` in src/policy/stage3Contracts.ts; a test keeps the two equal. */
export const TIMEZONE_REGIONS = ["APAC", "EUROPE", "US_EAST", "US_WEST"] as const;

export const OFFICE_DAY_VALUES = [0, 1, 2, 3, 4, 5] as const;

/** Free text that names a place or an employer: no address, no markup, no link. */
const PlainName = (min: number, max: number) =>
  z.string().trim().min(min).max(max).refine((value) => !/[<>]|:\/\/|\bwww\./i.test(value), { message: "A name may not hold a link or markup." });

export function buildWorkModeSchema(places: LocationReference) {
  const Country = z.string().refine((code) => places.isCountry(code), { message: "Not an ISO 3166-1 alpha-2 country code in the catalogue." });
  const Region = z.string().refine((code) => places.isRegion(code), { message: "Not a UN M49 region code in the catalogue." });
  const unique = (items: readonly unknown[]) => new Set(items).size === items.length;

  return z.object({
    accepted_modes: z.array(z.enum(WORK_MODES)).min(1).refine(unique, { message: "A mode is listed twice." }),
    preference_order: z.array(z.enum(WORK_MODES)).min(1),
    office_days: z.object({
      /** The weekly office days that are acceptable: a set, not a maximum. Not required to be contiguous. */
      accepted: z.array(z.number().int().min(0).max(5)).min(1).refine(unique, { message: "A day count is listed twice." }),
      /** What to do with a hybrid posting that states no days. Neither value rejects. */
      without_stated_days: z.enum(["ACCEPT", "NEEDS_VERIFICATION"]),
      occasional_visits: z.object({
        quarterly_office_visit: z.enum(TOLERANCE_OPTIONS).optional(),
        company_gatherings: z.enum(TOLERANCE_OPTIONS).optional(),
      }).strict().optional(),
    }).strict(),
    home_base: z.object({ country: Country, city: PlainName(1, 80).nullish() }).strict(),
    /** Ordered, best first. Ranks only; never gates. */
    preferred_locations: z.array(Country).refine(unique, { message: "A country is listed twice." }).optional(),
    remote_accepted_from: z.object({
      scope: z.enum(["HOME_COUNTRY", "REGION", "WORLDWIDE"]),
      /** A UN M49 region code; required for REGION and refused for the other scopes. */
      region: Region.nullish(),
    }).strict(),
    /** Per country: what the user holds there. Optional and may be empty. */
    work_authorization: z.record(Country, z.enum(["CITIZEN", "PERMIT", "NEEDS_SPONSORSHIP"])).optional(),
    travel: z.object({
      max_percent: z.number().min(0).max(100),
      frequent_travel: z.enum(["ACCEPT", "REJECT"]),
    }).strict().optional(),
    living_travel: z.object({
      acceptable_regions: z.array(Region).refine(unique, { message: "A region is listed twice." }).optional(),
      /** Countries (ISO codes) or regions (M49 codes) the user will not live in while travelling. */
      excluded: z.array(z.string().refine((code) => places.isCountry(code) || places.isRegion(code), {
        message: "Not a country code or a UN M49 region code in the catalogues.",
      })).refine(unique, { message: "An entry is listed twice." }).optional(),
      temporary_foreign_work_days_per_year: z.number().int().min(0).max(365).optional(),
      /** A preference: ranks only. */
      max_days_single_foreign_location: z.number().int().min(0).max(365).optional(),
    }).strict().optional(),
    /** Ranks only. */
    timezone_preference: z.record(z.enum(TIMEZONE_REGIONS), z.number().min(0).max(100)).optional(),
    exceptions: z.object({
      /** Research at universities and institutes counts as hybrid. The employer lists stay engine content. */
      research_institutions: z.object({ enabled: z.boolean() }).strict().optional(),
      /** Employers whose on-site roles are acceptable. Names live only in the user's own file. */
      employer_exceptions: z.array(PlainName(2, 120)).max(200).optional(),
    }).strict().optional(),
  }).strict().superRefine((mode, context) => {
    const fail = (path: (string | number)[], message: string) => context.addIssue({ code: "custom", path, message });
    const accepted = new Set<string>(mode.accepted_modes);
    if (mode.preference_order.length !== accepted.size || mode.preference_order.some((entry) => !accepted.has(entry)) ||
      new Set(mode.preference_order).size !== mode.preference_order.length) {
      fail(["preference_order"], "preference_order must list each accepted mode exactly once.");
    }
    const { scope, region } = mode.remote_accepted_from;
    if (scope === "REGION") {
      if (region == null) {
        fail(["remote_accepted_from", "region"], "A REGION scope needs a region.");
      } else if (places.isRegion(region) && places.isCountry(mode.home_base.country) &&
        !places.regionsContaining(mode.home_base.country).has(region)) {
        fail(["remote_accepted_from", "region"], "The region must contain the home base country.");
      }
    } else if (region != null) {
      fail(["remote_accepted_from", "region"], "A region is allowed only with the REGION scope.");
    }
    const acceptable = new Set(mode.living_travel?.acceptable_regions ?? []);
    for (const [index, entry] of (mode.living_travel?.excluded ?? []).entries()) {
      if (acceptable.has(entry)) fail(["living_travel", "excluded", index], "An entry is both acceptable and excluded.");
    }
  });
}
export type WorkModeSection = z.infer<ReturnType<typeof buildWorkModeSchema>>;

/** Things worth a second look that are not errors. Never holds a value from the file. */
export function workModeWarnings(mode: WorkModeSection): string[] {
  const warnings: string[] = [];
  if (!mode.accepted_modes.includes("HYBRID") && mode.office_days.accepted.some((days) => days > 0)) {
    warnings.push("work_mode.office_days.accepted lists days above 0 although HYBRID is not accepted; those days have no effect.");
  }
  if (mode.accepted_modes.includes("ONSITE") && mode.exceptions !== undefined) {
    warnings.push("work_mode.exceptions are ignored while ONSITE is accepted.");
  }
  return warnings;
}

// ---------------------------------------------------------------------------------------------------------------
// Storage split (ADR 0002 decision 1). The user edits one `work_mode` section. Publishing stores it as two domains:
// `work_mode` (what the gate reads) and `work_mode_ranking` (what only ranking reads), so an edit to a ranking-only
// field provably re-gates nothing. The declaration below says which field is which; the split is pure and lossless.
// ---------------------------------------------------------------------------------------------------------------

/**
 * Who reads each top-level field of the section. GATE: the gate reads it, so a change can re-gate jobs. RANK: only
 * ranking reads it. `satisfies` makes a new field of the schema a compile error until it is classified here.
 */
export const WORK_MODE_FIELD_EFFECT = {
  accepted_modes: "GATE",
  preference_order: "RANK",
  office_days: "GATE",
  home_base: "GATE",
  preferred_locations: "RANK",
  remote_accepted_from: "GATE",
  work_authorization: "GATE",
  travel: "GATE",
  living_travel: "GATE",
  timezone_preference: "RANK",
  exceptions: "GATE",
} as const satisfies Record<keyof WorkModeSection, "GATE" | "RANK">;

/** Fields that are RANK inside a section that is otherwise GATE: dotted paths, one level deep. */
export const WORK_MODE_RANK_NESTED_PATHS = ["living_travel.max_days_single_foreign_location"] as const;

type RankTop = { [K in keyof typeof WORK_MODE_FIELD_EFFECT]: (typeof WORK_MODE_FIELD_EFFECT)[K] extends "RANK" ? K : never }[keyof typeof WORK_MODE_FIELD_EFFECT];
type LivingTravel = NonNullable<WorkModeSection["living_travel"]>;

/** The part of the section the gate reads: the `work_mode` domain. */
export type WorkModeGatePayload = Omit<WorkModeSection, RankTop | "living_travel"> & { living_travel?: Omit<LivingTravel, "max_days_single_foreign_location"> };
/** The part only ranking reads: the `work_mode_ranking` domain. */
export type WorkModeRankingPayload = Pick<WorkModeSection, RankTop> & { living_travel?: Pick<LivingTravel, "max_days_single_foreign_location"> };

const has = (object: object, key: string): boolean => Object.prototype.hasOwnProperty.call(object, key);

/**
 * Splits a validated `work_mode` section into the two domain payloads. Every field lands in exactly one of them and
 * `joinWorkMode` returns the input. A GATE parent that holds a RANK field keeps its place in the gate payload (empty
 * if nothing else is left), so the join needs no guess about whether the parent existed.
 */
export function splitWorkMode(section: WorkModeSection): { work_mode: WorkModeGatePayload; work_mode_ranking: WorkModeRankingPayload } {
  const gate: Record<string, unknown> = {};
  const rank: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(section)) {
    (WORK_MODE_FIELD_EFFECT[key as keyof typeof WORK_MODE_FIELD_EFFECT] === "RANK" ? rank : gate)[key] = structuredClone(value);
  }
  for (const nested of WORK_MODE_RANK_NESTED_PATHS) {
    const [parent, child] = nested.split(".") as [string, string];
    const source = gate[parent];
    if (source !== null && typeof source === "object" && has(source, child)) {
      const object = source as Record<string, unknown>;
      rank[parent] = { ...(rank[parent] as object | undefined), [child]: object[child] };
      delete object[child];
    }
  }
  return { work_mode: gate as WorkModeGatePayload, work_mode_ranking: rank as WorkModeRankingPayload };
}

/**
 * Joins the two payloads back into the section. The inverse of `splitWorkMode`; it does not validate. The payloads
 * hold different fields, so the only key both may carry is an object parent (`living_travel`). When both carry the same
 * key and either value is not an object, it throws: neither side may silently overwrite the other.
 */
export function joinWorkMode(gate: WorkModeGatePayload, ranking: WorkModeRankingPayload): WorkModeSection {
  const joined: Record<string, unknown> = structuredClone(gate) as Record<string, unknown>;
  const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
  for (const [key, value] of Object.entries(ranking)) {
    if (!has(joined, key)) {
      joined[key] = structuredClone(value);
      continue;
    }
    const existing = joined[key];
    if (!isRecord(existing) || !isRecord(value)) throw new Error(`work_mode payloads collide on "${key}": both carry it and it is not an object.`);
    for (const child of Object.keys(value)) {
      if (has(existing, child)) throw new Error(`work_mode payloads collide on "${key}.${child}".`);
    }
    joined[key] = { ...existing, ...structuredClone(value) };
  }
  return joined as WorkModeSection;
}
