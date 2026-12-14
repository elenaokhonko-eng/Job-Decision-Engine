import fs from "node:fs";
import path from "node:path";
import * as yaml from "js-yaml";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  checkUserConfigDocument,
  checkUserConfigText,
  findForbiddenKeyPaths,
  findStrippedKeys,
  buildUserConfigSchema,
  OPAQUE_SECTION_SCHEMAS,
  loadCatalogues,
  runUserConfigCheck,
  STAGE3_FIELD_EFFECT,
  STAGE3_LEAF_EFFECT,
  joinStage3,
  splitStage3,
  resolveLaneWeights,
  toStoredLaneWeights,
  type UserConfigCatalogues,
} from "../../app/userConfig/index.js";
import { ListsSchema, ROLE_KINDS } from "../../modules/decision/index.js";
import {
  TIMEZONE_REGIONS,
  TOLERANCE_OPTIONS,
  WORK_MODE_FIELD_EFFECT,
  WORK_MODE_RANK_NESTED_PATHS,
  buildLocationReference,
  joinWorkMode,
  splitWorkMode,
  buildTitleRulesSchema,
  isSingleWordPhrase,
  neverListRuleProblems,
  mainRoleOf,
  regexProblem,
  compilePattern,
  titleRuleRejects,
} from "../../modules/policy/index.js";
import {
  CompanyStagePreferencesSchema,
  CompensationPolicySchema,
  EmployerWatchlistPreferencesSchema,
  EmploymentStructurePreferencesSchema,
  MarketOpportunityPreferencesSchema,
  ResearchGeographyPreferencesSchema,
  Stage3ApplicationPriorityWeightsSchema,
  Stage3WorkPreferencesSchema,
  TimezoneRegionSchema, ToleranceOptionSchema } from "../../policy/stage3Contracts.js";
import { LaneIntentPreferencesSchema, TARGET_LANE_KEYS } from "../../policy/laneIntentContracts.js";

const ROOT = path.resolve(__dirname, "../../..");
const EXAMPLES = path.join(ROOT, "config/user_config/examples");
const SECRET = "SENTINEL_VALUE_9f3a";

const catalogues: UserConfigCatalogues = loadCatalogues();
const example = (name: string): Record<string, any> => yaml.load(fs.readFileSync(path.join(EXAMPLES, name), "utf8"), { schema: yaml.JSON_SCHEMA }) as Record<string, any>;
const minimal = () => structuredClone(example("minimal.yml"));
const locations = () => structuredClone(example("hybrid-locations-freshness.yml"));
const errorsOf = (document: unknown) => checkUserConfigDocument(document, catalogues).errors;
const mentions = (document: unknown, needle: string) => errorsOf(document).some((error) => error.includes(needle));
const matchesError = (document: unknown, pattern: RegExp) => errorsOf(document).some((error) => pattern.test(error));

describe("starter files", () => {
  const files = fs.readdirSync(EXAMPLES).filter((name) => name.endsWith(".yml"));
  it("has at least three starter files", () => expect(files.length).toBeGreaterThanOrEqual(3));
  it.each(files)("%s is valid", (name) => {
    const result = checkUserConfigText(fs.readFileSync(path.join(EXAMPLES, name), "utf8"), catalogues);
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
  });
});

describe("strictness", () => {
  it("refuses an unknown top-level key and an unknown nested key", () => {
    const a = minimal();
    a.extra = 1;
    expect(matchesError(a, /^\(file\): unknown key \(1\): <key #\d+>$/)).toBe(true);
    expect(errorsOf(a).join("\n")).not.toContain("extra");
    const b = minimal();
    b.work_mode.home_base.planet = "x";
    expect(matchesError(b, /^work_mode\.home_base: unknown key \(1\): <key #\d+>$/)).toBe(true);
  });
  it("refuses a missing required section", () => {
    for (const section of ["profile_ref", "work_mode", "lane_intent", "roles", "schema_version", "config_name"]) {
      const document = minimal();
      delete document[section];
      expect(mentions(document, `${section}:`), section).toBe(true);
    }
  });
  it("refuses a wrong schema version", () => {
    const document = minimal();
    document.schema_version = "user_config_v2";
    expect(mentions(document, "schema_version:")).toBe(true);
  });
  it("refuses a key stage3 does not know, which the stored schema would drop silently", () => {
    const document = locations();
    document.stage3.compensation = { commercial_min_annual_sgd: 1, bonus_hint: 2 };
    expect(matchesError(document, /^stage3\.compensation\.<key #\d+>: Unknown key/)).toBe(true);
    expect(errorsOf(document).join("\n")).not.toContain("bonus_hint");
  });
  it("lists the stripped keys of a nested structure", () => {
    expect(findStrippedKeys({ a: { b: 1, c: [{ d: 1, e: 2 }] } }, { a: { b: 1, c: [{ d: 1 }] } })).toEqual([["a", "c", 0, "e"]]);
  });
});

describe("work_mode", () => {
  it("accepts office days as a set, not contiguous, 0 to 5", () => {
    const document = locations();
    document.work_mode.office_days.accepted = [0, 2, 5];
    expect(errorsOf(document)).toEqual([]);
  });
  it("refuses an office day outside 0-5, a duplicate and an empty set", () => {
    for (const accepted of [[6], [-1], [1, 1], [], [1.5]]) {
      const document = locations();
      document.work_mode.office_days.accepted = accepted;
      expect(mentions(document, "work_mode.office_days.accepted"), JSON.stringify(accepted)).toBe(true);
    }
  });
  it("requires preference_order to be a permutation of accepted_modes", () => {
    const document = locations();
    document.work_mode.preference_order = ["REMOTE"];
    expect(mentions(document, "work_mode.preference_order")).toBe(true);
    document.work_mode.preference_order = ["REMOTE", "ONSITE"];
    expect(mentions(document, "work_mode.preference_order")).toBe(true);
  });
  it("refuses an unknown mode and a mode listed twice", () => {
    const document = locations();
    document.work_mode.accepted_modes = ["REMOTE", "REMOTE"];
    expect(mentions(document, "work_mode.accepted_modes")).toBe(true);
    document.work_mode.accepted_modes = ["REMOTE", "NOWHERE"];
    expect(mentions(document, "work_mode.accepted_modes.1")).toBe(true);
  });
  it("accepts only ISO 3166-1 alpha-2 codes for places", () => {
    for (const [field, value] of [["home_base.country", "XX"], ["home_base.country", "Germany"], ["home_base.country", "de"], ["home_base.country", "DEU"]] as const) {
      const document = locations();
      document.work_mode.home_base.country = value;
      expect(mentions(document, `work_mode.${field}`), `${field}=${value}`).toBe(true);
    }
    const document = locations();
    document.work_mode.preferred_locations = ["PT", "ZZ"];
    expect(mentions(document, "work_mode.preferred_locations.1")).toBe(true);
    document.work_mode.preferred_locations = ["PT", "PT"];
    expect(mentions(document, "work_mode.preferred_locations")).toBe(true);
    const authorisation = locations();
    authorisation.work_mode.work_authorization = { ZZ: "PERMIT" };
    expect(mentions(authorisation, "work_mode.work_authorization")).toBe(true);
    const value = locations();
    value.work_mode.work_authorization = { PT: "MAYBE" };
    expect(mentions(value, "work_mode.work_authorization.PT")).toBe(true);
  });
  it("needs no authorisation entry for the home country and allows none at all", () => {
    const document = locations();
    delete document.work_mode.work_authorization;
    expect(errorsOf(document)).toEqual([]);
  });
  it("requires a REGION scope to name a region that contains the home country", () => {
    const document = locations();
    document.work_mode.remote_accepted_from = { scope: "REGION" };
    expect(mentions(document, "work_mode.remote_accepted_from.region")).toBe(true);
    document.work_mode.remote_accepted_from = { scope: "REGION", region: "142" };
    expect(mentions(document, "must contain the home base country")).toBe(true);
    document.work_mode.remote_accepted_from = { scope: "REGION", region: "999" };
    expect(mentions(document, "work_mode.remote_accepted_from.region")).toBe(true);
    document.work_mode.remote_accepted_from = { scope: "HOME_COUNTRY", region: "150" };
    expect(mentions(document, "allowed only with the REGION scope")).toBe(true);
    document.work_mode.remote_accepted_from = { scope: "REGION", region: "001" };
    expect(errorsOf(document)).toEqual([]);
  });
  it("accepts a sub-region and an intermediate region that contain the home country", () => {
    const document = locations();
    document.work_mode.remote_accepted_from = { scope: "REGION", region: "155" };
    expect(errorsOf(document)).toEqual([]);
  });
  it("checks living-travel entries against both catalogues and refuses an overlap", () => {
    const document = locations();
    document.work_mode.living_travel.excluded = ["QQ"];
    expect(mentions(document, "work_mode.living_travel.excluded.0")).toBe(true);
    document.work_mode.living_travel.excluded = ["150"];
    expect(mentions(document, "both acceptable and excluded")).toBe(true);
  });
  it("warns, without failing, about office days that cannot apply", () => {
    const document = locations();
    document.work_mode.accepted_modes = ["REMOTE"];
    document.work_mode.preference_order = ["REMOTE"];
    const result = checkUserConfigDocument(document, catalogues);
    expect(result.ok).toBe(true);
    expect(result.warnings.join("\n")).toContain("HYBRID is not accepted");
  });
  it("has no field for the fixed engine rules", () => {
    for (const key of ["unknown_work_mode", "unknown_work_authorization_needs_verification", "remote_without_territory_allowed", "reject_explicit_foreign_territory"]) {
      const document = locations();
      document.work_mode[key] = true;
      expect(matchesError(document, /^work_mode: unknown key \(1\): <key #\d+>$/), key).toBe(true);
    }
  });
  it("keeps the tolerance and time-zone values equal to the stage3 schema", () => {
    expect([...TOLERANCE_OPTIONS]).toEqual(ToleranceOptionSchema.options);
    expect([...TIMEZONE_REGIONS]).toEqual(TimezoneRegionSchema.options);
  });
});

describe("list age limit and freshness", () => {
  it("has the limit in lists, set by the starter files", () => {
    expect(locations().lists.list_age_limit_days).toBe(30);
    expect(example("ai-data-engineer.yml").lists.list_age_limit_days).toBe(45);
    expect(errorsOf(locations())).toEqual([]);
  });
  it("has no default: a lists section without the limit is invalid, and no default is filled in", () => {
    const document = locations();
    delete document.lists.list_age_limit_days;
    expect(mentions(document, "lists.list_age_limit_days")).toBe(true);
    expect(ListsSchema.safeParse(document.lists).success).toBe(false);
    expect(ListsSchema.safeParse({ ...locations().lists }).success).toBe(true);
  });
  it("warns, without failing, when there is no lists section at all", () => {
    const result = checkUserConfigDocument(minimal(), catalogues);
    expect(result.errors).toEqual([]);
    expect(result.warnings.some((warning) => warning.includes("lists.list_age_limit_days"))).toBe(true);
    expect(checkUserConfigDocument(locations(), catalogues).warnings.some((warning) => warning.includes("list_age_limit_days"))).toBe(false);
  });
  it("refuses a limit that is not a positive whole number", () => {
    for (const value of [0, -3, 2.5, "30", null]) {
      const document = locations();
      document.lists.list_age_limit_days = value;
      expect(mentions(document, "lists.list_age_limit_days"), String(value)).toBe(true);
    }
  });
  it("refuses every freshness field under stage3: the limit moved, the information-only number is dropped, two are retired", () => {
    const wanted: Record<string, string> = {
      list_age_limit_days: "Moved",
      max_posting_age_days: "Dropped",
      stale_gate_disposition: "Retired",
      freshness_ranking_weight: "Retired",
    };
    for (const [key, word] of Object.entries(wanted)) {
      const document = locations();
      document.stage3.freshness = { [key]: key === "stale_gate_disposition" ? "HARD_REJECT" : 10 };
      expect(mentions(document, `stage3.freshness.${key}: ${word}`), key).toBe(true);
    }
  });
  it("keeps the stored stage3 schema unchanged, so a stored revision with max_posting_age_days still parses", () => {
    const stored = Stage3WorkPreferencesSchema.safeParse({ freshness: { max_posting_age_days: 45, stale_gate_disposition: "WARN", freshness_ranking_weight: 10 } });
    expect(stored.success).toBe(true);
  });
  it("refuses stage3.mobility, which moved to work_mode", () => {
    const document = locations();
    document.stage3.mobility = { travel_max_pct: 10 };
    expect(mentions(document, "stage3.mobility: Moved")).toBe(true);
  });
  it("keeps the priority weights rule of the stage3 schema", () => {
    const document = locations();
    document.stage3.application_priority_weights.freshness_pct = 10;
    expect(mentions(document, "stage3.application_priority_weights")).toBe(true);
  });
});

describe("catalogue references", () => {
  it("refuses a role kind that is not in the role-kind catalogue", () => {
    const document = minimal();
    document.roles.role_types[0].kinds.push("MADE_UP_KIND");
    expect(mentions(document, "roles.role_types.0.kinds.10")).toBe(true);
  });
  it("requires every role kind to belong to exactly one role type", () => {
    const missing = minimal();
    missing.roles.role_types[0].kinds.pop();
    expect(mentions(missing, "must belong to exactly one role type (found 0)")).toBe(true);
    const twice = locations();
    twice.roles.role_types[1].kinds.push("SOFTWARE");
    expect(mentions(twice, "(found 2)")).toBe(true);
  });
  it("refuses duplicate role keys and priorities", () => {
    const document = locations();
    document.roles.role_types[1].key = document.roles.role_types[0].key;
    document.roles.role_types[1].priority = document.roles.role_types[0].priority;
    expect(mentions(document, "key values must be unique")).toBe(true);
    expect(mentions(document, "priority values must be unique")).toBe(true);
  });
  it("refuses an unknown reason code, an unknown template and an unknown source plugin", () => {
    const document = example("ai-data-engineer.yml");
    document.title_rules[0].reason_code = "MADE_UP";
    document.title_rules[0].template = "made_up";
    expect(mentions(document, "title_rules.0.reason_code")).toBe(true);
    expect(mentions(document, "title_rules.0.template")).toBe(true);
    const sources = locations();
    sources.sources.plugins[0].id = "made_up_plugin";
    expect(mentions(sources, "sources.plugins.0.id")).toBe(true);
  });
  it("keeps the role-kind catalogue equal to the engine's role kinds", () => {
    expect(catalogues.roleKinds.role_kinds.map((kind) => kind.id)).toEqual([...ROLE_KINDS]);
  });
  it("only offers reason codes the gate emits", () => {
    const gate = fs.readFileSync(path.join(ROOT, "src/pipeline/hardGate.ts"), "utf8") + fs.readFileSync(path.join(ROOT, "src/pipeline/gateReasonCodes.ts"), "utf8");
    for (const reason of catalogues.rejectRules.reason_codes) expect(gate).toContain(reason.code);
  });
});

describe("ISO and M49 catalogues", () => {
  const places = buildLocationReference(catalogues.iso, catalogues.m49);
  it("holds the 249 assigned ISO 3166-1 codes with names", () => {
    expect(catalogues.iso.countries).toHaveLength(249);
    for (const code of ["SG", "DE", "US", "GB", "CI", "NA", "TW"]) expect(places.isCountry(code), code).toBe(true);
    for (const code of ["XX", "UK", "EU", "AC", "ZZ", "sg"]) expect(places.isCountry(code), code).toBe(false);
    expect(places.countryName("SG")).toBe("Singapore");
  });
  it("places a country in its regions", () => {
    expect([...places.regionsContaining("DE")].sort()).toEqual(["001", "150", "155"]);
    expect(places.regionsContaining("ZZ").size).toBe(0);
    expect([...places.regionsContaining("AQ")]).toEqual(["001"]);
  });
  it("names provenance and licence in each catalogue file", () => {
    for (const meta of [catalogues.iso._meta, catalogues.m49._meta]) {
      expect(meta.sources.every((source) => source.licence.length > 0 && source.url.startsWith("https://"))).toBe(true);
    }
    expect(fs.existsSync(path.join(ROOT, "config/reference/NOTICE-unicode-cldr.txt"))).toBe(true);
  });
});

describe("title rules", () => {
  const schema = buildTitleRulesSchema(catalogues.rejectRules);
  const rule = (overrides: Record<string, unknown> = {}) => ({
    id: "infra",
    effect: "HARD_REJECT",
    reason_code: "NON_TARGET_ROLE_FAMILY",
    scope: "TITLE_MAIN_ROLE",
    match: { kind: "PHRASES", any: ["infrastructure architect"] },
    examples: { reject: ["Senior Infrastructure Architect"], keep: ["Cloud Architect"] },
    ...overrides,
  });
  const problems = (rules: unknown[]) => {
    const result = schema.safeParse(rules);
    return result.success ? [] : result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  };

  it("every catalogue template passes the same validator as a user rule", () => {
    for (const template of catalogues.rejectRules.templates) {
      if (template.match.kind === "NEVER_LIST") continue; // judged against its example_phrases in the never-list tests
      expect(problems([{ ...template, id: template.id, effect: "HARD_REJECT", template: template.id, label: undefined, description: undefined }].map(({ label, description, ...rest }) => rest)), template.id).toEqual([]);
    }
  });
  it("runs the examples: a reject example that is kept and a keep example that is rejected both fail", () => {
    expect(problems([rule()])).toEqual([]);
    expect(problems([rule({ examples: { reject: ["Cloud Architect"], keep: ["Cloud Architect"] } })]).join("\n")).toContain("examples.reject.0");
    expect(problems([rule({ examples: { reject: ["Senior Infrastructure Architect"], keep: ["Infrastructure Architect"] } })]).join("\n")).toContain("examples.keep.0");
  });
  it("applies the exception and the scope", () => {
    const withUnless = { scope: "TITLE_MAIN_ROLE" as const, match: { kind: "PHRASES" as const, any: ["devops"] }, unless: { kind: "PHRASES" as const, any: ["governance"] } };
    expect(titleRuleRejects(withUnless, "DevOps Engineer")).toBe(true);
    expect(titleRuleRejects(withUnless, "DevOps Governance Lead")).toBe(false);
    expect(titleRuleRejects(withUnless, "Program Lead, DevOps")).toBe(false);
    expect(titleRuleRejects({ ...withUnless, scope: "TITLE" as const }, "Program Lead, DevOps")).toBe(true);
    expect(mainRoleOf("Lead Engineer, Platform - Berlin")).toBe("Lead Engineer");
  });
  it("matches phrases as whole words", () => {
    const phrases = { scope: "TITLE" as const, match: { kind: "PHRASES" as const, any: ["it support"] } };
    expect(titleRuleRejects(phrases, "IT Support Analyst")).toBe(true);
    expect(titleRuleRejects(phrases, "Digital Support")).toBe(false);
  });
  it("refuses a bad pattern, a long pattern, a repeated group and a back-reference", () => {
    // The validator judges the pattern as text. These strings are never compiled by the code under test.
    const refused = [
      "(", ")", "[ab", "a)", "*a", "a**", "a+?", "(?=a)", "(?<n>a)", "\\k", "\\u0041", "(a)\\1", "a".repeat(201),
      "(a+)+", "(a|aa)+", "^(a|aa)+$", "(a|a)*", "(.*)*x", "(a*)*", "(a|b){1,50}", "(a+){2,}", "((a|b)c)+", "(a+)*",
      "a*a*a*", "(a|b)+?", "(a|b)?", "(a|b){1,3}", "(ab)+", "(?:ab)+", "a{1,11}", "a{2,}", "((a))", "(a(b))",
      "(a|b|c|d|e|f|g)",
      "(a)(b)(c)",
    ];
    for (const pattern of refused) expect(regexProblem(pattern), pattern).not.toBeNull();
    const accepted = [
      "\\b(hardware|firmware)\\s+(engineer|technician)\\b", "^devops\\b", "[a-z]+ engineer", "x{2}", "\\bsite reliab\\w+", "a{",
      "(a|b|c|d|e|f)", "a{1,10}", "(?:ab|cd)x+", "^a*b+$",
    ];
    for (const pattern of accepted) expect(regexProblem(pattern), pattern).toBeNull();
  });
  it("refuses every pattern that hung an earlier grammar, at once and without compiling it", { timeout: 5000 }, () => {
    const hanging = [
      "^(a+){10}b", "^(a{1,10}){1,10}b", "^(a|aa){10}(a|aa){10}(a|aa){10}b", "^(.{0,10}){10}b", "^(a+)+b", "^(a*)*b",
      "^(a?){10}a{10}", "^(a|aa)+$", "^((a))+b",
      // exponential: an optional atom repeated n times, then the atom n times
      "a?".repeat(25) + "a".repeat(25),
      // slow: a bounded repeat six times then a letter that never matches
      "a{0,10}".repeat(6) + "b",
    ];
    const started = Date.now();
    for (const pattern of hanging) expect(regexProblem(pattern), pattern.slice(0, 30)).not.toBeNull();
    expect(Date.now() - started).toBeLessThan(500);
  });
  it("runs the most expensive accepted patterns on hostile input in bounded time", { timeout: 10000 }, () => {
    const worst = ["a*a*b", "a{0,10}a{0,10}b", "(a|aa|aaa|aaaa|aaaaa|aaaaaa)(a|aa|aaa|aaaa|aaaaa|aaaaaa)a*a*b", "(a|a|a|a|a|a)(a|a|a|a|a|a)a*a*b"];
    const title = "a".repeat(400);
    for (const pattern of worst) {
      expect(regexProblem(pattern), pattern).toBeNull();
      const started = Date.now();
      expect(titleRuleRejects({ scope: "TITLE", match: { kind: "REGEX", pattern } }, title)).toBe(false);
      expect(Date.now() - started, pattern).toBeLessThan(3000);
    }
  });
  it("refuses a reversed repeat range and a reversed character range, and accepts ordered ones", () => {
    for (const pattern of ["a{3,2}b", "[z-a]b", "[a-c9-0]", "x{10,1}", "[^z-a]"]) expect(regexProblem(pattern), pattern).not.toBeNull();
    for (const pattern of ["a{2,3}b", "[a-z]b", "[a-]", "[-a]", "[\\d-z]", "[a-a]", "x{2,2}"]) expect(regexProblem(pattern), pattern).toBeNull();
  });
  it("never throws when the engine refuses a pattern: compilePattern and the matcher fail closed", () => {
    expect(compilePattern("(")).toBeNull();
    expect(compilePattern("a{3,2}")).toBeNull();
    expect(compilePattern("[z-a]")).toBeNull();
    expect(compilePattern("devops")).toBeInstanceOf(RegExp);
    expect(titleRuleRejects({ scope: "TITLE", match: { kind: "REGEX", pattern: "[z-a]" } }, "anything")).toBe(false);
  });
  it("reports a rule the scanner or the engine refuses by path only, with no pattern text", () => {
    for (const pattern of ["a{3,2}b", "[z-a]b"]) {
      const text = problems([rule({ match: { kind: "REGEX", pattern } })]).join("\n");
      expect(text).toContain("match.pattern");
      expect(text).not.toContain(pattern);
    }
  });
  it("judges a dangerous pattern at once, whatever the example", { timeout: 5000 }, () => {
    const started = Date.now();
    const result = problems([rule({ match: { kind: "REGEX", pattern: "^(a|aa)+$" }, examples: { reject: ["a".repeat(60) + "!"], keep: ["b"] } })]);
    expect(result.join("\n")).toContain("match.pattern");
    expect(Date.now() - started).toBeLessThan(500);
  });
  it("refuses an effect other than HARD_REJECT, a duplicate id, an empty phrase and a bad id", () => {
    expect(problems([rule({ effect: "DEFER" })]).length).toBeGreaterThan(0);
    expect(problems([rule(), rule()]).join("\n")).toContain("A rule id is used twice");
    expect(problems([rule({ match: { kind: "PHRASES", any: ["!!!"] } })]).join("\n")).toContain("match.any.0");
    expect(problems([rule({ id: "Bad Id" })]).length).toBeGreaterThan(0);
  });
  it("never repeats a phrase, a pattern or an example in an error", () => {
    const text = JSON.stringify(problems([rule({ match: { kind: "REGEX", pattern: `(${SECRET}+)+` }, examples: { reject: [SECRET], keep: ["x"] } })]));
    expect(text).not.toContain(SECRET);
  });
});

describe("other sections", () => {
  it("checks the AI budget caps", () => {
    const document = example("ai-data-engineer.yml");
    document.ai_budget.requirements.per_pass_cap = 500;
    expect(mentions(document, "ai_budget.requirements.per_pass_cap")).toBe(true);
    const evaluation = example("ai-data-engineer.yml");
    for (const value of [-1, 0, 1.5, "40"]) {
      evaluation.ai_budget.evaluation = { daily_cap: value };
      expect(mentions(evaluation, "ai_budget.evaluation.daily_cap"), String(value)).toBe(true);
    }
    evaluation.ai_budget.evaluation = { daily_cap: 25 };
    expect(errorsOf(evaluation)).toEqual([]);
  });
  it("leaves daily_cap out of the starter files: the owner sets it, and it has no default", () => {
    const document = example("ai-data-engineer.yml");
    expect(document.ai_budget.evaluation).toBeUndefined();
    expect(errorsOf(document)).toEqual([]);
    document.ai_budget.evaluation = {};
    expect(mentions(document, "ai_budget.evaluation.daily_cap")).toBe(true);
  });
  it("has no field for the AI switch", () => {
    const document = example("ai-data-engineer.yml");
    document.ai_budget.enabled = true;
    expect(matchesError(document, /^ai_budget: unknown key \(1\): <key #\d+>$/)).toBe(true);
  });
  it("checks model routes and providers", () => {
    const document = minimal();
    document.ai_models = { evaluation_default: { primary_provider: "gemini", primary_model: "m1", fallback_provider: "openai", fallback_model: "m2" } };
    expect(errorsOf(document)).toEqual([]);
    document.ai_models.evaluation_default.primary_provider = "other";
    expect(mentions(document, "ai_models.evaluation_default.primary_provider")).toBe(true);
    document.ai_models = { made_up_route: {} };
    expect(errorsOf(document).length).toBeGreaterThan(0);
  });
  it("checks the schedule", () => {
    const document = locations();
    document.schedule.nightly_pipeline.active_hours_utc = { start: 3, end: 3 };
    expect(mentions(document, "schedule.<key #1>.active_hours_utc")).toBe(true);
    document.schedule.nightly_pipeline.min_interval_minutes = 0;
    expect(mentions(document, "schedule.<key #1>.min_interval_minutes")).toBe(true);
  });
  it("keeps the lane weights rule and the lane keys of lane_intent", () => {
    const document = locations();
    document.lane_intent.lane_weights.CORE_AI_DATA = 50;
    expect(mentions(document, "lane_intent.lane_weights")).toBe(true);
    const unknown = locations();
    unknown.lane_intent.lane_weights.MADE_UP_LANE = 0;
    expect(mentions(unknown, "lane_intent.lane_weights")).toBe(true);
  });
  it("keeps the sector rules of the ranking design", () => {
    const document = example("ai-data-engineer.yml");
    document.sectors.employers[0].industry = "Undeclared";
    expect(mentions(document, "used but not declared")).toBe(true);
  });
  it("keeps the list rules of the ranking design", () => {
    const document = example("ai-data-engineer.yml");
    document.lists.comparison_band = [0.8, 0.2];
    expect(mentions(document, "comparison_band must be increasing")).toBe(true);
  });
  it("refuses a link or markup in a name", () => {
    const document = locations();
    document.work_mode.home_base.city = "https://example.invalid";
    expect(mentions(document, "work_mode.home_base.city")).toBe(true);
    document.work_mode.home_base.city = "Berlin";
    document.work_mode.exceptions.employer_exceptions = ["<b>x</b>"];
    expect(mentions(document, "work_mode.exceptions.employer_exceptions.0")).toBe(true);
  });
});

describe("keys named like a secret", () => {
  const printed = (document: unknown, path: (string | number)[]) => errorsOf(document).filter((error) => error.endsWith("a key named like a secret or an address is not allowed in this file"));
  it("finds them anywhere and allows only profile_key and role type keys", () => {
    const paths = findForbiddenKeyPaths({ a: { api_key: 1, b: [{ token: 2 }] }, connection_string: 3, db_url: 4, client_secret: 5, password: 6 });
    expect(paths).toEqual([["a", "api_key"], ["a", "b", 0, "token"], ["connection_string"], ["db_url"], ["client_secret"], ["password"]]);
    expect(findForbiddenKeyPaths(minimal())).toEqual([]);
    expect(findForbiddenKeyPaths({ key: 1 })).toEqual([["key"]]);
  });
  it("is an error in a config, whatever the section, and the key name is not echoed", () => {
    const document = minimal();
    document.work_mode.api_key = SECRET;
    document.sources = { gmail: { enabled: true, password: SECRET } };
    const errors = errorsOf(document);
    expect(errors.some((error) => /^work_mode\.<key #\d+>: a key named like a secret or an address is not allowed in this file$/.test(error))).toBe(true);
    expect(errors).toContain("sources.gmail.<key #2>: a key named like a secret or an address is not allowed in this file");
    expect(errors.join("\n")).not.toMatch(/api_key|password/);
    expect(printed(document, []).length).toBe(2);
  });
  it("accepts null for the optional city and region, as absent", () => {
    const document = locations();
    document.work_mode.home_base.city = null;
    document.work_mode.remote_accepted_from = { scope: "HOME_COUNTRY", region: null };
    expect(errorsOf(document)).toEqual([]);
    document.work_mode.remote_accepted_from = { scope: "REGION", region: null };
    expect(mentions(document, "work_mode.remote_accepted_from.region")).toBe(true);
  });
});

describe("key names in output", () => {
  const AWS_STYLE = "AKIAIOSFODNN7EXAMPLE";
  const HEX_32 = "9f86d081884c7d659a2feaa0c55ad015";
  const BASE32_SEED = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
  const looksLikeSecrets = [AWS_STYLE, HEX_32, BASE32_SEED, "ghp_abcdefghijklmnopqrstuvwxyz0123456789", "sk-live-abc123"];

  it("masks an unknown key whatever it looks like: an AWS-style id, a 32-hex string, a base32 seed", () => {
    const document = minimal();
    for (const key of looksLikeSecrets) document.work_mode[key] = 1;
    const text = errorsOf(document).join("\n");
    for (const key of looksLikeSecrets) expect(text).not.toContain(key);
    expect(text).toMatch(/work_mode: unknown keys \(5\): <key #\d+>, <key #\d+>, <key #\d+>, <key #\d+>, <key #\d+>/);
  });
  it("masks an unknown key of any shape, including a plain lowercase one, a long one and one with spaces", () => {
    const document = minimal();
    document.work_mode.some_unknown = 1;
    document.work_mode["Mixed Case"] = 1;
    document.work_mode["k".repeat(3000)] = 1;
    const text = errorsOf(document).join("\n");
    expect(text).not.toMatch(/some_unknown|Mixed Case|kkkk/);
    expect(text.length).toBeLessThan(2000);
  });
  it("masks an unknown key in the middle of a path", () => {
    const document = minimal();
    document.work_mode[HEX_32] = { deeper: { x: 1 } };
    document.roles.role_types[0][AWS_STYLE] = { y: 1 };
    const text = errorsOf(document).join("\n");
    expect(text).not.toMatch(/9f86d081|AKIA|deeper/);
  });
  it("shows a key the schema knows, a catalogue code and a known section key", () => {
    const document = locations();
    document.work_mode.office_days.accepted = [9];
    document.work_mode.work_authorization = { PT: "MAYBE", NL: "PERMIT" };
    document.work_mode.timezone_preference = { EUROPE: 500 };
    document.lane_intent.lane_weights.CORE_AI_DATA = 99;
    document.stage3.freshness = { list_age_limit_days: 0 };
    const errors = errorsOf(document);
    expect(errors.some((error) => error.startsWith("work_mode.office_days.accepted.0:"))).toBe(true);
    expect(errors.some((error) => error.startsWith("work_mode.work_authorization.PT:"))).toBe(true);
    expect(errors.some((error) => error.startsWith("work_mode.timezone_preference.EUROPE:"))).toBe(true);
    expect(errors.some((error) => error.startsWith("stage3.freshness.list_age_limit_days:"))).toBe(true);
    expect(errors.join("\n")).not.toContain("<key");
  });
  it("masks a secret-shaped or unknown record key in a path, with its position, and shows the ISO code beside it", () => {
    const document = locations();
    document.work_mode.work_authorization = { PT: "PERMIT", "api-key-9f3a": "PERMIT", [AWS_STYLE]: "PERMIT", NL: "MAYBE" };
    const text = errorsOf(document).join("\n");
    expect(text).toContain("work_mode.work_authorization.<key #2>:");
    expect(text).toContain("work_mode.work_authorization.<key #3>:");
    expect(text).toContain("work_mode.work_authorization.NL:");
    expect(text).not.toMatch(/api-key|9f3a|AKIA/);
  });
  it("masks a hyphenated secret-shaped top-level key everywhere it could be printed", () => {
    const document = minimal();
    document["client-secret-9f3a"] = { nested: 1 };
    const text = errorsOf(document).join("\n");
    expect(text).toContain("unknown key (1): <key #");
    expect(text).not.toMatch(/client-secret|9f3a|nested/);
  });
  it("masks a free-text record key such as a company tag", () => {
    const document = example("ai-data-engineer.yml");
    document.sectors.company_tag_industries = { [HEX_32]: "Undeclared" };
    const text = errorsOf(document).join("\n");
    expect(text).not.toContain(HEX_32);
  });
});

describe("the checker command", () => {
  const run = (args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = runUserConfigCheck(args, { out: (line) => out.push(line), err: (line) => err.push(line) });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  const tmp = (name: string, text: string) => {
    const dir = fs.mkdtempSync(path.join(ROOT, "node_modules", ".uc-test-"));
    const file = path.join(dir, name);
    fs.writeFileSync(file, text);
    return { file, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
  };

  it("exits 0 for each starter file", () => {
    for (const name of fs.readdirSync(EXAMPLES)) {
      const result = run([path.join(EXAMPLES, name)]);
      expect(result.code, name).toBe(0);
      expect(result.out).toContain("valid");
    }
  });
  it("exits 1 with paths for an invalid file", () => {
    const document = minimal();
    document.work_mode.home_base.country = "XX";
    const { file, cleanup } = tmp("bad.yml", yaml.dump(document));
    try {
      const result = run([file]);
      expect(result.code).toBe(1);
      expect(result.err).toContain("error: work_mode.home_base.country:");
    } finally {
      cleanup();
    }
  });
  it("exits 2 for usage errors, a missing file, a directory and an oversized file", () => {
    expect(run([]).code).toBe(2);
    expect(run(["a", "b"]).code).toBe(2);
    expect(run(["--fix", path.join(EXAMPLES, "minimal.yml")]).code).toBe(2);
    expect(run([path.join(ROOT, "no-such-file.yml")]).code).toBe(2);
    expect(run([EXAMPLES]).code).toBe(2);
    const { file, cleanup } = tmp("big.yml", "a: " + "x".repeat(1_000_100));
    try {
      expect(run([file]).code).toBe(2);
    } finally {
      cleanup();
    }
  });
  it("reports a YAML syntax error by position and prints no line of the file", () => {
    const { file, cleanup } = tmp("broken.yml", `config_name: ${SECRET}\nwork_mode: [unclosed ${SECRET}\n  x: y\n`);
    try {
      const result = run([file]);
      expect(result.code).toBe(1);
      expect(result.err).toContain("not valid YAML");
      expect(result.err + result.out).not.toContain(SECRET);
    } finally {
      cleanup();
    }
  });
  it("never prints the value of any field, whatever the error", () => {
    const document = minimal();
    document.api_key = SECRET;
    document.profile_ref.profile_key = SECRET;
    document.config_name = `${SECRET} https://${SECRET}.invalid`;
    document.work_mode.accepted_modes = [SECRET];
    document.work_mode.home_base.country = SECRET;
    document.work_mode.remote_accepted_from = { scope: SECRET };
    document.lane_intent.lane_weights = { CORE_AI_DATA: SECRET };
    document.roles.role_types[0].kinds = [SECRET];
    document.roles.role_types[0].status = SECRET;
    document.sectors = { industries: SECRET };
    document.stage3 = { compensation: { target_salary_basis: SECRET }, leaked: SECRET };
    document.title_rules = [{ id: SECRET, effect: SECRET, reason_code: SECRET, match: { kind: SECRET }, examples: SECRET }];
    document.sources = { gmail: { enabled: SECRET, token: SECRET } };
    document.ai_models = { evaluation_default: { primary_provider: SECRET } };
    document.ai_budget = { password: SECRET };
    const { file, cleanup } = tmp("secrets.yml", yaml.dump(document));
    try {
      const result = run([file]);
      expect(result.code).toBe(1);
      expect(result.err.length).toBeGreaterThan(200);
      expect(result.err + result.out).not.toContain("9f3a");
    } finally {
      cleanup();
    }
  });
  it("reports a pattern the engine would refuse as exit 1 with the rule path, no pattern text and no stack trace", () => {
    for (const pattern of ["a{3,2}b", "[z-a]b"]) {
      const document = example("ai-data-engineer.yml");
      document.title_rules[0].match = { kind: "REGEX", pattern };
      delete document.title_rules[0].unless;
      const { file, cleanup } = tmp("pattern.yml", yaml.dump(document));
      try {
        const result = run([file]);
        expect(result.code).toBe(1);
        expect(result.err).toContain("title_rules.0.match.pattern");
        const all = result.err + result.out;
        expect(all).not.toContain(pattern);
        expect(all).not.toMatch(/SyntaxError|Invalid regular expression|\n\s+at /);
      } finally {
        cleanup();
      }
    }
  });
  it("turns an unexpected failure into exit 2 with a fixed message and nothing from the file", () => {
    const err: string[] = [];
    const code = runUserConfigCheck([path.join(EXAMPLES, "minimal.yml")], {
      out: () => {
        throw new Error(`boom ${SECRET}`);
      },
      err: (line) => err.push(line),
    });
    expect(code).toBe(2);
    expect(err.join("\n")).toBe("The check stopped unexpectedly. Nothing from the file is shown.");
  });
  it("refuses a cyclic alias with exit 1 and a fixed message", { timeout: 5000 }, () => {
    const { file, cleanup } = tmp("cycle.yml", "a: &x {b: *x}\n");
    try {
      const result = run([file]);
      expect(result.code).toBe(1);
      expect(result.err).toMatch(/^error: \(file\): YAML anchors and aliases are not allowed at line \d+, column \d+$/m);
      expect(result.err).not.toMatch(/RangeError|call stack|\n\s+at /);
    } finally {
      cleanup();
    }
  });
  it("refuses an alias bomb quickly with exit 1", { timeout: 5000 }, () => {
    let text = "l0: &a0 [x, x, x, x, x, x, x, x, x, x]\n";
    for (let level = 1; level <= 10; level += 1) {
      text += `l${level}: &a${level} [${Array.from({ length: 10 }, () => `*a${level - 1}`).join(", ")}]\n`;
    }
    const { file, cleanup } = tmp("bomb.yml", text);
    try {
      const started = Date.now();
      const result = run([file]);
      expect(Date.now() - started).toBeLessThan(2000);
      expect(result.code).toBe(1);
      expect(result.err).toContain("YAML anchors and aliases are not allowed at line");
    } finally {
      cleanup();
    }
  });
  it("still reads an anchor that nothing refers to", () => {
    const result = checkUserConfigText("a: &x 1\n", catalogues);
    expect(result.errors.join("\n")).not.toContain("aliases");
  });
  it("opens no database connection", () => {
    const sources = ["src/app/userConfig/check.ts", "src/app/userConfig/schema.ts", "scripts/check_user_config.ts"].map((file) => fs.readFileSync(path.join(ROOT, file), "utf8")).join("\n");
    expect(sources).not.toMatch(/from ["'](pg|dotenv)["']|persistence|db\/|process\.env|DATABASE_URL/);
  });
});

describe("record schemas whose keys are a closed set", () => {
  // The key echo prints a record key when the key schema accepts it (see src/app/userConfig/keys.ts). Every such record
  // is listed here so that a person reviews it: adding one means its keys become printable in the checker output.
  const REVIEWED = ["ai_models (enum)", "lane_intent.lane_preferences (enum)", "work_mode.timezone_preference (enum)", "work_mode.work_authorization (refined)"];
  function closedRecords(schema: z.ZodTypeAny, where: string, found: string[], seen: Set<z.ZodTypeAny>): void {
    if (seen.has(schema)) return;
    seen.add(schema);
    if (schema instanceof z.ZodEffects) return closedRecords(schema._def.schema, where, found, seen);
    if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable) return closedRecords(schema.unwrap(), where, found, seen);
    if (schema instanceof z.ZodDefault) return closedRecords(schema._def.innerType, where, found, seen);
    if (schema instanceof z.ZodPipeline) return closedRecords(schema._def.out, where, found, seen);
    if (schema instanceof z.ZodArray) return closedRecords(schema.element, where + "[]", found, seen);
    if (schema instanceof z.ZodUnion || schema instanceof z.ZodDiscriminatedUnion) {
      for (const option of schema.options as Iterable<z.ZodTypeAny>) closedRecords(option, where, found, seen);
      return;
    }
    if (schema instanceof z.ZodObject) {
      for (const [key, child] of Object.entries(schema.shape as Record<string, z.ZodTypeAny>)) closedRecords(child, where === "" ? key : where + "." + key, found, seen);
      return;
    }
    if (schema instanceof z.ZodRecord) {
      let keys: z.ZodTypeAny = schema.keySchema;
      const refined = keys instanceof z.ZodEffects;
      while (keys instanceof z.ZodOptional || keys instanceof z.ZodNullable || keys instanceof z.ZodDefault) keys = keys instanceof z.ZodDefault ? keys._def.innerType : keys.unwrap();
      if (refined || keys instanceof z.ZodEnum) found.push(where + " (" + (refined ? "refined" : "enum") + ")");
      closedRecords(schema.valueSchema, where + ".*", found, seen);
    }
  }
  it("lists exactly the reviewed records", () => {
    const found: string[] = [];
    const seen = new Set<z.ZodTypeAny>();
    closedRecords(buildUserConfigSchema(catalogues), "", found, seen);
    for (const [name, section] of Object.entries(OPAQUE_SECTION_SCHEMAS)) closedRecords(section, name, found, seen);
    expect(found.sort()).toEqual([...REVIEWED].sort());
  });
});

describe("title rules: requires and unless", () => {
  const schema = buildTitleRulesSchema(catalogues.rejectRules);
  const rule = (overrides: Record<string, unknown> = {}) => ({
    id: "client_architect",
    effect: "HARD_REJECT",
    reason_code: "NON_TARGET_ROLE_FAMILY",
    scope: "TITLE",
    match: { kind: "PHRASES", any: ["client facing architect"] },
    unless: { kind: "PHRASES", any: ["ai", "ml"] },
    requires: [{ kind: "EMPLOYER_IN_LIST", list: "consulting" }, { kind: "POSTING_SENTENCE", concept: "CLIENT_FACING_WORK" }],
    examples: { reject: ["Client Facing Architect"], keep: ["Client Facing Architect, Applied AI", "Platform Architect"] },
    ...overrides,
  });
  const problems = (rules: unknown[]) => {
    const result = schema.safeParse(rules);
    return result.success ? [] : result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  };
  const parsed = () => {
    const result = schema.safeParse([rule()]);
    if (!result.success) throw new Error("rule should be valid");
    return result.data[0]!;
  };

  it("accepts a rule with requires and unless", () => expect(problems([rule()])).toEqual([]));
  it("without evidence the rule never rejects; with evidence it rejects, unless the qualifier holds", () => {
    const valid = parsed();
    expect(titleRuleRejects(valid, "Client Facing Architect")).toBe(false);
    expect(titleRuleRejects(valid, "Client Facing Architect", false)).toBe(false);
    expect(titleRuleRejects(valid, "Client Facing Architect", true)).toBe(true);
    expect(titleRuleRejects(valid, "Client Facing Architect, ML Platform", true)).toBe(false);
    expect(titleRuleRejects(valid, "Platform Architect", true)).toBe(false);
  });
  describe("requires: any one listed evidence is enough, none never rejects", () => {
    const employer = { kind: "EMPLOYER_IN_LIST", list: "consulting" } as const;
    const sentence = { kind: "POSTING_SENTENCE", concept: "CLIENT_FACING_WORK" } as const;
    const withRequires = (requires: unknown[]) => {
      const result = schema.safeParse([rule({ requires })]);
      if (!result.success) throw new Error("rule should be valid");
      return result.data[0]!;
    };
    const TITLE = "Client Facing Architect";
    const table: Array<{ name: string; requires: any[]; found: any[]; rejects: boolean }> = [
      { name: "employer-only rule, employer found", requires: [employer], found: [employer], rejects: true },
      { name: "employer-only rule, nothing found", requires: [employer], found: [], rejects: false },
      { name: "employer-only rule, only a sentence found", requires: [employer], found: [sentence], rejects: false },
      { name: "sentence-only rule, sentence found", requires: [sentence], found: [sentence], rejects: true },
      { name: "sentence-only rule, nothing found", requires: [sentence], found: [], rejects: false },
      { name: "sentence-only rule, only an employer found", requires: [sentence], found: [employer], rejects: false },
      { name: "two entries, employer only", requires: [employer, sentence], found: [employer], rejects: true },
      { name: "two entries, sentence only", requires: [employer, sentence], found: [sentence], rejects: true },
      { name: "two entries, both found", requires: [employer, sentence], found: [employer, sentence], rejects: true },
      { name: "two entries, neither found", requires: [employer, sentence], found: [], rejects: false },
    ];
    for (const row of table) {
      it(row.name, () => {
        const valid = withRequires(row.requires);
        expect(titleRuleRejects(valid, TITLE, row.found)).toBe(row.rejects);
        expect(titleRuleRejects(valid, TITLE)).toBe(false);
        expect(titleRuleRejects(valid, TITLE, row.found.length > 0 ? true : false)).toBe(row.found.length > 0);
        expect(titleRuleRejects(valid, "Platform Architect", row.found)).toBe(false);
        expect(titleRuleRejects(valid, "Client Facing Architect, ML Platform", row.found)).toBe(false);
      });
    }
  });
  it("a rule without requires is decided by the title alone", () => {
    const result = schema.safeParse([rule({ requires: undefined })]);
    expect(result.success).toBe(true);
    if (result.success) expect(titleRuleRejects(result.data[0]!, "Client Facing Architect")).toBe(true);
  });
  it("requires is a closed structure: unknown kinds, lists, concepts, extra keys, free text and empty lists are refused", () => {
    const bad: unknown[] = [
      [],
      "the employer is a consultancy",
      ["EMPLOYER_IN_LIST"],
      [{ kind: "EMPLOYER_IN_LIST", list: "made_up" }],
      [{ kind: "EMPLOYER_IN_LIST" }],
      [{ kind: "POSTING_SENTENCE", concept: "SOMETHING_ELSE" }],
      [{ kind: "FREE_TEXT", text: "x" }],
      [{ kind: "EMPLOYER_IN_LIST", list: "consulting", extra: 1 }],
      [{ kind: "EMPLOYER_IN_LIST", list: "consulting" }, { kind: "EMPLOYER_IN_LIST", list: "consulting" }],
      Array.from({ length: 5 }, () => ({ kind: "POSTING_SENTENCE", concept: "CLIENT_FACING_WORK" })),
    ];
    for (const requires of bad) expect(problems([rule({ requires })]).some((line) => line.startsWith("0.requires")), JSON.stringify(requires)).toBe(true);
  });
  it("unless is validated like match: shape, size and pattern grammar", () => {
    expect(problems([rule({ unless: { kind: "PHRASES", any: [] } })]).some((line) => line.startsWith("0.unless"))).toBe(true);
    expect(problems([rule({ unless: { kind: "PHRASES", any: ["ai"], extra: 1 } })]).some((line) => line.startsWith("0.unless"))).toBe(true);
    expect(problems([rule({ unless: { kind: "REGEX", pattern: "(a+)+b" } })]).some((line) => line.startsWith("0.unless"))).toBe(true);
    expect(problems([rule({ unless: { kind: "PHRASES", any: ["  "] } })]).some((line) => line.startsWith("0.unless"))).toBe(true);
  });
  it("the checker honours unless in examples: a reject example with an unless word, and a keep example that is rejected, both fail", () => {
    expect(problems([rule({ examples: { reject: ["Client Facing Architect, ML Platform"], keep: ["Platform Architect"] } })]))
      .toContain("0.examples.reject.0: This example should be rejected by the rule and is not.");
    expect(problems([rule({ examples: { reject: ["Client Facing Architect"], keep: ["Client Facing Architect, Cloud"] } })]))
      .toContain("0.examples.keep.0: This example should be kept and the rule rejects it.");
    // A keep example holding an unless word is kept, even though the evidence is present.
    expect(problems([rule({ examples: { reject: ["Client Facing Architect"], keep: ["Client Facing Architect ML"] } })])).toEqual([]);
  });
  it("every rule still needs reject and keep examples", () => {
    expect(problems([rule({ examples: { reject: [], keep: ["Platform Architect"] } })]).length).toBeGreaterThan(0);
    expect(problems([rule({ examples: { reject: ["Client Facing Architect"], keep: [] } })]).length).toBeGreaterThan(0);
  });
  it("a rule that needs the consulting list is refused when sectors holds no consulting employer", () => {
    const document = example("ai-data-engineer.yml");
    const index = document.title_rules.findIndex((entry: any) => entry.id === "consulting_client_facing_architecture");
    expect(index).toBeGreaterThanOrEqual(0);
    expect(errorsOf(document)).toEqual([]);
    document.title_rules[index].requires = [{ kind: "EMPLOYER_IN_LIST", list: "consulting" }];
    expect(errorsOf(document)).toEqual([]);
    document.sectors.consulting = { employers: [], employer_name_words: [] };
    expect(mentions(document, `title_rules.${index}.requires`)).toBe(true);
    // A quotable sentence alone needs no list.
    document.title_rules[index].requires = [{ kind: "POSTING_SENTENCE", concept: "CLIENT_FACING_WORK" }];
    expect(errorsOf(document)).toEqual([]);
  });
  it("never repeats a phrase from requires or unless in an error", () => {
    const document = example("ai-data-engineer.yml");
    const index = document.title_rules.findIndex((entry: any) => entry.id === "consulting_client_facing_architecture");
    document.title_rules[index].requires = [{ kind: "EMPLOYER_IN_LIST", list: SECRET }, { kind: SECRET }];
    document.title_rules[index].unless = { kind: "REGEX", pattern: `(${SECRET}+)+` };
    const text = errorsOf(document).join("\n");
    expect(text).toContain(`title_rules.${index}.`);
    expect(text).not.toContain(SECRET);
  });
});

describe("work_mode storage split", () => {
  const full = () => {
    const document = locations();
    document.work_mode.work_authorization = { SG: "CITIZEN", DE: "PERMIT" };
    document.work_mode.travel = { max_percent: 20, frequent_travel: "ACCEPT" };
    return document.work_mode;
  };
  const leaves = (value: unknown, prefix: string[] = []): string[] => {
    if (Array.isArray(value) || value === null || typeof value !== "object") return [prefix.join(".")];
    const entries = Object.entries(value as Record<string, unknown>);
    return entries.length === 0 ? [prefix.join(".")] : entries.flatMap(([key, child]) => leaves(child, [...prefix, key]));
  };

  it("holds a valid, fully populated section (every optional field present)", () => {
    const document = locations();
    document.work_mode = full();
    expect(errorsOf(document)).toEqual([]);
    const keys = Object.keys(document.work_mode).sort();
    expect(keys).toEqual(Object.keys(WORK_MODE_FIELD_EFFECT).sort());
    expect(Object.keys(document.work_mode.living_travel)).toContain("max_days_single_foreign_location");
  });
  it("classifies every schema key, and the rank and gate payloads follow the classification", () => {
    const section = full();
    const classified = Object.keys(WORK_MODE_FIELD_EFFECT).sort();
    expect(Object.keys(section).sort()).toEqual(classified);
    const keysWith = (effect: string) => Object.entries(WORK_MODE_FIELD_EFFECT).filter(([, value]) => value === effect).map(([key]) => key);
    const nestedParents = WORK_MODE_RANK_NESTED_PATHS.map((path) => path.split(".")[0]!);
    const { work_mode, work_mode_ranking } = splitWorkMode(section);
    expect(Object.keys(work_mode_ranking).sort()).toEqual([...new Set([...keysWith("RANK"), ...nestedParents])].sort());
    expect(Object.keys(work_mode).sort()).toEqual(keysWith("GATE").sort());
    for (const key of keysWith("RANK")) expect(key in work_mode, key).toBe(false);
  });
  it("puts every field in exactly one payload", () => {
    const section = full();
    const { work_mode, work_mode_ranking } = splitWorkMode(section);
    const gate = new Set(leaves(work_mode));
    const rank = new Set(leaves(work_mode_ranking));
    expect([...gate].filter((leaf) => rank.has(leaf))).toEqual([]);
    expect([...new Set([...gate, ...rank])].sort()).toEqual([...new Set(leaves(section))].sort());
    expect(work_mode_ranking.living_travel).toEqual({ max_days_single_foreign_location: 21 });
    expect("max_days_single_foreign_location" in (work_mode.living_travel ?? {})).toBe(false);
    expect(work_mode.living_travel?.acceptable_regions).toBeDefined();
  });
  it("is lossless: joining the two payloads returns the input, and the split does not change the input", () => {
    const section = full();
    const before = structuredClone(section);
    const { work_mode, work_mode_ranking } = splitWorkMode(section);
    expect(section).toEqual(before);
    expect(joinWorkMode(work_mode, work_mode_ranking)).toEqual(before);
  });
  it("is lossless for the smallest section, for living_travel with only a rank field, and for a missing living_travel", () => {
    const small = minimal().work_mode;
    expect(joinWorkMode(...(Object.values(splitWorkMode(small)) as [any, any]))).toEqual(small);
    const only = { ...full(), living_travel: { max_days_single_foreign_location: 7 } };
    const split = splitWorkMode(only);
    expect(split.work_mode.living_travel).toEqual({});
    expect(joinWorkMode(split.work_mode, split.work_mode_ranking)).toEqual(only);
    const none = full();
    delete none.living_travel;
    const noneSplit = splitWorkMode(none);
    expect("living_travel" in noneSplit.work_mode).toBe(false);
    expect("living_travel" in noneSplit.work_mode_ranking).toBe(false);
    expect(joinWorkMode(noneSplit.work_mode, noneSplit.work_mode_ranking)).toEqual(none);
  });
  it("refuses to join payloads that carry the same non-object key, and the same nested key", () => {
    const { work_mode, work_mode_ranking } = splitWorkMode(full());
    const gateWithRankKey = { ...work_mode, preference_order: ["ONSITE"] } as any;
    expect(() => joinWorkMode(gateWithRankKey, work_mode_ranking)).toThrow(/collide on "preference_order"/);
    const rankWithGateKey = { ...work_mode_ranking, accepted_modes: ["REMOTE"] } as any;
    expect(() => joinWorkMode(work_mode, rankWithGateKey)).toThrow(/collide on "accepted_modes"/);
    const nested = { ...work_mode_ranking, living_travel: { ...work_mode_ranking.living_travel, acceptable_regions: [] } } as any;
    expect(() => joinWorkMode(work_mode, nested)).toThrow(/collide on "living_travel\.acceptable_regions"/);
    const objectVsScalar = { ...work_mode_ranking, living_travel: 5 } as any;
    expect(() => joinWorkMode(work_mode, objectVsScalar)).toThrow(/collide on "living_travel"/);
    expect(joinWorkMode(work_mode, work_mode_ranking)).toEqual(full());
  });
  it("a rank-only edit leaves the gate payload byte-identical", () => {
    const a = full();
    const b = full();
    b.preference_order = [...b.preference_order].reverse();
    b.timezone_preference = { EUROPE: 10 };
    b.preferred_locations = [...(b.preferred_locations ?? [])].reverse();
    b.living_travel.max_days_single_foreign_location = 3;
    expect(JSON.stringify(splitWorkMode(b).work_mode)).toBe(JSON.stringify(splitWorkMode(a).work_mode));
    expect(JSON.stringify(splitWorkMode(b).work_mode_ranking)).not.toBe(JSON.stringify(splitWorkMode(a).work_mode_ranking));
  });
  it("splits the section of each starter file losslessly", () => {
    for (const name of fs.readdirSync(EXAMPLES).filter((file) => file.endsWith(".yml"))) {
      const section = example(name).work_mode;
      const split = splitWorkMode(section);
      expect(joinWorkMode(split.work_mode, split.work_mode_ranking), name).toEqual(section);
    }
  });
});

describe("stage3 storage split", () => {
  const SECTIONS = {
    employment_structure: EmploymentStructurePreferencesSchema,
    compensation: CompensationPolicySchema,
    application_priority_weights: Stage3ApplicationPriorityWeightsSchema,
    company_stage_preferences: CompanyStagePreferencesSchema,
    market_opportunities: MarketOpportunityPreferencesSchema,
    research_geographies: ResearchGeographyPreferencesSchema,
    watchlist: EmployerWatchlistPreferencesSchema,
  } as const;
  /** The section as the checker parses it: the full example, so every field the example holds is present. */
  const parsed = (document: Record<string, any>) => {
    expect(errorsOf(document)).toEqual([]);
    return buildUserConfigSchema(catalogues).parse(document).stage3!;
  };
  const full = () => parsed(example("ai-data-engineer.yml"));
  const keysWith = (effect: string) => Object.entries(STAGE3_FIELD_EFFECT).filter(([, value]) => value === effect).map(([key]) => key);

  it("classifies every field of the stored stage3 schema, and nothing else", () => {
    expect(Object.keys(STAGE3_FIELD_EFFECT).sort()).toEqual(Object.keys(Stage3WorkPreferencesSchema.shape).sort());
    expect(keysWith("MOVED")).toEqual(["mobility"]);
    expect(keysWith("RETIRED")).toEqual(["freshness"]);
  });
  it("classifies every field of every section, the same side as its section", () => {
    const expected: string[] = [];
    for (const [section, schema] of Object.entries(SECTIONS)) {
      const object = (schema instanceof z.ZodEffects ? schema._def.schema : schema) as z.AnyZodObject;
      for (const key of Object.keys(object.shape)) expected.push(`${section}.${key}`);
    }
    expect(Object.keys(STAGE3_LEAF_EFFECT).sort()).toEqual(expected.sort());
    for (const [leaf, effect] of Object.entries(STAGE3_LEAF_EFFECT)) {
      expect(effect, leaf).toBe(STAGE3_FIELD_EFFECT[leaf.split(".")[0] as keyof typeof STAGE3_FIELD_EFFECT]);
    }
  });
  it("keeps what the gate and the decider read on the gate side", () => {
    for (const key of ["compensation", "watchlist"]) expect(STAGE3_FIELD_EFFECT[key as keyof typeof STAGE3_FIELD_EFFECT], key).toBe("GATE");
    expect(STAGE3_LEAF_EFFECT["watchlist.excluded_operating_models"]).toBe("GATE");
    expect(STAGE3_LEAF_EFFECT["watchlist.excluded_employers"]).toBe("GATE");
    expect(STAGE3_LEAF_EFFECT["compensation.disposition_below_floor"]).toBe("GATE");
  });
  it("puts the ranking-only fields on the ranking side", () => {
    expect(keysWith("RANK").sort()).toEqual([
      "application_priority_weights", "company_stage_preferences", "culture_priorities", "employment_structure",
      "market_opportunities", "research_geographies",
    ]);
  });
  it("holds a fully populated example, so the tests below touch every ranking field", () => {
    const section = full();
    // profile_key is classified but cannot be written in the file: its name trips the secret-key rule (profile_ref holds it).
    for (const key of [...keysWith("GATE"), ...keysWith("RANK")].filter((name) => name !== "profile_key")) expect(key in section, key).toBe(true);
    expect(errorsOf({ ...example("ai-data-engineer.yml"), stage3: { profile_key: "example_ai_data" } }).length).toBeGreaterThan(0);
    expect("mobility" in section).toBe(false);
    expect("freshness" in section).toBe(false);
  });
  it("puts every field in exactly one payload, as the classification says", () => {
    const section = full();
    const { stage3, stage3_ranking } = splitStage3(section);
    expect(Object.keys(stage3).sort()).toEqual(keysWith("GATE").filter((name) => name !== "profile_key").sort());
    expect(Object.keys(stage3_ranking).sort()).toEqual(keysWith("RANK").sort());
    expect(Object.keys(stage3).filter((key) => key in stage3_ranking)).toEqual([]);
    expect(Object.keys(section).sort()).toEqual([...Object.keys(stage3), ...Object.keys(stage3_ranking)].sort());
  });
  it("round trip is exact, and the split does not change the input", () => {
    const section = full();
    const before = structuredClone(section);
    const { stage3, stage3_ranking } = splitStage3(section);
    expect(section).toEqual(before);
    expect(joinStage3(stage3, stage3_ranking)).toEqual(before);
    expect(JSON.stringify(Object.keys(joinStage3(stage3, stage3_ranking)).sort())).toBe(JSON.stringify(Object.keys(before).sort()));
  });
  it("each split payload, re-joined, parses with the stored Stage3WorkPreferencesSchema; the payloads alone parse too", () => {
    for (const name of fs.readdirSync(EXAMPLES).filter((file) => file.endsWith(".yml"))) {
      const document = example(name);
      if (document.stage3 === undefined) continue;
      const split = splitStage3(parsed(document));
      const joined = Stage3WorkPreferencesSchema.safeParse(joinStage3(split.stage3, split.stage3_ranking));
      expect(joined.success, name).toBe(true);
      expect(Stage3WorkPreferencesSchema.safeParse(split.stage3).success, `${name} gate`).toBe(true);
      expect(Stage3WorkPreferencesSchema.safeParse(split.stage3_ranking).success, `${name} ranking`).toBe(true);
    }
    const split = splitStage3(full());
    expect(Stage3WorkPreferencesSchema.parse(joinStage3(split.stage3, split.stage3_ranking)).compensation).toEqual(full().compensation);
  });
  it("round trip is exact for the starter files and for a smallest section", () => {
    for (const name of fs.readdirSync(EXAMPLES).filter((file) => file.endsWith(".yml"))) {
      const document = example(name);
      if (document.stage3 === undefined) continue;
      const section = parsed(document);
      const split = splitStage3(section);
      expect(joinStage3(split.stage3, split.stage3_ranking), name).toEqual(section);
    }
    const small = Stage3WorkPreferencesSchema.parse({}) as any;
    delete small.mobility;
    delete small.freshness;
    const split = splitStage3(small);
    expect(joinStage3(split.stage3, split.stage3_ranking)).toEqual(small);
  });
  it("a ranking-only edit changes only the stage3_ranking payload", () => {
    const edits: ((section: any) => void)[] = [
      (section) => { section.application_priority_weights = { base_rank_pct: 50, freshness_pct: 25, remote_freedom_pct: 25 }; },
      (section) => { section.culture_priorities = [{ priority_order: 1, name: "Quiet offices", configured_weight: 10 }]; },
      (section) => { section.employment_structure.structure_ranking = ["EOR_EMPLOYEE", "SG_EMPLOYEE"]; },
      (section) => { section.company_stage_preferences.preferred = ["BIG_TECH"]; },
      (section) => { section.market_opportunities.preferred = ["Another market"]; },
      (section) => { section.research_geographies.preferred_regions = ["Europe"]; },
    ];
    const base = splitStage3(full());
    for (const [index, edit] of edits.entries()) {
      const section = structuredClone(full()) as any;
      edit(section);
      const edited = splitStage3(section);
      expect(JSON.stringify(edited.stage3), `edit ${index}`).toBe(JSON.stringify(base.stage3));
      expect(JSON.stringify(edited.stage3_ranking), `edit ${index}`).not.toBe(JSON.stringify(base.stage3_ranking));
    }
  });
  it("a gate-side edit changes only the stage3 payload", () => {
    const edits: ((section: any) => void)[] = [
      (section) => { section.compensation.commercial_min_annual_sgd = 1; },
      (section) => { section.watchlist.excluded_employers = ["Another Staffing House"]; },
      (section) => { section.watchlist.excluded_operating_models = ["CLIENT_LEASING_BODYSHOPPING_OUTSOURCING"]; },
    ];
    const base = splitStage3(full());
    for (const [index, edit] of edits.entries()) {
      const section = structuredClone(full()) as any;
      edit(section);
      const edited = splitStage3(section);
      expect(JSON.stringify(edited.stage3_ranking), `edit ${index}`).toBe(JSON.stringify(base.stage3_ranking));
      expect(JSON.stringify(edited.stage3), `edit ${index}`).not.toBe(JSON.stringify(base.stage3));
    }
  });
  it("a collision throws, from either side, and the join does not guess", () => {
    const { stage3, stage3_ranking } = splitStage3(full());
    expect(() => joinStage3({ ...stage3, culture_priorities: [] } as any, stage3_ranking)).toThrow(/collide on "culture_priorities"/);
    expect(() => joinStage3(stage3, { ...stage3_ranking, compensation: {} } as any)).toThrow(/collide on "compensation"/);
    expect(() => joinStage3(stage3, { ...stage3_ranking, schema_version: "3.0.0" } as any)).toThrow(/collide on "schema_version"/);
    expect(joinStage3(stage3, stage3_ranking)).toEqual(full());
  });
  it("refuses to split a field that has no storage side", () => {
    const section = { ...full(), mobility: { travel_max_pct: 10 } } as any;
    expect(() => splitStage3(section)).toThrow(/stage3 field "mobility" has no storage side \(MOVED\)/);
    expect(() => splitStage3({ ...full(), freshness: {} } as any)).toThrow(/"freshness" has no storage side \(RETIRED\)/);
    expect(() => splitStage3({ ...full(), invented_field: 1 } as any)).toThrow(/not classified/);
  });
});

describe("lane weights: optional, with an equal default (ADR 0002 decision 4)", () => {
  const REGISTRY = (yaml.load(fs.readFileSync(path.join(ROOT, "config/lanes/registry.yml"), "utf8")) as { lanes: { lane_key: string }[] }).lanes.map((lane) => lane.lane_key);
  const total = (weights: Record<string, number | undefined>) => Object.values(weights).reduce<number>((sum, weight) => sum + (weight ?? 0), 0);
  const ok = (enabled: string[], given?: Record<string, number>) => {
    const result = resolveLaneWeights(enabled, given, REGISTRY);
    if (!result.ok) throw new Error(result.problems.join(" "));
    return result;
  };

  it("reads the registry order from config/lanes/registry.yml: eight lanes", () => expect(REGISTRY.length).toBe(8));
  it("gives one lane all 100", () => expect(ok(["LEGAL_REGTECH"]).weights).toEqual({ LEGAL_REGTECH: 100 }));
  it("splits 3 lanes 34, 33, 33: the remainder goes to the first lane in registry order, whatever the order passed", () => {
    const lanes = ["UNIVERSITY_AI_RESEARCH", "CORE_AI_DATA", "HEALTH_BIO_PHARMA"];
    const result = ok(lanes);
    expect(result.weights).toEqual({ CORE_AI_DATA: 34, HEALTH_BIO_PHARMA: 33, UNIVERSITY_AI_RESEARCH: 33 });
    expect(Object.keys(result.weights)).toEqual(["CORE_AI_DATA", "HEALTH_BIO_PHARMA", "UNIVERSITY_AI_RESEARCH"]);
    expect(result.source).toBe("DEFAULT");
  });
  it("splits 6 lanes 17, 17, 17, 17, 16, 16 (remainder 4, one point each to the first four)", () => {
    const weights = ok(REGISTRY.slice(0, 6)).weights;
    expect(Object.values(weights)).toEqual([17, 17, 17, 17, 16, 16]);
    expect(Object.keys(weights)).toEqual(REGISTRY.slice(0, 6));
  });
  it("splits 7 lanes with remainder 2 and 8 lanes with remainder 4, and every split totals exactly 100", () => {
    expect(Object.values(ok(REGISTRY.slice(0, 7)).weights)).toEqual([15, 15, 14, 14, 14, 14, 14]);
    expect(Object.values(ok(REGISTRY).weights)).toEqual([13, 13, 13, 13, 12, 12, 12, 12]);
    for (let count = 1; count <= REGISTRY.length; count += 1) {
      const weights = ok(REGISTRY.slice(0, count)).weights;
      expect(total(weights), `${count} lanes`).toBe(100);
      expect(Object.values(weights).every((weight) => Number.isInteger(weight)), `${count} lanes`).toBe(true);
    }
  });
  it("passes given weights through unchanged", () => {
    const given = { CORE_AI_DATA: 60, LEGAL_REGTECH: 40 };
    const result = ok(["LEGAL_REGTECH", "CORE_AI_DATA"], given);
    expect(result.weights).toEqual(given);
    expect(result.source).toBe("GIVEN");
    expect(given).toEqual({ CORE_AI_DATA: 60, LEGAL_REGTECH: 40 });
  });
  it("refuses an unknown lane, a lane that is not enabled, a lane with no weight, and a total other than 100", () => {
    const problems = (enabled: string[], given: Record<string, number>) => {
      const result = resolveLaneWeights(enabled, given, REGISTRY);
      return result.ok ? [] : result.problems.join(" ");
    };
    expect(problems(["CORE_AI_DATA"], { CORE_AI_DATA: 50, MADE_UP_LANE: 50 })).toContain("MADE_UP_LANE is not a target lane");
    expect(problems(["CORE_AI_DATA"], { CORE_AI_DATA: 50, LEGAL_REGTECH: 50 })).toContain("LEGAL_REGTECH has a weight but is not enabled");
    expect(problems(["CORE_AI_DATA", "LEGAL_REGTECH"], { CORE_AI_DATA: 100 })).toContain("LEGAL_REGTECH is enabled and has no weight");
    expect(problems(["CORE_AI_DATA", "LEGAL_REGTECH"], { CORE_AI_DATA: 60, LEGAL_REGTECH: 30 })).toContain("total 100; they total 90");
    expect(problems(["CORE_AI_DATA", "LEGAL_REGTECH"], { CORE_AI_DATA: 120, LEGAL_REGTECH: -20 })).toContain("not a number from 0 to 100");
  });
  it("refuses an unknown or duplicate enabled lane", () => {
    expect(resolveLaneWeights(["MADE_UP_LANE"], undefined, REGISTRY).ok).toBe(false);
    expect(resolveLaneWeights(["CORE_AI_DATA", "CORE_AI_DATA"], undefined, REGISTRY).ok).toBe(false);
  });
  it("gives an error, not an empty map, for an empty enabled set, with or without weights", () => {
    for (const given of [undefined, {}]) {
      const result = resolveLaneWeights([], given, REGISTRY);
      expect(result.ok).toBe(false);
      expect("weights" in result).toBe(false);
    }
  });
  it("is optional in the file: a lane_intent without lane_weights is valid, and given weights are still checked", () => {
    const document = minimal();
    expect(document.lane_intent.lane_weights).toBeUndefined();
    expect(errorsOf(document)).toEqual([]);
    document.lane_intent.lane_weights = { CORE_AI_DATA: 50 };
    expect(mentions(document, "lane_intent.lane_weights")).toBe(true);
    document.lane_intent.lane_weights = { CORE_AI_DATA: 100, MADE_UP_LANE: 0 };
    expect(mentions(document, "lane_intent.lane_weights")).toBe(true);
  });
  it("stores the full set: 0 for every lane that is not enabled, and it parses against the stored lane_intent schema (1, 3, 6, 8 lanes)", () => {
    for (const count of [1, 3, 6, 8]) {
      const enabled = REGISTRY.slice(0, count);
      const stored = toStoredLaneWeights(ok(enabled));
      expect(Object.keys(stored).sort(), `${count} lanes`).toEqual([...TARGET_LANE_KEYS].sort());
      for (const lane of TARGET_LANE_KEYS) if (!enabled.includes(lane)) expect(stored[lane], `${count} lanes, ${lane}`).toBe(0);
      expect(total(stored), `${count} lanes`).toBe(100);
      const parsed = LaneIntentPreferencesSchema.safeParse({ lane_weights: stored });
      expect(parsed.success, `${count} lanes`).toBe(true);
    }
    // enabled lanes outside the six original ones also store, with the six filled with 0
    const odd = toStoredLaneWeights(ok(["TECHNICAL_PRODUCT_TRANSFORMATION"]));
    expect(odd.CORE_AI_DATA).toBe(0);
    expect(LaneIntentPreferencesSchema.safeParse({ lane_weights: odd }).success).toBe(true);
    // given weights are stored the same way
    const given = toStoredLaneWeights(ok(["CORE_AI_DATA", "LEGAL_REGTECH"], { CORE_AI_DATA: 70, LEGAL_REGTECH: 30 }));
    expect(given.CORE_AI_DATA).toBe(70);
    expect(given.HEALTH_BIO_PHARMA).toBe(0);
    expect(() => toStoredLaneWeights(resolveLaneWeights([], undefined, REGISTRY))).toThrow();
  });
  it("accepts in the file the weights of the enabled subset only, for 1, 3 and 6 lanes", () => {
    for (const weights of [{ CORE_AI_DATA: 100 }, { CORE_AI_DATA: 50, LEGAL_REGTECH: 30, TECHNICAL_PRODUCT_TRANSFORMATION: 20 }, { CORE_AI_DATA: 20, LEGAL_REGTECH: 20, HEALTH_BIO_PHARMA: 20, INVESTMENT_MARKETS_FINTECH: 20, SOCIAL_IMPACT_MULTILATERAL: 10, UNIVERSITY_AI_RESEARCH: 10 }]) {
      const document = minimal();
      document.lane_intent.lane_weights = weights;
      expect(errorsOf(document), Object.keys(weights).join()).toEqual([]);
    }
  });
  it("the order of TARGET_LANE_KEYS is not registry order, so the remainder lands on a different lane when the wrong order is passed", () => {
    expect([...TARGET_LANE_KEYS]).not.toEqual(REGISTRY);
    const enabled = ["HEALTH_BIO_PHARMA", "UNIVERSITY_AI_RESEARCH", "SOCIAL_IMPACT_MULTILATERAL"];
    const right = ok(enabled).weights;
    const wrong = (() => { const r = resolveLaneWeights(enabled, undefined, [...TARGET_LANE_KEYS]); if (!r.ok) throw new Error("x"); return r.weights; })();
    expect(right.HEALTH_BIO_PHARMA).toBe(34);
    expect(wrong.UNIVERSITY_AI_RESEARCH).toBe(34);
    expect(right).not.toEqual(wrong);
  });
  it("refuses an enabled lane that is missing from the registry order", () => {
    expect(resolveLaneWeights(["CORE_AI_DATA"], undefined, ["LEGAL_REGTECH"]).ok).toBe(false);
  });
  it("does not use the owner's approved weights", () => {
    expect(fs.readFileSync(path.join(ROOT, "src/app/userConfig/laneWeights.ts"), "utf8")).not.toContain("APPROVED_STAGE2");
  });
});

describe("never-list rule (ADR 0002 decision 11)", () => {
  const schema = buildTitleRulesSchema(catalogues.rejectRules);
  const template = catalogues.rejectRules.templates.find((entry) => entry.id === "never_list_roles")!;
  const rule = (overrides: Record<string, unknown> = {}) => ({
    id: "never_roles", effect: "HARD_REJECT", reason_code: "NON_TARGET_ROLE_FAMILY", scope: "TITLE_MAIN_ROLE",
    match: { kind: "NEVER_LIST" },
    unless: { kind: "PHRASES", any: ["ai", "ml"] },
    examples: { reject: ["ERP Consultant"], keep: ["Software Engineer"] },
    ...overrides,
  });
  const parse = (rules: unknown[]) => schema.parse(rules);
  const crossProblems = (rules: unknown[], phrases: string[]) => neverListRuleProblems(parse(rules), phrases).map((problem) => `${problem.path.join(".")}: ${problem.message}`);
  const rejects = (rules: unknown[], phrases: string[], title: string) => {
    const parsed = parse(rules);
    return parsed.some((entry) => titleRuleRejects(entry, title, true, phrases));
  };

  it("decides a single word as one token after trim, split on whitespace; a hyphenated token is one word", () => {
    expect(isSingleWordPhrase("therapist")).toBe(true);
    expect(isSingleWordPhrase("  therapist \t")).toBe(true);
    expect(isSingleWordPhrase("co-op")).toBe(true);
    expect(isSingleWordPhrase("erp consultant")).toBe(false);
    expect(isSingleWordPhrase("erp  consultant")).toBe(false);
  });
  it("is a catalogue template whose examples hold against its sample list", () => {
    expect(template.match.kind).toBe("NEVER_LIST");
    const { label, description, example_phrases, reason_code, ...rest } = template as any;
    void label; void description;
    const asRule = { ...rest, reason_code, effect: "HARD_REJECT", template: "never_list_roles" };
    expect(crossProblems([asRule], example_phrases)).toEqual([]);
    expect(example_phrases.some((phrase: string) => !isSingleWordPhrase(phrase))).toBe(true);
    expect(example_phrases.some((phrase: string) => isSingleWordPhrase(phrase))).toBe(true);
  });
  it("a multi-word phrase rejects without an unless; a single word does not and the check refuses the rule", () => {
    const bare = rule({ unless: undefined });
    expect(rejects([bare], ["erp consultant"], "ERP Consultant, Finance")).toBe(true);
    expect(crossProblems([bare], ["erp consultant"])).toEqual([]);
    // the single word is list-only at run time, even if the check were skipped
    expect(rejects([bare], ["therapist"], "Music Therapist")).toBe(false);
    const problems = crossProblems([bare], ["erp consultant", "therapist", "interpreter"]);
    expect(problems).toEqual([
      "0.match: Never-list phrase #2 is a single word, and a single word rejects only when the rule has an unless qualifier.",
      "0.match: Never-list phrase #3 is a single word, and a single word rejects only when the rule has an unless qualifier.",
    ]);
    expect(problems.join("\n")).not.toMatch(/therapist|interpreter/);
  });
  it("punctuation cannot turn a broad word into two: a phrase is one word if the written OR the normalised form has one token", () => {
    expect(isSingleWordPhrase("ml .")).toBe(true);
    expect(isSingleWordPhrase("legal -")).toBe(true);
    expect(isSingleWordPhrase("co-op")).toBe(true);
    expect(isSingleWordPhrase("erp - consultant")).toBe(false);
    const bare = rule({ unless: undefined });
    for (const phrase of ["ml .", "legal -"]) {
      expect(crossProblems([bare], [phrase]).join(), phrase).toContain("Never-list phrase #1 is a single word");
      expect(rejects([bare], [phrase], "Legal Counsel"), phrase).toBe(false);
    }
    expect(rejects([rule()], ["legal -"], "Legal Counsel")).toBe(true);
  });
  it("a phrase with no letter or digit is refused by index, with or without a rule, and a rule check says so too", () => {
    for (const phrase of ["...", "- -", "!"]) {
      expect(crossProblems([rule()], ["erp consultant", phrase]), phrase).toEqual(["0.match: Never-list phrase #2 has no letter or digit."]);
      const document = structuredClone(example("ai-data-engineer.yml"));
      document.roles.never_title_phrases = ["erp consultant", phrase];
      expect(errorsOf(document).join("\n"), phrase).toContain("roles.never_title_phrases.1: Never-list phrase #2 has no letter or digit.");
      expect(errorsOf(document).join("\n")).not.toContain(phrase === "..." ? "..." : "\u0000");
    }
    const noRule = structuredClone(minimal());
    noRule.roles.never_title_phrases = ["--"];
    expect(mentions(noRule, "Never-list phrase #1 has no letter or digit")).toBe(true);
  });
  it("caps never_title_phrases at 100 entries of at most 80 characters", () => {
    const document = structuredClone(example("ai-data-engineer.yml"));
    document.roles.never_title_phrases = Array.from({ length: 100 }, (_, index) => `phrase number ${index}`);
    expect(mentions(document, "roles.never_title_phrases")).toBe(false);
    document.title_rules = document.title_rules.filter((entry: any) => entry.match.kind !== "NEVER_LIST");
    expect(errorsOf(document)).toEqual([]);
    document.roles.never_title_phrases.push("one more phrase");
    expect(mentions(document, "roles.never_title_phrases")).toBe(true);
    document.roles.never_title_phrases = ["x".repeat(81)];
    expect(mentions(document, "roles.never_title_phrases.0")).toBe(true);
    document.roles.never_title_phrases = ["x".repeat(80)];
    expect(mentions(document, "roles.never_title_phrases")).toBe(false);
  });
  it("a single word rejects with an unless, and the unless keeps the job", () => {
    expect(rejects([rule()], ["therapist"], "Music Therapist")).toBe(true);
    expect(rejects([rule()], ["therapist"], "Therapist Matching ML Engineer")).toBe(false);
    expect(crossProblems([rule()], ["therapist", "erp consultant"])).toEqual([]);
  });
  it("matches whole words only, and only the main role", () => {
    expect(rejects([rule()], ["interpreter"], "Interpretability Researcher")).toBe(false);
    expect(rejects([rule()], ["interpreter"], "Conference Interpreter")).toBe(true);
    expect(rejects([rule()], ["interpreter"], "Language Engineer, Interpreter Tools")).toBe(false);
  });
  it("refuses an empty never-list, and examples that behave differently from what they say", () => {
    expect(crossProblems([rule()], []).join()).toContain("which is empty");
    expect(crossProblems([rule({ examples: { reject: ["Software Engineer"], keep: ["Software Engineer"] } })], ["erp consultant"]).join("\n")).toContain("examples.reject.0");
    expect(crossProblems([rule({ examples: { reject: ["ERP Consultant"], keep: ["ERP Consultant"] } })], ["erp consultant"]).join("\n")).toContain("examples.keep.0");
  });
  it("is checked by config:check, by index and without echoing a phrase", () => {
    const document = structuredClone(example("ai-data-engineer.yml"));
    expect(errorsOf(document)).toEqual([]);
    delete document.title_rules.find((entry: any) => entry.id === "never_list_roles").unless;
    const errors = errorsOf(document).filter((error) => error.includes("never-list") || error.includes("Never-list") || error.includes("unless"));
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join("\n")).toContain("Never-list phrase #3 is a single word");
    expect(errors.join("\n")).not.toContain("therapist");
    const empty = structuredClone(example("ai-data-engineer.yml"));
    empty.roles.never_title_phrases = [];
    expect(errorsOf(empty).join("\n")).toContain("which is empty");
  });
  it("one list: the rule reads roles.never_title_phrases and holds no phrase of its own", () => {
    expect(schema.safeParse([rule({ match: { kind: "NEVER_LIST", any: ["x"] } })]).success).toBe(false);
    expect(schema.safeParse([rule({ unless: { kind: "NEVER_LIST" } })]).success).toBe(false);
  });
  it("starter files: one uses the template with a multi-word phrase and a broad word with unless", () => {
    const document = example("ai-data-engineer.yml");
    const used = document.title_rules.find((entry: any) => entry.match.kind === "NEVER_LIST");
    expect(used.template).toBe("never_list_roles");
    expect(used.unless).toBeDefined();
    const phrases: string[] = document.roles.never_title_phrases;
    expect(phrases.some((phrase) => !isSingleWordPhrase(phrase))).toBe(true);
    expect(phrases.some((phrase) => isSingleWordPhrase(phrase))).toBe(true);
  });

  describe("off-target titles (invented): each ends rejected, or matches no rule and is left to the router (UNMATCHED)", () => {
    const phrases = ["erp consultant", "interpreter", "therapist"];
    const rules = [rule()];
    const outcome = (title: string) => (rejects(rules, phrases, title) ? "REJECTED_BY_NEVER_LIST" : "NO_RULE_MATCHES");
    it.each([
      ["ERP Consultant, Finance Modules", "REJECTED_BY_NEVER_LIST"],
      ["Senior ERP Consultant", "REJECTED_BY_NEVER_LIST"],
      ["Conference Interpreter, Mandarin", "REJECTED_BY_NEVER_LIST"],
      ["Medical Interpreter", "REJECTED_BY_NEVER_LIST"],
      ["Occupational Therapist", "REJECTED_BY_NEVER_LIST"],
      ["Music Therapist (Part Time)", "REJECTED_BY_NEVER_LIST"],
      ["AI Interpreter Tooling Engineer", "NO_RULE_MATCHES"],
      ["Therapist Matching ML Engineer", "NO_RULE_MATCHES"],
      ["Interpretability Researcher", "NO_RULE_MATCHES"],
      ["Applied AI Engineer", "NO_RULE_MATCHES"],
    ])("%s -> %s", (title, expected) => expect(outcome(title)).toBe(expected));
  });
});
