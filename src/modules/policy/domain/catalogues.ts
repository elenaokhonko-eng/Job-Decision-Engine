/**
 * Catalogues the user config refers to: ISO 3166-1 country codes, UN M49 regions and the reject-rule catalogue. The
 * files live under config/ and are engine content (generic, public-safe). This file holds only their shapes and the
 * lookups built from them: it reads no file. Pure.
 */
import { z } from "zod";

const Text = z.string().trim().min(1);

/** Provenance every catalogue file carries: what it holds, where it came from and under which licence. */
export const CatalogueMetaSchema = z.object({
  catalogue: Text,
  version: Text,
  retrieved_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  sources: z.array(z.object({ name: Text, url: Text, licence: Text }).strict()).min(1),
  notes: Text.optional(),
}).strict();
export type CatalogueMeta = z.infer<typeof CatalogueMetaSchema>;

const Alpha2 = z.string().regex(/^[A-Z]{2}$/);
const M49Code = z.string().regex(/^\d{3}$/);

export const IsoCountryCatalogueSchema = z.object({
  _meta: CatalogueMetaSchema,
  countries: z.array(z.object({ alpha2: Alpha2, name: Text }).strict()).min(1),
}).strict().superRefine((catalogue, context) => {
  const seen = new Set<string>();
  for (const [index, country] of catalogue.countries.entries()) {
    if (seen.has(country.alpha2)) {
      context.addIssue({ code: "custom", path: ["countries", index, "alpha2"], message: "A country code is listed twice." });
    }
    seen.add(country.alpha2);
  }
});
export type IsoCountryCatalogue = z.infer<typeof IsoCountryCatalogueSchema>;

const RegionLevel = z.enum(["world", "region", "sub-region", "intermediate-region"]);

export const M49CatalogueSchema = z.object({
  _meta: CatalogueMetaSchema,
  regions: z.array(z.object({ code: M49Code, name: Text, level: RegionLevel, parent: M49Code.nullable() }).strict()).min(1),
  /** Each country's region codes. A country without one (Antarctica) is in the world region only. */
  countries: z.record(
    Alpha2,
    z.object({ region: M49Code.nullable(), sub_region: M49Code.nullable(), intermediate_region: M49Code.nullable() }).strict(),
  ),
}).strict().superRefine((catalogue, context) => {
  const codes = new Set(catalogue.regions.map((region) => region.code));
  if (codes.size !== catalogue.regions.length) {
    context.addIssue({ code: "custom", path: ["regions"], message: "A region code is listed twice." });
  }
  for (const [index, region] of catalogue.regions.entries()) {
    if (region.parent !== null && !codes.has(region.parent)) {
      context.addIssue({ code: "custom", path: ["regions", index, "parent"], message: "The parent region is not in the catalogue." });
    }
  }
  for (const [country, entry] of Object.entries(catalogue.countries)) {
    for (const [field, code] of Object.entries(entry)) {
      if (code !== null && !codes.has(code)) {
        context.addIssue({ code: "custom", path: ["countries", country, field], message: "The region is not in the catalogue." });
      }
    }
  }
});
export type M49Catalogue = z.infer<typeof M49CatalogueSchema>;

/** The world region contains every country. */
export const WORLD_REGION = "001";

/** What the work-mode schema needs to know about places. */
export interface LocationReference {
  isCountry(code: string): boolean;
  isRegion(code: string): boolean;
  /** The region codes (world included) that contain the country; empty for a code that is not a country. */
  regionsContaining(country: string): ReadonlySet<string>;
  countryName(code: string): string | undefined;
}

/**
 * Builds the lookups. A country in the M49 table that is not in the ISO list is a catalogue error, reported by the
 * caller through `unknownMembers`; this function ignores it so the lookups stay total.
 */
export function buildLocationReference(iso: IsoCountryCatalogue, m49: M49Catalogue): LocationReference {
  const names = new Map(iso.countries.map((country) => [country.alpha2, country.name]));
  const regions = new Set(m49.regions.map((region) => region.code));
  return {
    isCountry: (code) => names.has(code),
    isRegion: (code) => regions.has(code),
    countryName: (code) => names.get(code),
    regionsContaining(country) {
      if (!names.has(country)) return new Set();
      const entry = m49.countries[country];
      const codes = new Set<string>([WORLD_REGION]);
      for (const code of entry ? [entry.region, entry.sub_region, entry.intermediate_region] : []) {
        if (code) codes.add(code);
      }
      return codes;
    },
  };
}

/** ISO codes the M49 table names that the ISO list does not: the two files disagree. */
export function unknownMembers(iso: IsoCountryCatalogue, m49: M49Catalogue): string[] {
  const known = new Set(iso.countries.map((country) => country.alpha2));
  return Object.keys(m49.countries).filter((code) => !known.has(code)).sort();
}

const MatchKind = z.enum(["PHRASES", "REGEX", "NEVER_LIST"]);
export const TitleScope = z.enum(["TITLE", "TITLE_MAIN_ROLE"]);

/** One rule kind the engine supports, with the words the owner sees. */
const Described = z.object({ id: z.string().regex(/^[A-Z][A-Z0-9_]*$/), label: Text, description: Text }).strict();

export const PhraseMatch = z.object({ kind: z.literal("PHRASES"), any: z.array(Text).min(1) }).strict();
export const RegexMatch = z.object({ kind: z.literal("REGEX"), pattern: Text }).strict();
/**
 * The phrases are not in the rule: they are `roles.never_title_phrases`, so there is one list (ADR 0002 decision 11).
 * A multi-word phrase rejects. A single word (one token after trim, split on whitespace; a hyphenated token is one
 * word) rejects only when the rule has an `unless` qualifier; otherwise it stays list-only.
 */
export const NeverListMatch = z.object({ kind: z.literal("NEVER_LIST") }).strict();

/** The employer lists (fields of the `sectors` section) a rule may name as evidence. Closed: a new list is a code change. */
export const REQUIRES_EMPLOYER_LISTS = ["consulting"] as const;
/** The posting-sentence concepts a rule may name as evidence. Each is found by engine code and stored as a quoted sentence. */
export const REQUIRES_POSTING_CONCEPTS = ["CLIENT_FACING_WORK"] as const;

/**
 * One kind of evidence a title rule needs beyond the title. A closed structure, never free text and never code.
 * EMPLOYER_IN_LIST: the employer is in the named list of the `sectors` section.
 * POSTING_SENTENCE: the posting holds a quotable sentence that states the named concept.
 */
export const RequiresEvidence = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("EMPLOYER_IN_LIST"), list: z.enum(REQUIRES_EMPLOYER_LISTS) }).strict(),
  z.object({ kind: z.literal("POSTING_SENTENCE"), concept: z.enum(REQUIRES_POSTING_CONCEPTS) }).strict(),
]);
export type RequiresEvidenceItem = z.infer<typeof RequiresEvidence>;

/**
 * `requires` of a title rule: a list of evidence, any one of which is enough. Without evidence the rule does not reject.
 * At most one entry per distinct evidence.
 */
export const RequiresList = z.array(RequiresEvidence).min(1).max(4).superRefine((list, context) => {
  const seen = new Set<string>();
  for (const [index, entry] of list.entries()) {
    const key = entry.kind === "EMPLOYER_IN_LIST" ? `E:${entry.list}` : `P:${entry.concept}`;
    if (seen.has(key)) context.addIssue({ code: "custom", path: [index], message: "The same evidence is listed twice." });
    seen.add(key);
  }
});

export const RejectRuleCatalogueSchema = z.object({
  _meta: CatalogueMetaSchema,
  effects: z.array(Described).min(1),
  match_kinds: z.array(Described).min(1),
  scopes: z.array(Described).min(1),
  /** The reason codes a hard-reject rule may carry. Each is a code the gate already stores. */
  reason_codes: z.array(z.object({ code: z.string().regex(/^[A-Z][A-Z0-9_]*$/), label: Text, description: Text }).strict()).min(1),
  /** Generic starting points a user may copy. A template is data; no config uses one unless it names it. */
  templates: z.array(z.object({
    id: z.string().regex(/^[a-z][a-z0-9_]*$/),
    label: Text,
    description: Text,
    reason_code: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
    scope: TitleScope,
    match: z.discriminatedUnion("kind", [PhraseMatch, RegexMatch, NeverListMatch]),
    unless: z.discriminatedUnion("kind", [PhraseMatch, RegexMatch]).optional(),
    requires: RequiresList.optional(),
    /** For a NEVER_LIST template only: a sample never-list the examples are judged against. Not part of a user's rule. */
    example_phrases: z.array(Text).min(1).optional(),
    examples: z.object({ reject: z.array(Text).min(1), keep: z.array(Text).min(1) }).strict(),
  }).strict()).min(1),
}).strict().superRefine((catalogue, context) => {
  const ids = new Set<string>();
  for (const [index, template] of catalogue.templates.entries()) {
    if ((template.match.kind === "NEVER_LIST") !== (template.example_phrases !== undefined)) {
      context.addIssue({ code: "custom", path: ["templates", index, "example_phrases"], message: "example_phrases belong to a NEVER_LIST template, and only to one." });
    }
    if (ids.has(template.id)) context.addIssue({ code: "custom", path: ["templates", index, "id"], message: "A template id is listed twice." });
    ids.add(template.id);
    if (!catalogue.reason_codes.some((reason) => reason.code === template.reason_code)) {
      context.addIssue({ code: "custom", path: ["templates", index, "reason_code"], message: "The reason code is not in reason_codes." });
    }
  }
  for (const [name, entries] of [["effects", catalogue.effects], ["match_kinds", catalogue.match_kinds], ["scopes", catalogue.scopes]] as const) {
    if (new Set(entries.map((entry) => entry.id)).size !== entries.length) {
      context.addIssue({ code: "custom", path: [name], message: "An id is listed twice." });
    }
  }
  const declared = (list: readonly { id: string }[]) => new Set(list.map((entry) => entry.id));
  for (const [name, options, found] of [
    ["match_kinds", MatchKind.options, declared(catalogue.match_kinds)],
    ["scopes", TitleScope.options, declared(catalogue.scopes)],
    ["effects", ["HARD_REJECT"], declared(catalogue.effects)],
  ] as const) {
    if (options.some((option) => !found.has(option)) || [...found].some((id) => !(options as readonly string[]).includes(id))) {
      context.addIssue({ code: "custom", path: [name], message: "The catalogue and the engine disagree on the supported values." });
    }
  }
});
export type RejectRuleCatalogue = z.infer<typeof RejectRuleCatalogueSchema>;
