/**
 * The one-off converter (ADR 0002, plan row 2): reads the legacy private sources and builds ONE `user_config_v1`
 * document. Pure: the sources are parsed values passed in, the catalogues are an argument, nothing is read or written
 * here (the command, `convertCommand.ts`, does the files). It never returns or prints a value of a source: its report
 * holds field paths, fixed codes and counts.
 *
 * Legacy sources and where each field goes (the table `LEGACY_DISPOSITION` is the one list; a test keeps the code and
 * the table equal):
 *  - work-preferences file (`WorkPreferencesJsonSchema`, 15 sections): `work_mode`, `work_composition`, `operations`,
 *    `employment` and the work-mode part of `mobility` go to `work_mode` and `work_rules`; `lane_intent` stays;
 *    the rest forms the single `stage3` section (the split into `stage3` and `stage3_ranking` happens at publish).
 *  - ranking design (`ranking_design_v1`): `roles`, `sectors` and `lists`.
 *  - lane preferences file: `lane_intent`, with its explicit `lane_weights` kept as given.
 *  - title rules: only rules already written in the `title_rules` shape are carried over. The built-in title
 *    exclusions of src/services/criteria.ts stay in code for v1 (ADR 0002 decision 11) and are not converted.
 *
 * A fixed engine rule is not a setting (ADR 0002 decision 10). A legacy field that asks for the opposite is reported by
 * name (`contradictions`) and never copied. `lists.list_age_limit_days` has no default: with no value in the source it
 * stays unset and is reported.
 */
import type { z } from "zod";

import { WorkPreferencesJsonSchema } from "../../profile/contracts.js";
import { RankingDesignSchema } from "../../modules/decision/index.js";
import { WORLD_REGION } from "../../modules/policy/index.js";
import { checkUserConfigDocument } from "./check.js";
import { findStrippedKeys } from "./schema.js";
import { printPath } from "./keys.js";
import { USER_CONFIG_VERSION, type UserConfigCatalogues } from "./schema.js";

type Obj = Record<string, unknown>;
export type LegacySource = "work_preferences" | "ranking_design" | "lane_preferences" | "title_rules";
export type DispositionKind = "MOVED" | "FOLDED" | "DROPPED";

/** Why a legacy field is dropped. Fixed codes: the report prints these, never a value. */
export const DROP_REASONS = {
  FIXED_RULE: "a fixed engine rule decides this; it is not a setting (ADR 0002 decision 10)",
  IMPLIED_BY_SCOPE: "implied by work_mode.remote_accepted_from, which always applies",
  RETIRED: "retired: posting age never rejects, and the one age number is lists.list_age_limit_days (ADR 0002 decisions 3 and 12)",
  MODE_SET_IS_AUTHORITY: "work_mode.accepted_modes (from `acceptable`) decides which modes are accepted",
} as const;
export type DropCode = keyof typeof DROP_REASONS;

export interface DispositionEntry {
  source: LegacySource;
  /** Dotted path in the source file. */
  path: string;
  kind: DispositionKind;
  /** MOVED and FOLDED: the destination path in the new file. */
  to?: string;
  /** DROPPED: the reason code. */
  code?: DropCode;
}

const wp = (path: string, kind: DispositionKind, rest: { to?: string; code?: DropCode } = {}): DispositionEntry => ({ source: "work_preferences", path, kind, ...rest });
const rd = (path: string, to: string): DispositionEntry => ({ source: "ranking_design", path, kind: "MOVED", to });

/**
 * Every field of the legacy sources that has a place in this table. MOVED: copied as it is, so the round trip is exact.
 * FOLDED: its meaning is rewritten (a maximum becomes a set, a name becomes a code); the code does it and a test checks
 * each one. DROPPED: has no destination, for the reason named. A source field that is not here is an unknown key: it is
 * counted in the report and never copied.
 */
export const LEGACY_DISPOSITION: readonly DispositionEntry[] = [
  // work_mode: the section the gate reads for the accepted modes and office days.
  wp("work_mode.preferred", "FOLDED", { to: "work_mode.preference_order" }),
  wp("work_mode.acceptable", "FOLDED", { to: "work_mode.accepted_modes" }),
  wp("work_mode.max_office_days_per_week", "FOLDED", { to: "work_mode.office_days.accepted" }),
  wp("work_mode.hybrid_without_office_days_allowed", "FOLDED", { to: "work_mode.office_days.without_stated_days" }),
  wp("work_mode.authorized_regions", "FOLDED", { to: "work_mode.remote_accepted_from" }),
  wp("work_mode.onsite_only_allowed", "DROPPED", { code: "MODE_SET_IS_AUTHORITY" }),
  wp("work_mode.remote_without_territory_allowed", "DROPPED", { code: "FIXED_RULE" }),
  wp("work_mode.reject_explicit_foreign_territory", "DROPPED", { code: "IMPLIED_BY_SCOPE" }),
  wp("work_mode.unknown_work_authorization_needs_verification", "DROPPED", { code: "FIXED_RULE" }),
  // work_composition, operations, employment: work_rules (frequent travel goes to work_mode.travel).
  wp("work_composition.preferred_building_research_pct_min", "MOVED", { to: "work_rules.work_composition.preferred_building_research_pct_min" }),
  wp("work_composition.minimum_building_research_pct", "MOVED", { to: "work_rules.work_composition.minimum_building_research_pct" }),
  wp("work_composition.preferred_interaction_pct_max", "MOVED", { to: "work_rules.work_composition.preferred_interaction_pct_max" }),
  wp("work_composition.external_client_primary_allowed", "MOVED", { to: "work_rules.work_composition.external_client_primary_allowed" }),
  wp("work_composition.people_management_primary_allowed", "MOVED", { to: "work_rules.work_composition.people_management_primary_allowed" }),
  wp("operations.regular_on_call_allowed", "MOVED", { to: "work_rules.operations.regular_on_call_allowed" }),
  wp("operations.shift_work_allowed", "MOVED", { to: "work_rules.operations.shift_work_allowed" }),
  wp("operations.frequent_travel_allowed", "FOLDED", { to: "work_mode.travel.frequent_travel" }),
  wp("employment.full_time_preferred", "MOVED", { to: "work_rules.employment.full_time_preferred" }),
  wp("employment.contract_allowed", "MOVED", { to: "work_rules.employment.contract_allowed" }),
  // mobility: the work-mode part goes to work_mode.
  wp("mobility.employment_home_base", "FOLDED", { to: "work_mode.home_base.country" }),
  wp("mobility.preferred_work_mode", "FOLDED", { to: "work_mode.preference_order" }),
  wp("mobility.temporary_foreign_work_days_per_year", "MOVED", { to: "work_mode.living_travel.temporary_foreign_work_days_per_year" }),
  wp("mobility.preferred_max_days_single_foreign_location", "MOVED", { to: "work_mode.living_travel.max_days_single_foreign_location" }),
  wp("mobility.accept_country_list_remote", "FOLDED", { to: "work_mode.remote_accepted_from" }),
  wp("mobility.requires_residency_in_home_base", "FOLDED", { to: "work_mode.remote_accepted_from" }),
  wp("mobility.quarterly_office_visit", "MOVED", { to: "work_mode.office_days.occasional_visits.quarterly_office_visit" }),
  wp("mobility.company_gatherings_1_2_per_year", "MOVED", { to: "work_mode.office_days.occasional_visits.company_gatherings" }),
  wp("mobility.travel_max_pct", "MOVED", { to: "work_mode.travel.max_percent" }),
  wp("mobility.hybrid_sg_1_3_days", "FOLDED", { to: "work_mode.office_days.accepted" }),
  wp("mobility.timezone_preferences", "MOVED", { to: "work_mode.timezone_preference" }),
  wp("mobility.living_travel_excluded_regions", "FOLDED", { to: "work_mode.living_travel.excluded" }),
  wp("mobility.living_travel_acceptable_regions", "FOLDED", { to: "work_mode.living_travel.acceptable_regions" }),
  wp("mobility.onsite_exception_employers", "MOVED", { to: "work_mode.exceptions.employer_exceptions" }),
  // lane_intent: kept as it is, with its explicit lane_weights.
  wp("lane_intent", "MOVED", { to: "lane_intent" }),
  // The stage3 sections: one `stage3` section in the file.
  wp("employment_structure", "MOVED", { to: "stage3.employment_structure" }),
  wp("compensation", "MOVED", { to: "stage3.compensation" }),
  wp("application_priority_weights", "MOVED", { to: "stage3.application_priority_weights" }),
  wp("company_stage_preferences", "MOVED", { to: "stage3.company_stage_preferences" }),
  wp("market_opportunities", "MOVED", { to: "stage3.market_opportunities" }),
  wp("research_geographies", "MOVED", { to: "stage3.research_geographies" }),
  wp("watchlist", "MOVED", { to: "stage3.watchlist" }),
  wp("culture_priorities", "MOVED", { to: "stage3.culture_priorities" }),
  wp("freshness.freshness_ranking_weight", "FOLDED", { to: "stage3.application_priority_weights.freshness_pct" }),
  wp("freshness.stale_gate_disposition", "DROPPED", { code: "RETIRED" }),
  wp("freshness.max_posting_age_days", "DROPPED", { code: "RETIRED" }),
  // The ranking design.
  rd("never_role_title_phrases", "roles.never_title_phrases"),
  rd("management_without_hands_on", "roles.management_without_hands_on"),
  rd("unknown_role_status", "roles.unknown_role_status"),
  rd("role_types", "roles.role_types"),
  rd("stakeholder_heavy_min_mentions", "roles.stakeholder_heavy_min_mentions"),
  rd("industries", "sectors.industries"),
  rd("company_tag_industries", "sectors.company_tag_industries"),
  rd("employers", "sectors.employers"),
  rd("employer_name_words", "sectors.employer_name_words"),
  rd("employer_override", "sectors.employer_override"),
  rd("consulting", "sectors.consulting"),
  rd("top_technology_employers", "sectors.top_technology_employers"),
  rd("lists.size", "lists.size"),
  rd("lists.overall_size", "lists.overall_size"),
  rd("lists.comparison_size", "lists.comparison_size"),
  rd("lists.comparison_unknown_role_size", "lists.comparison_unknown_role_size"),
  rd("lists.comparison_band", "lists.comparison_band"),
  rd("lists.overall_from_unsaved_only", "lists.overall_from_unsaved_only"),
  rd("lists.seed", "lists.seed"),
  rd("lists.list_age_limit_days", "lists.list_age_limit_days"),
  { source: "lane_preferences", path: "lane_intent", kind: "MOVED", to: "lane_intent" },
  // Title rules already written in the new shape.
  { source: "title_rules", path: "(each rule)", kind: "MOVED", to: "title_rules" },
];

export interface ConversionReport {
  /** Fields copied as they are: source path, destination path. */
  moved: { source: LegacySource; from: string; to: string }[];
  /** Fields rewritten: the source paths, the destination and a fixed code for the rule applied. */
  folded: { source: LegacySource; from: string[]; to: string; rule: string }[];
  dropped: { source: LegacySource; path: string; reason: string }[];
  /** Legacy fields that ask for the opposite of a fixed engine rule: names only, never copied. */
  contradictions: { path: string; rule: string }[];
  /** Fixed-text notes about a choice the converter made (a default it applied, a conflict it resolved). */
  notes: { path: string; message: string }[];
  /** Place entries that could not be turned into a code: path and count. */
  unresolved: { path: string; count: number }[];
  /** Fields the new file needs and the sources do not give: path and why. */
  unset: { path: string; why: string }[];
  /** Keys the source schema does not know: the parent path and how many (never the key names). */
  unknownKeys: { source: LegacySource; path: string; count: number }[];
  /** Problems found when a source was read: path and fixed message. */
  sourceProblems: string[];
  /** What `npm run config:check` says about the converted document. */
  check: { ok: boolean; errors: string[]; warnings: string[] };
}

export interface LegacySources {
  workPreferences?: unknown;
  rankingDesign?: unknown;
  /** The lane preferences file: either `{ lane_intent: ... }` or the lane_intent object itself. */
  lanePreferences?: unknown;
  /** An array of rules already in the `title_rules` shape. */
  titleRules?: unknown;
}

export interface ConvertOptions {
  /** A label for people. Not an identity. */
  configName?: string;
}

const isObj = (value: unknown): value is Obj => value !== null && typeof value === "object" && !Array.isArray(value);

export function getPath(value: unknown, path: string): unknown {
  let current = value;
  for (const segment of path.split(".")) {
    if (!isObj(current) || !Object.prototype.hasOwnProperty.call(current, segment)) return undefined;
    current = current[segment];
  }
  return current;
}

function setPath(target: Obj, path: string, value: unknown): void {
  const segments = path.split(".");
  let current = target;
  for (const segment of segments.slice(0, -1)) {
    const next = current[segment];
    if (isObj(next)) {
      current = next;
    } else {
      const created: Obj = {};
      current[segment] = created;
      current = created;
    }
  }
  current[segments[segments.length - 1]!] = structuredClone(value);
}

/** One line per problem of a source schema, with a fixed message and a path whose unknown keys are masked. */
function sourceIssueLines(label: string, raw: unknown, schema: z.ZodTypeAny, issues: readonly z.ZodIssue[]): string[] {
  return issues.map((issue) => {
    let what: string;
    switch (issue.code) {
      case "invalid_type": what = `expected ${issue.expected}, found ${issue.received}`; break;
      case "invalid_enum_value": what = `not an allowed value (allowed: ${issue.options.join(", ")})`; break;
      case "invalid_literal": what = "not the required fixed value"; break;
      case "unrecognized_keys": what = `unknown key${issue.keys.length === 1 ? "" : "s"} (${issue.keys.length})`; break;
      case "too_small": case "too_big": what = "out of range or length"; break;
      case "invalid_string": what = "not in the required format"; break;
      default: what = "fails a rule of the source schema";
    }
    return `${label}: ${printPath(issue.path, raw, schema, {})}: ${what}`;
  });
}

interface Places {
  countries: ReadonlyMap<string, string>;
  regions: ReadonlyMap<string, string>;
  countryNames: ReadonlyMap<string, string>;
  regionNames: ReadonlyMap<string, string>;
  regionsContaining(country: string): ReadonlySet<string>;
}

function buildPlaces(catalogues: UserConfigCatalogues): Places {
  const countries = new Map(catalogues.iso.countries.map((country) => [country.alpha2, country.name]));
  const regions = new Map(catalogues.m49.regions.map((region) => [region.code, region.name]));
  return {
    countries,
    regions,
    countryNames: new Map(catalogues.iso.countries.map((country) => [country.name.toLowerCase(), country.alpha2])),
    regionNames: new Map(catalogues.m49.regions.map((region) => [region.name.toLowerCase(), region.code])),
    regionsContaining(country) {
      const entry = catalogues.m49.countries[country];
      const codes = new Set<string>([WORLD_REGION]);
      for (const code of entry ? [entry.region, entry.sub_region, entry.intermediate_region] : []) if (code) codes.add(code);
      return codes;
    },
  };
}

type Place = { country: string } | { region: string } | undefined;

/** A code or an exact catalogue name. Nothing is guessed: no alias, no fuzzy match. */
function resolvePlace(text: string, places: Places): Place {
  const trimmed = text.trim();
  if (/^[A-Za-z]{2}$/.test(trimmed) && places.countries.has(trimmed.toUpperCase())) return { country: trimmed.toUpperCase() };
  if (/^\d{3}$/.test(trimmed) && places.regions.has(trimmed)) return { region: trimmed };
  const byName = places.countryNames.get(trimmed.toLowerCase());
  if (byName !== undefined) return { country: byName };
  const regionByName = places.regionNames.get(trimmed.toLowerCase());
  return regionByName !== undefined ? { region: regionByName } : undefined;
}

const MODE_OF: Readonly<Record<string, "REMOTE" | "HYBRID" | "ONSITE" | undefined>> = {
  REMOTE: "REMOTE",
  REMOTE_FIRST: "REMOTE",
  FULLY_REMOTE: "REMOTE",
  HYBRID: "HYBRID",
  ONSITE: "ONSITE",
  ANY: undefined,
};

const unique = <T>(items: readonly T[]): T[] => [...new Set(items)];

interface Builder {
  report: ConversionReport;
  places: Places;
}

/** The work_mode section, and the fields of work_rules that come from the same legacy sections. */
function buildWorkMode(source: Obj, b: Builder): Obj | undefined {
  const { report, places } = b;
  const workMode = isObj(source.work_mode) ? source.work_mode : {};
  const mobility = isObj(source.mobility) ? source.mobility : {};
  const operations = isObj(source.operations) ? source.operations : {};
  const out: Obj = {};
  const note = (path: string, message: string) => report.notes.push({ path, message });
  const unset = (path: string, why: string) => report.unset.push({ path, why });
  const fold = (from: string[], to: string, rule: string) => report.folded.push({ source: "work_preferences", from, to, rule });

  // Modes. `REMOTE_FIRST` and `FULLY_REMOTE` are REMOTE here; `ANY` states no mode and orders nothing.
  const mapModes = (list: unknown, path: string): ("REMOTE" | "HYBRID" | "ONSITE")[] => {
    const modes: ("REMOTE" | "HYBRID" | "ONSITE")[] = [];
    for (const entry of Array.isArray(list) ? list : []) {
      const mode = MODE_OF[String(entry)];
      if (mode === undefined) note(path, "an entry names no single mode and was left out");
      else modes.push(mode);
    }
    return unique(modes);
  };
  let preferred = mapModes(workMode.preferred, "work_mode.preferred");
  const acceptable = mapModes(workMode.acceptable, "work_mode.acceptable");
  if (preferred.length === 0 && typeof mobility.preferred_work_mode === "string") {
    const single = MODE_OF[mobility.preferred_work_mode];
    if (single !== undefined) {
      preferred = [single];
      fold(["mobility.preferred_work_mode"], "work_mode.preference_order", "SINGLE_PREFERENCE_USED_AS_FIRST");
    } else {
      note("mobility.preferred_work_mode", "names no single mode and was left out");
    }
  }
  let accepted = acceptable;
  if (accepted.length === 0 && preferred.length > 0) {
    accepted = preferred;
    note("work_mode.acceptable", "absent: accepted_modes was taken from the preferred modes");
  }
  if (accepted.length > 0) {
    out.accepted_modes = accepted;
    const notAccepted = preferred.filter((mode) => !accepted.includes(mode));
    if (notAccepted.length > 0) {
      report.dropped.push({ source: "work_preferences", path: "work_mode.preferred", reason: `${notAccepted.length} preferred mode(s) are not accepted modes and cannot be ordered` });
    }
    const ordered = preferred.filter((mode) => accepted.includes(mode));
    out.preference_order = [...ordered, ...accepted.filter((mode) => !ordered.includes(mode))];
    if (preferred.length === 0) note("work_mode.preference_order", "no preferred mode in the sources: the order of the accepted modes was used");
  } else {
    unset("work_mode.accepted_modes", "no acceptable or preferred mode in the sources");
    unset("work_mode.preference_order", "no acceptable or preferred mode in the sources");
  }

  // Office days: a maximum becomes the set 0..max; the Singapore 1 to 3 day tolerance adds or removes 1, 2 and 3.
  const max = typeof workMode.max_office_days_per_week === "number" ? workMode.max_office_days_per_week : undefined;
  const tolerance = typeof mobility.hybrid_sg_1_3_days === "string" ? mobility.hybrid_sg_1_3_days : undefined;
  const days = new Set<number>();
  if (max !== undefined) for (let day = 0; day <= max; day += 1) days.add(day);
  if (tolerance === "ACCEPTABLE" || tolerance === "ACCEPTABLE_LOW_PREFERENCE" || tolerance === "PREFER_NOT") {
    for (const day of [1, 2, 3]) {
      if (max === undefined || day <= max) days.add(day);
      else note("mobility.hybrid_sg_1_3_days", "days above work_mode.max_office_days_per_week were not added: the maximum wins");
    }
    if (tolerance === "PREFER_NOT") note("mobility.hybrid_sg_1_3_days", "a preference to avoid is not a rejection: the days stay accepted");
  } else if (tolerance === "UNACCEPTABLE") {
    for (const day of [1, 2, 3]) days.delete(day);
  }
  const officeDays: Obj = {};
  if (days.size > 0) {
    officeDays.accepted = [...days].sort((a, c) => a - c);
    fold(["work_mode.max_office_days_per_week", "mobility.hybrid_sg_1_3_days"].filter((path) => getPath(source, path) !== undefined), "work_mode.office_days.accepted", "MAXIMUM_TO_SET_WITH_TOLERANCE");
  } else {
    unset("work_mode.office_days.accepted", "neither a maximum nor an acceptable 1 to 3 day tolerance in the sources");
  }
  const unstated = workMode.hybrid_without_office_days_allowed;
  if (typeof unstated === "boolean") {
    officeDays.without_stated_days = unstated ? "ACCEPT" : "NEEDS_VERIFICATION";
    fold(["work_mode.hybrid_without_office_days_allowed"], "work_mode.office_days.without_stated_days", "BOOLEAN_TO_ACCEPT_OR_NEEDS_VERIFICATION");
  } else {
    unset("work_mode.office_days.without_stated_days", "work_mode.hybrid_without_office_days_allowed is not in the sources");
  }
  if (Object.keys(officeDays).length > 0) out.office_days = officeDays;

  // Home base: a code, or an exact catalogue name.
  let homeCountry: string | undefined;
  if (typeof mobility.employment_home_base === "string") {
    const place = resolvePlace(mobility.employment_home_base, places);
    if (place !== undefined && "country" in place) {
      homeCountry = place.country;
      out.home_base = { country: place.country };
      fold(["mobility.employment_home_base"], "work_mode.home_base.country", "NAME_TO_ISO_CODE");
    } else {
      report.unresolved.push({ path: "mobility.employment_home_base", count: 1 });
      unset("work_mode.home_base.country", "the home base is not an ISO 3166-1 code or an exact catalogue country name");
    }
  } else {
    unset("work_mode.home_base.country", "mobility.employment_home_base is not in the sources");
  }

  // Remote scope. The first rule that decides wins; the rule is named in the report, never a value.
  const authorized = Array.isArray(workMode.authorized_regions) ? workMode.authorized_regions.map(String) : [];
  const resolved = authorized.map((entry) => resolvePlace(entry, places));
  const unresolvedCount = resolved.filter((place) => place === undefined).length;
  if (unresolvedCount > 0) report.unresolved.push({ path: "work_mode.authorized_regions", count: unresolvedCount });
  const authorizedRegions = resolved.flatMap((place) => (place !== undefined && "region" in place ? [place.region] : []));
  const authorizedCountries = resolved.flatMap((place) => (place !== undefined && "country" in place ? [place.country] : []));
  const residency = mobility.requires_residency_in_home_base;
  const countryListRemote = mobility.accept_country_list_remote;
  const remoteInputs = ["work_mode.authorized_regions", "mobility.requires_residency_in_home_base", "mobility.accept_country_list_remote"].filter((path) => getPath(source, path) !== undefined);
  let remote: Obj | undefined;
  let rule = "";
  if (residency === true) {
    remote = { scope: "HOME_COUNTRY" };
    rule = "RESIDENCY_REQUIRED";
    if (countryListRemote === true) note("mobility.accept_country_list_remote", "conflicts with requires_residency_in_home_base: the residency requirement won");
  } else {
    const containing = homeCountry === undefined ? authorizedRegions : authorizedRegions.filter((code) => places.regionsContaining(homeCountry!).has(code));
    const region = containing.find((code) => code !== WORLD_REGION);
    if (region !== undefined) {
      remote = { scope: "REGION", region };
      rule = "AUTHORIZED_REGION_CONTAINING_HOME";
    } else if (authorizedRegions.includes(WORLD_REGION)) {
      remote = { scope: "WORLDWIDE" };
      rule = "AUTHORIZED_WORLD";
    } else if (authorizedCountries.length > 0 && homeCountry !== undefined && authorizedCountries.every((code) => code === homeCountry)) {
      remote = { scope: "HOME_COUNTRY" };
      rule = "AUTHORIZED_HOME_COUNTRY_ONLY";
    } else if (countryListRemote === true) {
      remote = { scope: "WORLDWIDE" };
      rule = "COUNTRY_LIST_REMOTE_ACCEPTED";
    }
    if (authorizedRegions.length > 0 && containing.length === 0 && homeCountry !== undefined) {
      note("work_mode.authorized_regions", "no listed region contains the home base country, so none sets the scope");
    }
  }
  if (remote !== undefined) {
    out.remote_accepted_from = remote;
    fold(remoteInputs, "work_mode.remote_accepted_from", rule);
  } else {
    unset("work_mode.remote_accepted_from", "no territory field in the sources decides a scope");
  }

  // Travel needs both parts. A missing frequent-travel flag reads as false, as the legacy reader does.
  const travelMax = mobility.travel_max_pct;
  if (typeof travelMax === "number") {
    const frequent = operations.frequent_travel_allowed;
    out.travel = { max_percent: travelMax, frequent_travel: frequent === true ? "ACCEPT" : "REJECT" };
    if (typeof frequent === "boolean") fold(["operations.frequent_travel_allowed"], "work_mode.travel.frequent_travel", "BOOLEAN_TO_ACCEPT_OR_REJECT");
    else note("operations.frequent_travel_allowed", "absent: read as false (REJECT), as the legacy reader does");
  } else if (operations.frequent_travel_allowed !== undefined) {
    unset("work_mode.travel", "operations.frequent_travel_allowed needs mobility.travel_max_pct, which is not in the sources");
  }

  // Living travel.
  const living: Obj = {};
  const placeList = (key: "living_travel_acceptable_regions" | "living_travel_excluded_regions", allowCountries: boolean): string[] | undefined => {
    const entries = mobility[key];
    if (!Array.isArray(entries)) return undefined;
    const codes: string[] = [];
    let bad = 0;
    for (const entry of entries) {
      const place = resolvePlace(String(entry), places);
      if (place === undefined || (!allowCountries && "country" in place)) bad += 1;
      else codes.push("country" in place ? place.country : place.region);
    }
    if (bad > 0) report.unresolved.push({ path: `mobility.${key}`, count: bad });
    return unique(codes);
  };
  const acceptableRegions = placeList("living_travel_acceptable_regions", false);
  if (acceptableRegions !== undefined) {
    living.acceptable_regions = acceptableRegions;
    fold(["mobility.living_travel_acceptable_regions"], "work_mode.living_travel.acceptable_regions", "NAME_TO_M49_CODE");
  }
  const excluded = placeList("living_travel_excluded_regions", true);
  if (excluded !== undefined) {
    living.excluded = excluded;
    fold(["mobility.living_travel_excluded_regions"], "work_mode.living_travel.excluded", "NAME_TO_ISO_OR_M49_CODE");
  }
  if (Object.keys(living).length > 0) out.living_travel = living;

  return Object.keys(out).length > 0 ? out : undefined;
}

/** Plain moves, driven by the table: the value at `path` of a source goes to `to` as it is. */
function applyMoves(source: LegacySource, from: unknown, target: Obj, report: ConversionReport, skip: ReadonlySet<string> = new Set()): void {
  for (const entry of LEGACY_DISPOSITION) {
    if (entry.source !== source || entry.kind !== "MOVED" || entry.to === undefined || skip.has(entry.path)) continue;
    const value = getPath(from, entry.path);
    if (value === undefined) continue;
    setPath(target, entry.to, value);
    report.moved.push({ source, from: entry.path, to: entry.to });
  }
}

function stripUnknown(label: LegacySource, raw: unknown, parsed: unknown, schema: z.ZodTypeAny, report: ConversionReport): void {
  const stripped = findStrippedKeys(raw, parsed);
  const byParent = new Map<string, number>();
  for (const path of stripped) {
    const parent = path.length === 1 ? "(top level)" : printPath(path.slice(0, -1), raw, schema, {});
    byParent.set(parent, (byParent.get(parent) ?? 0) + 1);
  }
  for (const [path, count] of byParent) report.unknownKeys.push({ source: label, path, count });
}

const emptyReport = (): ConversionReport => ({
  moved: [], folded: [], dropped: [], contradictions: [], notes: [], unresolved: [], unset: [], unknownKeys: [], sourceProblems: [],
  check: { ok: false, errors: [], warnings: [] },
});

export interface ConversionResult {
  /** The new file's content as plain data, key order as the file should hold it. Never contains `undefined`. */
  document: Obj;
  report: ConversionReport;
  /** False when a source could not be read: no document should be written then. */
  sourcesOk: boolean;
}

/** The list limit is no field of the legacy design schema: take it out before the strict parse, and check it apart. */
function splitDesignLimit(design: unknown): { design: unknown; limit: unknown } {
  if (!isObj(design) || !isObj(design.lists) || !Object.prototype.hasOwnProperty.call(design.lists, "list_age_limit_days")) return { design, limit: undefined };
  const { list_age_limit_days: limit, ...lists } = design.lists;
  return { design: { ...design, lists }, limit };
}

export function convertLegacySources(sources: LegacySources, catalogues: UserConfigCatalogues, options: ConvertOptions = {}): ConversionResult {
  const report = emptyReport();
  const places = buildPlaces(catalogues);
  const builder: Builder = { report, places };
  const doc: Obj = { schema_version: USER_CONFIG_VERSION, config_name: options.configName ?? "Converted user config" };
  let sourcesOk = true;

  // ---- work preferences ----
  let work: Obj | undefined;
  if (sources.workPreferences === undefined) {
    report.sourceProblems.push("work_preferences: no work-preferences source was given");
    sourcesOk = false;
  } else {
    const parsed = WorkPreferencesJsonSchema.safeParse(sources.workPreferences);
    if (!parsed.success) {
      report.sourceProblems.push(...sourceIssueLines("work_preferences", sources.workPreferences, WorkPreferencesJsonSchema, parsed.error.issues));
      sourcesOk = false;
    } else {
      work = parsed.data as Obj;
      stripUnknown("work_preferences", sources.workPreferences, parsed.data, WorkPreferencesJsonSchema, report);
      const known = new Set(Object.keys(WorkPreferencesJsonSchema.shape));
      const extra = Object.keys(parsed.data).filter((key) => !known.has(key)).length;
      if (extra > 0) report.unknownKeys.push({ source: "work_preferences", path: "(top level)", count: extra });
    }
  }

  // ---- ranking design ----
  let design: Obj | undefined;
  let limit: unknown;
  if (sources.rankingDesign === undefined) {
    report.sourceProblems.push("ranking_design: no ranking-design source was given");
    sourcesOk = false;
  } else {
    const split = splitDesignLimit(sources.rankingDesign);
    limit = split.limit;
    const parsed = RankingDesignSchema.safeParse(split.design);
    if (!parsed.success) {
      report.sourceProblems.push(...sourceIssueLines("ranking_design", split.design, RankingDesignSchema, parsed.error.issues));
      sourcesOk = false;
    } else {
      design = parsed.data as Obj;
    }
  }

  // ---- lane intent: the lane file wins over the work-preferences file ----
  let laneIntent: unknown;
  let laneFromFile = false;
  if (sources.lanePreferences !== undefined) {
    const raw = isObj(sources.lanePreferences) && isObj(sources.lanePreferences.lane_intent) ? sources.lanePreferences.lane_intent : sources.lanePreferences;
    // Parsed with the same strict schema the work-preferences file uses, through a wrapper so one schema gives the paths.
    const wrapper = WorkPreferencesJsonSchema.pick({ lane_intent: true });
    const parsed = wrapper.safeParse({ lane_intent: raw });
    if (!parsed.success || parsed.data.lane_intent === undefined) {
      report.sourceProblems.push(...(parsed.success ? ["lane_preferences: the file holds no lane_intent"] : sourceIssueLines("lane_preferences", { lane_intent: raw }, wrapper, parsed.error.issues)));
      sourcesOk = false;
    } else {
      laneIntent = parsed.data.lane_intent;
      laneFromFile = true;
      if (work && work.lane_intent !== undefined) report.notes.push({ path: "lane_intent", message: "both the work-preferences file and the lane file hold lane_intent: the lane file was used" });
    }
  }

  // ---- title rules already in the new shape ----
  if (sources.titleRules !== undefined) {
    if (Array.isArray(sources.titleRules)) {
      doc.title_rules = structuredClone(sources.titleRules);
    } else {
      report.sourceProblems.push("title_rules: the file is not a list of rules");
      sourcesOk = false;
    }
  }

  if (!sourcesOk) return { document: doc, report, sourcesOk };

  // ---- the new document: built into `target`, then written in file order ----
  const target: Obj = {};
  if (work) {
    if (typeof work.profile_key === "string") target.profile_ref = { profile_key: work.profile_key };
    const workMode = buildWorkMode(work, builder);
    if (workMode !== undefined) target.work_mode = workMode;
    applyMoves("work_preferences", work, target, report, laneFromFile ? new Set(["lane_intent"]) : new Set());
    const operations = getPath(target, "work_rules.operations");
    if (isObj(operations)) {
      for (const field of ["regular_on_call_allowed", "shift_work_allowed"]) {
        if (operations[field] === undefined) {
          operations[field] = false;
          report.notes.push({ path: `operations.${field}`, message: "absent: read as false, as the legacy reader does" });
        }
      }
    }
    foldFreshness(work, target, report);
  }
  if (laneFromFile && laneIntent !== undefined) {
    target.lane_intent = structuredClone(laneIntent);
    report.moved.push({ source: "lane_preferences", from: "lane_intent", to: "lane_intent" });
  }
  if (doc.title_rules !== undefined) {
    target.title_rules = doc.title_rules;
    report.moved.push({ source: "title_rules", from: "(each rule)", to: "title_rules" });
  }
  if (design) {
    applyMoves("ranking_design", design, target, report);
    const lists: Obj = isObj(target.lists) ? target.lists : {};
    if (limit !== undefined) {
      if (typeof limit === "number" && Number.isInteger(limit) && limit > 0) {
        lists.list_age_limit_days = limit;
        report.moved.push({ source: "ranking_design", from: "lists.list_age_limit_days", to: "lists.list_age_limit_days" });
      } else {
        report.sourceProblems.push("ranking_design: lists.list_age_limit_days: expected a positive whole number");
        return { document: doc, report, sourcesOk: false };
      }
    }
    if (lists.list_age_limit_days === undefined) {
      report.unset.push({ path: "lists.list_age_limit_days", why: "no value in the sources and no default: set it in the file (ADR 0002 decision 12)" });
    }
    if (Object.keys(lists).length > 0) target.lists = lists;
  }

  // Dropped fields are reported when the source holds them, with their fixed reason.
  for (const entry of LEGACY_DISPOSITION) {
    if (entry.kind !== "DROPPED" || entry.code === undefined || entry.source !== "work_preferences") continue;
    if (getPath(work, entry.path) !== undefined) report.dropped.push({ source: entry.source, path: entry.path, reason: DROP_REASONS[entry.code] });
  }
  // A legacy value that asks for the opposite of a fixed engine rule. Names only; the value is never copied.
  for (const rule of CONTRADICTIONS) {
    if (getPath(work, rule.path) === rule.value) report.contradictions.push({ path: rule.path, rule: rule.rule });
  }

  const document: Obj = { schema_version: doc.schema_version, config_name: doc.config_name };
  for (const key of FILE_ORDER) if (target[key] !== undefined) document[key] = target[key];
  report.check = checkUserConfigDocument(document, catalogues);
  return { document, report, sourcesOk: true };
}

const FILE_ORDER = ["profile_ref", "work_mode", "work_rules", "title_rules", "stage3", "lane_intent", "roles", "sectors", "lists"] as const;

/** Legacy values that contradict a fixed engine rule (ADR 0002 decision 10). */
const CONTRADICTIONS: readonly { path: string; value: unknown; rule: string }[] = [
  { path: "freshness.stale_gate_disposition", value: "HARD_REJECT", rule: "posting age never rejects" },
  { path: "work_mode.hybrid_without_office_days_allowed", value: false, rule: "unstated office days never reject (they need verification)" },
  { path: "work_mode.remote_without_territory_allowed", value: false, rule: "a listing label alone is not evidence, and an unknown territory never rejects" },
  { path: "work_mode.unknown_work_authorization_needs_verification", value: false, rule: "an unknown fact needs verification and never rejects" },
];

/** `freshness.freshness_ranking_weight` is the Top 10 freshness weight: its place is `application_priority_weights.freshness_pct`. */
function foldFreshness(work: Obj, target: Obj, report: ConversionReport): void {
  const weight = getPath(work, "freshness.freshness_ranking_weight");
  if (typeof weight !== "number") return;
  const weights = getPath(target, "stage3.application_priority_weights");
  if (!isObj(weights)) {
    report.unset.push({ path: "stage3.application_priority_weights", why: "freshness_ranking_weight alone cannot form the three weights, which must total 100" });
    return;
  }
  report.folded.push({ source: "work_preferences", from: ["freshness.freshness_ranking_weight"], to: "stage3.application_priority_weights.freshness_pct", rule: "SAME_FIELD_AS_FRESHNESS_PCT" });
  if (weights.freshness_pct !== weight) {
    report.notes.push({ path: "freshness.freshness_ranking_weight", message: "differs from application_priority_weights.freshness_pct: the latter was kept, since the three weights must total 100" });
  }
}

/** The report as lines to print: field paths, fixed texts and counts. No value of a source. */
export function formatReport(report: ConversionReport): string[] {
  const lines: string[] = [];
  lines.push(`moved as they are: ${report.moved.length}`);
  for (const item of report.moved) lines.push(`  ${item.source}: ${item.from} -> ${item.to}`);
  lines.push(`rewritten: ${report.folded.length}`);
  for (const item of report.folded) lines.push(`  ${item.source}: ${item.from.join(", ")} -> ${item.to} (${item.rule})`);
  lines.push(`dropped: ${report.dropped.length}`);
  for (const item of report.dropped) lines.push(`  ${item.source}: ${item.path}: ${item.reason}`);
  lines.push(`contradict a fixed engine rule (ADR 0002 decision 10), not copied: ${report.contradictions.length}`);
  for (const item of report.contradictions) lines.push(`  ${item.path}: ${item.rule}`);
  lines.push(`notes: ${report.notes.length}`);
  for (const item of report.notes) lines.push(`  ${item.path}: ${item.message}`);
  lines.push(`place entries that could not be resolved: ${report.unresolved.reduce((sum, item) => sum + item.count, 0)}`);
  for (const item of report.unresolved) lines.push(`  ${item.path}: ${item.count}`);
  lines.push(`left unset: ${report.unset.length}`);
  for (const item of report.unset) lines.push(`  ${item.path}: ${item.why}`);
  lines.push(`unknown keys not copied: ${report.unknownKeys.reduce((sum, item) => sum + item.count, 0)}`);
  for (const item of report.unknownKeys) lines.push(`  ${item.source}: ${item.path}: ${item.count}`);
  for (const problem of report.sourceProblems) lines.push(`source problem: ${problem}`);
  for (const warning of report.check.warnings) lines.push(`check warning: ${warning}`);
  for (const error of report.check.errors) lines.push(`check error: ${error}`);
  return lines;
}
