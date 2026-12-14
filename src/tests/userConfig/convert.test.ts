/**
 * The one-off converter (ADR 0002, plan row 2). Golden test on invented fixtures only: the converted output validates,
 * the round trip equals the source for every field that has a destination, every legacy field is classified, and
 * nothing a source holds is printed. No file under private/ is read; the command tests write only into a temporary
 * folder named `private`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as yaml from "js-yaml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  DROP_REASONS,
  LEGACY_DISPOSITION,
  checkOutputPath,
  checkUserConfigText,
  convertLegacySources,
  formatReport,
  getPath,
  joinStage3,
  loadCatalogues,
  parseConvertArgs,
  runConvert,
  runUserConfigCheck,
  splitStage3,
  type LegacySources,
  type UserConfigCatalogues,
} from "../../app/userConfig/index.js";
import { RankingDesignSchema } from "../../modules/decision/index.js";
import { splitWorkMode } from "../../modules/policy/index.js";
import { FreshnessPolicySchema, MobilityPreferencesSchema } from "../../policy/stage3Contracts.js";
import {
  EmploymentPreferenceSchema,
  OperationsPreferenceSchema,
  WorkCompositionPreferenceSchema,
  WorkModePreferenceSchema,
  WorkPreferencesJsonSchema,
} from "../../profile/contracts.js";

const ROOT = path.resolve(__dirname, "../../..");
const catalogues: UserConfigCatalogues = loadCatalogues();

// Strings that must never appear in anything the converter prints.
const SENTINEL_EMPLOYER = "Zebra Sentinel 7c1d";
const SENTINEL_PLACE = "Atlantis Sentinel 91";
const SENTINEL_KEY = "sentinel_key_44";
const SENTINEL_TOP = "sentinel_top_44";

/** Every field of the legacy work-preferences file, with invented values. */
function legacyWork(): Record<string, any> {
  return {
    profile_key: "example_converter",
    work_mode: {
      preferred: ["REMOTE_FIRST", "HYBRID"],
      acceptable: ["REMOTE", "HYBRID"],
      max_office_days_per_week: 3,
      onsite_only_allowed: false,
      hybrid_without_office_days_allowed: true,
      authorized_regions: ["Southern Europe"],
      remote_without_territory_allowed: true,
      reject_explicit_foreign_territory: true,
      unknown_work_authorization_needs_verification: true,
    },
    work_composition: {
      preferred_building_research_pct_min: 70,
      minimum_building_research_pct: 50,
      preferred_interaction_pct_max: 20,
      external_client_primary_allowed: false,
      people_management_primary_allowed: false,
    },
    operations: { regular_on_call_allowed: false, shift_work_allowed: false, frequent_travel_allowed: true },
    employment: { full_time_preferred: true, contract_allowed: true },
    lane_intent: {
      schema_version: "1.0.0",
      lane_weights: {
        CORE_AI_DATA: 30,
        LEGAL_REGTECH: 20,
        UNIVERSITY_AI_RESEARCH: 10,
        HEALTH_BIO_PHARMA: 10,
        INVESTMENT_MARKETS_FINTECH: 10,
        SOCIAL_IMPACT_MULTILATERAL: 20,
      },
      lane_preferences: { CORE_AI_DATA: { interest_rating: 5, preferred_role_families: ["builder"], acceptable_role_families: [], excluded_role_families: [], preferred_subdomains: [], acceptable_subdomains: [], excluded_subdomains: [], preferred_organization_types: [], acceptable_organization_types: [], excluded_organization_types: [] } },
      cross_lane_work_style_signals: { positive: ["hands-on"], negative: [] },
    },
    mobility: {
      employment_home_base: "Portugal",
      preferred_work_mode: "FULLY_REMOTE",
      temporary_foreign_work_days_per_year: 60,
      preferred_max_days_single_foreign_location: 21,
      accept_country_list_remote: true,
      requires_residency_in_home_base: false,
      quarterly_office_visit: "ACCEPTABLE",
      company_gatherings_1_2_per_year: "ACCEPTABLE_LOW_PREFERENCE",
      travel_max_pct: 20,
      hybrid_sg_1_3_days: "ACCEPTABLE",
      timezone_preferences: { EUROPE: 100, US_EAST: 60, APAC: 20 },
      living_travel_excluded_regions: ["France", SENTINEL_PLACE],
      living_travel_acceptable_regions: ["Northern Europe", "021"],
      onsite_exception_employers: [SENTINEL_EMPLOYER],
    },
    employment_structure: { structure_ranking: ["SG_EMPLOYEE", "EOR_EMPLOYEE"], stability_ranking: ["PERMANENT", "LONG_CONTRACT"] },
    compensation: {
      target_salary_basis: "GROSS",
      fx_rate_max_age_days: 7,
      startup_min_cash_salary_monthly_sgd: 6000,
      commercial_min_annual_sgd: 100000,
      commercial_target_annual_sgd: 140000,
      university_research_min_annual_sgd: 80000,
      mission_multilateral_min_annual_sgd: 90000,
      disposition_below_floor: "PREVENT_APPLY_NOW",
    },
    freshness: { max_posting_age_days: 30, stale_gate_disposition: "WARN", freshness_ranking_weight: 25 },
    application_priority_weights: { base_rank_pct: 60, freshness_pct: 25, remote_freedom_pct: 15 },
    company_stage_preferences: { preferred: ["SERIES_C_PLUS"], conditional: ["SERIES_A_B"], excluded: ["UNDERFUNDED_EARLY_STARTUP"], underfunded_startup_prevents_apply_now: true },
    market_opportunities: { preferred: ["orchards"], excluded: ["fireworks"] },
    research_geographies: { preferred_regions: ["Europe"], excluded_regions: [], excluded_institution_countries: [] },
    watchlist: { watchlist_companies: [SENTINEL_EMPLOYER], preferred_categories: ["DEVELOPER_TOOLS"], excluded_employers: [], excluded_operating_models: ["staffing"], allowed_exceptions: [] },
    culture_priorities: [{ priority_order: 1, name: "Autonomy", configured_weight: 50 }],
  };
}

function legacyDesign(limit: number | null = 45): Record<string, any> {
  const design = JSON.parse(fs.readFileSync(path.join(ROOT, "fixtures/ranking_design.example.json"), "utf8"));
  design.lists.overall_from_unsaved_only = false;
  if (limit !== null) design.lists.list_age_limit_days = limit;
  return design;
}

const convert = (sources: Partial<LegacySources> = {}, name?: string) =>
  convertLegacySources({ workPreferences: legacyWork(), rankingDesign: legacyDesign(), ...sources }, catalogues, name ? { configName: name } : {});

describe("golden: the converted file validates", () => {
  it("passes the same check as config:check, with no problem", () => {
    const { document, report, sourcesOk } = convert();
    expect(sourcesOk).toBe(true);
    expect(report.check.errors).toEqual([]);
    expect(report.check.ok).toBe(true);
    expect(report.sourceProblems).toEqual([]);
    expect(document.schema_version).toBe("user_config_v1");
  });

  it("still passes after it is written as YAML and read back", () => {
    const { document } = convert();
    const result = checkUserConfigText(yaml.dump(document, { noRefs: true, lineWidth: -1 }), catalogues);
    expect(result.errors).toEqual([]);
  });

  it("keeps stage3 as ONE section: it splits into stage3 and stage3_ranking only at publish", () => {
    const { document } = convert();
    expect(document).toHaveProperty("stage3");
    expect(document).not.toHaveProperty("stage3_ranking");
    const section = document.stage3 as any;
    const parts = splitStage3(section);
    expect(joinStage3(parts.stage3, parts.stage3_ranking)).toEqual(section);
  });

  it("splits work_mode losslessly, so the converted section is a valid input to the storage split", () => {
    const { document } = convert();
    const parts = splitWorkMode(document.work_mode as any);
    expect(Object.keys(parts.work_mode).length).toBeGreaterThan(0);
  });

  it("writes lane_intent with the explicit lane_weights as given", () => {
    const source = legacyWork();
    const { document } = convert();
    expect((document.lane_intent as any).lane_weights).toEqual(source.lane_intent.lane_weights);
  });

  it("uses the lane preferences file over the work-preferences file when both are given", () => {
    const lane = { lane_intent: { ...legacyWork().lane_intent, lane_weights: { CORE_AI_DATA: 40, LEGAL_REGTECH: 20, UNIVERSITY_AI_RESEARCH: 10, HEALTH_BIO_PHARMA: 10, INVESTMENT_MARKETS_FINTECH: 10, SOCIAL_IMPACT_MULTILATERAL: 10 } } };
    const { document, report } = convert({ lanePreferences: lane });
    expect((document.lane_intent as any).lane_weights.CORE_AI_DATA).toBe(40);
    expect(report.moved.some((item) => item.source === "lane_preferences" && item.to === "lane_intent")).toBe(true);
    expect(report.moved.some((item) => item.source === "work_preferences" && item.to === "lane_intent")).toBe(false);
    expect(report.check.ok).toBe(true);
  });

  it("accepts a lane file that is the lane_intent object itself", () => {
    const { document, report } = convert({ lanePreferences: legacyWork().lane_intent });
    expect(report.sourceProblems).toEqual([]);
    expect((document.lane_intent as any).lane_weights.CORE_AI_DATA).toBe(30);
  });

  it("carries title rules that are already in the new shape, and refuses a title-rules file that is not a list", () => {
    const rules = [{
      id: "invented_rule", effect: "HARD_REJECT", reason_code: "NON_TARGET_ROLE_FAMILY", scope: "TITLE_MAIN_ROLE",
      match: { kind: "PHRASES", any: ["lamp lighter"] }, examples: { reject: ["Senior Lamp Lighter"], keep: ["Lamp Engineer"] },
    }];
    const ok = convert({ titleRules: rules });
    expect((ok.document.title_rules as any[]).length).toBe(1);
    expect(ok.report.check.errors).toEqual([]);
    const bad = convert({ titleRules: { not: "a list" } });
    expect(bad.sourcesOk).toBe(false);
  });

  it("gives the file a label that is not a person's name unless one is passed", () => {
    expect(convert().document.config_name).toBe("Converted user config");
    expect(convert({}, "Invented label").document.config_name).toBe("Invented label");
  });
});

describe("round trip: every field with a destination keeps its value", () => {
  const work = legacyWork();
  const design = legacyDesign();
  const { document, report } = convert();
  const sourceOf = (source: string) => (source === "ranking_design" ? design : work);

  it("copies each MOVED field exactly (table-driven)", () => {
    const moved = LEGACY_DISPOSITION.filter((entry) => entry.kind === "MOVED" && (entry.source === "work_preferences" || entry.source === "ranking_design"));
    expect(moved.length).toBeGreaterThan(30);
    for (const entry of moved) {
      const from = getPath(sourceOf(entry.source), entry.path);
      expect(from, `fixture lacks ${entry.source}:${entry.path}`).toBeDefined();
      expect(getPath(document, entry.to!), `${entry.path} -> ${entry.to}`).toEqual(from);
    }
  });

  it("reports exactly the MOVED entries the table lists, no more and no fewer", () => {
    const listed = LEGACY_DISPOSITION.filter((entry) => entry.kind === "MOVED" && (entry.source === "work_preferences" || entry.source === "ranking_design"))
      .map((entry) => `${entry.source}|${entry.path}|${entry.to}`).sort();
    const reported = report.moved.map((item) => `${item.source}|${item.from}|${item.to}`).sort();
    expect(reported).toEqual(listed);
  });

  it("rewrites each FOLDED field to the value its rule gives", () => {
    const wm = document.work_mode as any;
    expect(wm.accepted_modes).toEqual(["REMOTE", "HYBRID"]);
    expect(wm.preference_order).toEqual(["REMOTE", "HYBRID"]); // REMOTE_FIRST is REMOTE
    expect(wm.office_days.accepted).toEqual([0, 1, 2, 3]); // max 3, tolerance ACCEPTABLE
    expect(wm.office_days.without_stated_days).toBe("ACCEPT");
    expect(wm.home_base).toEqual({ country: "PT" });
    expect(wm.remote_accepted_from).toEqual({ scope: "REGION", region: "039" });
    expect(wm.travel).toEqual({ max_percent: 20, frequent_travel: "ACCEPT" });
    expect(wm.living_travel.excluded).toEqual(["FR"]);
    expect(wm.living_travel.acceptable_regions).toEqual(["154", "021"]);
    expect(wm.living_travel.temporary_foreign_work_days_per_year).toBe(60);
    expect(wm.living_travel.max_days_single_foreign_location).toBe(21);
    expect(wm.office_days.occasional_visits).toEqual({ quarterly_office_visit: "ACCEPTABLE", company_gatherings: "ACCEPTABLE_LOW_PREFERENCE" });
    expect(wm.timezone_preference).toEqual(work.mobility.timezone_preferences);
    expect(wm.exceptions).toEqual({ employer_exceptions: [SENTINEL_EMPLOYER] });
    expect((document.stage3 as any).application_priority_weights.freshness_pct).toBe(work.freshness.freshness_ranking_weight);
  });

  it("keeps work_composition, operations and employment in work_rules, and frequent travel in work_mode.travel", () => {
    const rules = document.work_rules as any;
    expect(rules.work_composition).toEqual(work.work_composition);
    expect(rules.employment).toEqual(work.employment);
    expect(rules.operations).toEqual({ regular_on_call_allowed: false, shift_work_allowed: false });
    expect(rules.operations).not.toHaveProperty("frequent_travel_allowed");
  });

  it("leaves no retired or dropped field in the output", () => {
    const text = JSON.stringify(document);
    for (const name of ["stale_gate_disposition", "max_posting_age_days", "freshness_ranking_weight", "hybrid_sg_1_3_days", "onsite_only_allowed", "remote_without_territory_allowed", "reject_explicit_foreign_territory", "unknown_work_authorization_needs_verification"]) {
      expect(text, name).not.toContain(name);
    }
    expect(document).not.toHaveProperty("mobility");
    expect(document).not.toHaveProperty("freshness");
  });

  it("reports the dropped fields by path and fixed reason", () => {
    const dropped = report.dropped.map((item) => item.path).sort();
    expect(dropped).toEqual([
      "freshness.max_posting_age_days",
      "freshness.stale_gate_disposition",
      "work_mode.onsite_only_allowed",
      "work_mode.reject_explicit_foreign_territory",
      "work_mode.remote_without_territory_allowed",
      "work_mode.unknown_work_authorization_needs_verification",
    ].sort());
    for (const item of report.dropped) expect(Object.values(DROP_REASONS)).toContain(item.reason);
  });
});

describe("every legacy field is classified", () => {
  const classified = new Set(LEGACY_DISPOSITION.filter((entry) => entry.source === "work_preferences").map((entry) => entry.path));
  const covered = (pathName: string) => pathName.split(".").some((_, index, parts) => classified.has(parts.slice(0, index + 1).join(".")));

  it("has an entry for each field of the work-preferences sections that are split by field", () => {
    const sections: [string, Record<string, unknown>][] = [
      ["work_mode", WorkModePreferenceSchema.shape],
      ["work_composition", WorkCompositionPreferenceSchema.shape],
      ["operations", OperationsPreferenceSchema.shape],
      ["employment", EmploymentPreferenceSchema.shape],
      ["mobility", MobilityPreferencesSchema.shape],
      ["freshness", FreshnessPolicySchema.shape],
    ];
    for (const [section, shape] of sections) {
      for (const field of Object.keys(shape)) expect(covered(`${section}.${field}`), `${section}.${field}`).toBe(true);
    }
  });

  it("has an entry for each of the 15 sections of the work-preferences file", () => {
    const sections = Object.keys(WorkPreferencesJsonSchema.shape).filter((key) => key !== "schema_version" && key !== "profile_key");
    expect(sections.length).toBe(15);
    const wholeOrSplit = (section: string) => covered(section) || [...classified].some((entry) => entry.startsWith(`${section}.`));
    for (const section of sections) expect(wholeOrSplit(section), section).toBe(true);
  });

  it("has an entry for each field of the ranking design", () => {
    const designPaths = new Set(LEGACY_DISPOSITION.filter((entry) => entry.source === "ranking_design").map((entry) => entry.path));
    for (const key of Object.keys(RankingDesignSchema.innerType().shape)) {
      if (key === "schema_version") continue;
      const hit = key === "lists" ? [...designPaths].some((p) => p.startsWith("lists.")) : designPaths.has(key);
      expect(hit, key).toBe(true);
    }
    const listFields = Object.keys((RankingDesignSchema.innerType().shape.lists as any).shape);
    for (const field of listFields) expect(designPaths.has(`lists.${field}`), `lists.${field}`).toBe(true);
  });

  it("fills every table entry in the fixture, so the round trip tests all of them", () => {
    const work = legacyWork();
    const design = legacyDesign();
    for (const entry of LEGACY_DISPOSITION) {
      if (entry.source === "title_rules" || entry.source === "lane_preferences") continue;
      expect(getPath(entry.source === "ranking_design" ? design : work, entry.path), `${entry.source}:${entry.path}`).toBeDefined();
    }
  });

  it("counts a key the sources do not know, by parent path, and never names it", () => {
    const work = legacyWork();
    work.mobility[SENTINEL_KEY] = 1;
    work[SENTINEL_TOP] = { x: 1 };
    const { report, document } = convert({ workPreferences: work });
    expect(report.unknownKeys.reduce((sum, item) => sum + item.count, 0)).toBe(2);
    const text = formatReport(report).join("\n");
    expect(text).not.toContain(SENTINEL_KEY);
    expect(text).not.toContain(SENTINEL_TOP);
    expect(JSON.stringify(document)).not.toContain(SENTINEL_KEY);
    expect(JSON.stringify(document)).not.toContain(SENTINEL_TOP);
  });
});

describe("the list age limit has no default", () => {
  it("leaves it unset and says so when the source has no value", () => {
    const { document, report } = convert({ rankingDesign: legacyDesign(null) });
    expect(getPath(document, "lists.list_age_limit_days")).toBeUndefined();
    expect(document).toHaveProperty("lists");
    expect(report.unset.some((item) => item.path === "lists.list_age_limit_days")).toBe(true);
    // The file is then not valid until the user sets it: the check names the path.
    expect(report.check.ok).toBe(false);
    expect(report.check.errors.some((error) => error.startsWith("lists.list_age_limit_days"))).toBe(true);
  });

  it("copies a positive whole number from the source and refuses any other value", () => {
    expect(getPath(convert({ rankingDesign: legacyDesign(45) }).document, "lists.list_age_limit_days")).toBe(45);
    for (const bad of [0, -3, 2.5, "45"]) {
      const design = legacyDesign(null);
      design.lists.list_age_limit_days = bad;
      expect(convert({ rankingDesign: design }).sourcesOk, String(bad)).toBe(false);
    }
  });

  it("never takes the retired max_posting_age_days as the limit", () => {
    const { document, report } = convert({ rankingDesign: legacyDesign(null) });
    expect(getPath(document, "lists.list_age_limit_days")).toBeUndefined();
    expect(report.dropped.some((item) => item.path === "freshness.max_posting_age_days")).toBe(true);
  });
});

describe("legacy fields that contradict a fixed engine rule", () => {
  it("are reported by name and never copied", () => {
    const work = legacyWork();
    work.freshness.stale_gate_disposition = "HARD_REJECT";
    work.work_mode.hybrid_without_office_days_allowed = false;
    work.work_mode.remote_without_territory_allowed = false;
    work.work_mode.unknown_work_authorization_needs_verification = false;
    const { document, report } = convert({ workPreferences: work });
    expect(report.contradictions.map((item) => item.path).sort()).toEqual([
      "freshness.stale_gate_disposition",
      "work_mode.hybrid_without_office_days_allowed",
      "work_mode.remote_without_territory_allowed",
      "work_mode.unknown_work_authorization_needs_verification",
    ]);
    // An unstated office day then needs verification (it never rejects); the contradicting value is not copied.
    expect((document.work_mode as any).office_days.without_stated_days).toBe("NEEDS_VERIFICATION");
    expect(JSON.stringify(document)).not.toContain("HARD_REJECT");
    expect(report.check.ok).toBe(true);
  });

  it("reports nothing when no legacy value contradicts a rule", () => {
    expect(convert().report.contradictions).toEqual([]);
  });
});

describe("work_mode folds", () => {
  const withWork = (change: (work: Record<string, any>) => void) => {
    const work = legacyWork();
    change(work);
    return convert({ workPreferences: work });
  };

  it("turns a maximum into the set 0..max and a 1 to 3 day tolerance into added or removed days", () => {
    expect((withWork((w) => { w.work_mode.max_office_days_per_week = 2; delete w.mobility.hybrid_sg_1_3_days; }).document.work_mode as any).office_days.accepted).toEqual([0, 1, 2]);
    expect((withWork((w) => { delete w.work_mode.max_office_days_per_week; w.mobility.hybrid_sg_1_3_days = "ACCEPTABLE_LOW_PREFERENCE"; }).document.work_mode as any).office_days.accepted).toEqual([1, 2, 3]);
    expect((withWork((w) => { w.work_mode.max_office_days_per_week = 3; w.mobility.hybrid_sg_1_3_days = "UNACCEPTABLE"; }).document.work_mode as any).office_days.accepted).toEqual([0]);
  });

  it("lets the maximum win over a tolerance that adds days above it, and says so", () => {
    const { document, report } = withWork((w) => { w.work_mode.max_office_days_per_week = 1; w.mobility.hybrid_sg_1_3_days = "ACCEPTABLE"; });
    expect((document.work_mode as any).office_days.accepted).toEqual([0, 1]);
    expect(report.notes.some((note) => note.path === "mobility.hybrid_sg_1_3_days")).toBe(true);
  });

  it("does not invent office days when neither source gives them", () => {
    const { document, report } = withWork((w) => { delete w.work_mode.max_office_days_per_week; delete w.mobility.hybrid_sg_1_3_days; });
    expect((document.work_mode as any).office_days.accepted).toBeUndefined();
    expect(report.unset.some((item) => item.path === "work_mode.office_days.accepted")).toBe(true);
    expect(report.check.ok).toBe(false);
  });

  it("maps REMOTE_FIRST and FULLY_REMOTE to REMOTE and leaves ANY out", () => {
    const first = withWork((w) => { delete w.work_mode.preferred; w.work_mode.acceptable = ["REMOTE_FIRST", "ONSITE"]; w.mobility.preferred_work_mode = "FULLY_REMOTE"; });
    expect((first.document.work_mode as any).accepted_modes).toEqual(["REMOTE", "ONSITE"]);
    expect((first.document.work_mode as any).preference_order).toEqual(["REMOTE", "ONSITE"]);
    const any = withWork((w) => { delete w.work_mode.preferred; w.work_mode.acceptable = ["ONSITE", "REMOTE"]; w.mobility.preferred_work_mode = "ANY"; });
    expect((any.document.work_mode as any).preference_order).toEqual(["ONSITE", "REMOTE"]);
    expect(any.report.notes.some((note) => note.path === "mobility.preferred_work_mode")).toBe(true);
  });

  it("counts places it cannot resolve and never prints them", () => {
    const { report } = convert();
    expect(report.unresolved).toEqual([{ path: "mobility.living_travel_excluded_regions", count: 1 }]);
    expect(formatReport(report).join("\n")).not.toContain(SENTINEL_PLACE);
  });

  it("leaves the home base unset when its name is not in the catalogue", () => {
    const { document, report } = withWork((w) => { w.mobility.employment_home_base = SENTINEL_PLACE; });
    expect((document.work_mode as any).home_base).toBeUndefined();
    expect(report.unset.some((item) => item.path === "work_mode.home_base.country")).toBe(true);
    expect(report.check.ok).toBe(false);
    expect(formatReport(report).join("\n")).not.toContain(SENTINEL_PLACE);
  });

  it("derives the remote scope from the territory fields, first rule wins, and names no value", () => {
    const residency = withWork((w) => { w.mobility.requires_residency_in_home_base = true; });
    expect((residency.document.work_mode as any).remote_accepted_from).toEqual({ scope: "HOME_COUNTRY" });
    expect(residency.report.notes.some((note) => note.path === "mobility.accept_country_list_remote")).toBe(true);
    const anywhere = withWork((w) => { delete w.work_mode.authorized_regions; });
    expect((anywhere.document.work_mode as any).remote_accepted_from).toEqual({ scope: "WORLDWIDE" });
    const none = withWork((w) => { delete w.work_mode.authorized_regions; delete w.mobility.accept_country_list_remote; });
    expect((none.document.work_mode as any).remote_accepted_from).toBeUndefined();
    expect(none.report.unset.some((item) => item.path === "work_mode.remote_accepted_from")).toBe(true);
  });

  it("builds travel only when a maximum is given, and reads a missing frequent-travel flag as false", () => {
    const missing = withWork((w) => { delete w.operations.frequent_travel_allowed; });
    expect((missing.document.work_mode as any).travel).toEqual({ max_percent: 20, frequent_travel: "REJECT" });
    const noMax = withWork((w) => { delete w.mobility.travel_max_pct; });
    expect((noMax.document.work_mode as any).travel).toBeUndefined();
    expect(noMax.report.unset.some((item) => item.path === "work_mode.travel")).toBe(true);
  });

  it("reads absent on-call and shift flags as false, as the legacy reader does, and says so", () => {
    const { document, report } = withWork((w) => { w.operations = { regular_on_call_allowed: true, frequent_travel_allowed: true }; });
    expect((document.work_rules as any).operations).toEqual({ regular_on_call_allowed: true, shift_work_allowed: false });
    expect(report.notes.filter((note) => note.path.startsWith("operations.")).length).toBe(1);
  });

  it("folds freshness_ranking_weight into the weights only when the weights exist", () => {
    const alone = withWork((w) => { delete w.application_priority_weights; });
    expect(getPath(alone.document, "stage3.application_priority_weights")).toBeUndefined();
    expect(alone.report.unset.some((item) => item.path === "stage3.application_priority_weights")).toBe(true);
    const differs = withWork((w) => { w.freshness.freshness_ranking_weight = 10; });
    expect(getPath(differs.document, "stage3.application_priority_weights.freshness_pct")).toBe(25);
    expect(differs.report.notes.some((note) => note.path === "freshness.freshness_ranking_weight")).toBe(true);
  });
});

describe("sources that cannot be read", () => {
  it("stops with a path and a fixed message, never a value", () => {
    const work = legacyWork();
    work.compensation.target_salary_basis = SENTINEL_EMPLOYER;
    const { report, sourcesOk } = convert({ workPreferences: work });
    expect(sourcesOk).toBe(false);
    const text = formatReport(report).join("\n");
    expect(text).toContain("compensation.target_salary_basis");
    expect(text).not.toContain(SENTINEL_EMPLOYER);
  });

  it("needs both the work preferences and the ranking design", () => {
    expect(convertLegacySources({ rankingDesign: legacyDesign() }, catalogues).sourcesOk).toBe(false);
    expect(convertLegacySources({ workPreferences: legacyWork() }, catalogues).sourcesOk).toBe(false);
  });

  it("does not echo a bad value in a design either", () => {
    const design = legacyDesign();
    design.unknown_role_status = SENTINEL_EMPLOYER;
    const { report, sourcesOk } = convert({ rankingDesign: design });
    expect(sourcesOk).toBe(false);
    expect(formatReport(report).join("\n")).not.toContain(SENTINEL_EMPLOYER);
  });
});

describe("the report never holds a value of a source", () => {
  it("prints paths, fixed texts and counts only", () => {
    const text = formatReport(convert().report).join("\n");
    for (const sentinel of [SENTINEL_EMPLOYER, SENTINEL_PLACE, "Portugal", "Autonomy", "example-seed", "Example Orchard"]) {
      expect(text, sentinel).not.toContain(sentinel);
    }
  });
});

describe("the command", () => {
  let dir: string;
  let privateDir: string;
  const files = () => ({
    work: path.join(dir, "work_preferences.json"),
    design: path.join(dir, "ranking_design.json"),
    out: path.join(privateDir, "user_config.yml"),
  });
  const run = (extra: string[] = [], overrides: Partial<ReturnType<typeof files>> = {}) => {
    const f = { ...files(), ...overrides };
    const out: string[] = [];
    const err: string[] = [];
    const code = runConvert(["--work-preferences", f.work, "--ranking-design", f.design, "--out", f.out, ...extra], { out: (l) => out.push(l), err: (l) => err.push(l) });
    return { code, out, err, text: [...out, ...err].join("\n") };
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "jde-convert-"));
    privateDir = path.join(dir, "private");
    fs.mkdirSync(privateDir);
    fs.writeFileSync(files().work, JSON.stringify(legacyWork()));
    fs.writeFileSync(files().design, JSON.stringify(legacyDesign()));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("writes one file inside a private folder, exits 0, and the file passes config:check", () => {
    const { code, text } = run();
    expect(code).toBe(0);
    expect(fs.existsSync(files().out)).toBe(true);
    const check = { out: [] as string[], err: [] as string[] };
    expect(runUserConfigCheck([files().out], { out: (l) => check.out.push(l), err: (l) => check.err.push(l) })).toBe(0);
    expect(check.err).toEqual([]);
    for (const sentinel of [SENTINEL_EMPLOYER, SENTINEL_PLACE]) expect(text).not.toContain(sentinel);
  });

  it("refuses to write anywhere outside a folder named private, and writes nothing", () => {
    const outside = path.join(dir, "elsewhere");
    fs.mkdirSync(outside);
    const target = path.join(outside, "user_config.yml");
    const { code, err } = run([], { out: target });
    expect(code).toBe(2);
    expect(err.join(" ")).toContain("private");
    expect(fs.existsSync(target)).toBe(false);
  });

  it("refuses a folder whose name only contains the word private", () => {
    const sneaky = path.join(dir, "not_private_at_all");
    fs.mkdirSync(sneaky);
    expect(checkOutputPath(path.join(sneaky, "c.yml"), [], false).ok).toBe(false);
    expect(checkOutputPath(path.join(privateDir, "c.yml"), [], false).ok).toBe(true);
  });

  it("accepts a folder nested inside private, and refuses one that is missing", () => {
    const nested = path.join(privateDir, "profile");
    fs.mkdirSync(nested);
    expect(checkOutputPath(path.join(nested, "c.yml"), [], false).ok).toBe(true);
    expect(checkOutputPath(path.join(privateDir, "missing", "c.yml"), [], false).ok).toBe(false);
  });

  it("resolves the real path, so a .. segment cannot lead out of private", () => {
    const sneaky = path.join(privateDir, "..", "elsewhere");
    fs.mkdirSync(path.join(dir, "elsewhere"));
    expect(checkOutputPath(path.join(sneaky, "c.yml"), [], false).ok).toBe(false);
  });

  it("refuses a link that leads out of private (when the system allows a link)", () => {
    const outside = path.join(dir, "outside");
    fs.mkdirSync(outside);
    const link = path.join(privateDir, "link");
    try {
      fs.symlinkSync(outside, link, "junction");
    } catch {
      return; // no permission to make a link here: the .. test above covers the path rule
    }
    expect(checkOutputPath(path.join(link, "c.yml"), [], false).ok).toBe(false);
  });

  it("refuses to replace a file unless --overwrite is given, and never replaces a source", () => {
    expect(run().code).toBe(0);
    const again = run();
    expect(again.code).toBe(2);
    expect(run(["--overwrite"]).code).toBe(0);
    expect(checkOutputPath(files().work, [files().work], true).ok).toBe(false);
    const insidePrivate = path.join(privateDir, "work.json");
    fs.writeFileSync(insidePrivate, JSON.stringify(legacyWork()));
    expect(run([], { work: insidePrivate, out: insidePrivate.replace(/\.json$/, ".yml") }).code).toBe(0);
    expect(checkOutputPath(insidePrivate, [insidePrivate], true).ok).toBe(false); // wrong extension anyway
  });

  it("needs a .yml or .yaml name", () => {
    expect(checkOutputPath(path.join(privateDir, "out.json"), [], false).ok).toBe(false);
  });

  it("writes the file with a problem list and exit 1 when the list age limit is missing", () => {
    fs.writeFileSync(files().design, JSON.stringify(legacyDesign(null)));
    const { code, text } = run();
    expect(code).toBe(1);
    expect(fs.existsSync(files().out)).toBe(true);
    expect(text).toContain("lists.list_age_limit_days");
    expect(text).not.toMatch(/list_age_limit_days: *\d/);
  });

  it("writes nothing and exits 2 when a source is invalid, naming only the path", () => {
    const bad = legacyWork();
    bad.compensation.target_salary_basis = SENTINEL_EMPLOYER;
    fs.writeFileSync(files().work, JSON.stringify(bad));
    const { code, text } = run();
    expect(code).toBe(2);
    expect(fs.existsSync(files().out)).toBe(false);
    expect(text).toContain("compensation.target_salary_basis");
    expect(text).not.toContain(SENTINEL_EMPLOYER);
  });

  it("does not echo a parser's message for a file that is not JSON", () => {
    fs.writeFileSync(files().work, `{ "profile_key": "${SENTINEL_EMPLOYER}", `);
    const { code, text } = run();
    expect(code).toBe(2);
    expect(text).not.toContain(SENTINEL_EMPLOYER);
    expect(fs.existsSync(files().out)).toBe(false);
  });

  it("refuses unknown arguments and a missing required one", () => {
    expect(typeof parseConvertArgs(["--nope"])).toBe("string");
    expect(typeof parseConvertArgs(["--out", "x.yml"])).toBe("string");
    expect(typeof parseConvertArgs(["--out", "a.yml", "--out", "b.yml", "--work-preferences", "w", "--ranking-design", "r"])).toBe("string");
    const parsed = parseConvertArgs(["--work-preferences", "w", "--ranking-design", "r", "--out", "x.yml", "--lane-preferences", "l", "--overwrite"]);
    expect(parsed).toMatchObject({ workPreferences: "w", rankingDesign: "r", out: "x.yml", lanePreferences: "l", overwrite: true });
  });

  it("opens no database connection: the command module imports no database code", () => {
    for (const file of ["convert.ts", "convertCommand.ts"]) {
      const text = fs.readFileSync(path.join(ROOT, "src/app/userConfig", file), "utf8");
      expect(text, file).not.toMatch(/from\s+["'][^"']*(\/db\/|pg|postgres|platform\/persistence)/);
    }
    const script = fs.readFileSync(path.join(ROOT, "scripts/convert_legacy_user_config.ts"), "utf8");
    expect(script).not.toMatch(/\bpg\b|dotenv|DATABASE_URL/);
  });
});

describe("the public example inputs", () => {
  const example = (name: string) => JSON.parse(fs.readFileSync(path.join(ROOT, "fixtures", name), "utf8"));

  it("convert; the only open item is the list age limit, which the example design does not state", () => {
    const { report, sourcesOk } = convertLegacySources({ workPreferences: example("work_preferences.example.json"), rankingDesign: example("ranking_design.example.json") }, catalogues);
    expect(sourcesOk).toBe(true);
    expect(report.unset.map((item) => item.path)).toEqual(["lists.list_age_limit_days"]);
    expect(report.check.errors.length).toBe(1);
    expect(report.check.errors[0]).toContain("lists.list_age_limit_days");
  });

  it("hold no real name: every employer and place in them is invented", () => {
    const text = fs.readFileSync(path.join(ROOT, "fixtures/work_preferences.example.json"), "utf8");
    expect(text).toContain("Example Zebra Works");
    expect(text).not.toMatch(/@|https?:\/\//);
  });
});
