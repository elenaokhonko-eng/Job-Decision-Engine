/**
 * Posting location normaliser (ADR 0002, decisions 10 and 14). Turns the location text and the structured location
 * fields of a posting into ISO 3166-1 alpha-2 codes, each with the quoted text it came from, plus the remote scope when
 * the posting states one. Deterministic, versioned, network-free and pure: it reads no file, no clock and no
 * environment. The catalogues and the alias table are passed in by the caller.
 *
 * Rules that never change:
 * - A name the tables do not know gives no code. It is listed in `unresolved`; the caller must treat a result that has
 *   anything in `unresolved` as "unknown", never as "foreign" (decision 10).
 * - A name that exists in more than one country (a city such as "Paris", a state such as "Georgia") is never guessed. It
 *   resolves only when another place in the same text names the country or subdivision that picks one.
 * - Two cities never narrow each other. Only a country, a subdivision or a state abbreviation narrows a city.
 * - Every code carries verbatim quotes: one per input field it came from, each a substring of that field exactly as given.
 */
import { z } from "zod";

import { WORLD_REGION, type IsoCountryCatalogue, type M49Catalogue } from "./catalogues.js";

/** Bump when a rule below changes. Stored with every result. */
export const LOCATION_NORMALISER_VERSION = "location_normaliser_v1";
/** Input longer than this is refused as unresolved (TOO_LONG), never cut. */
export const MAX_LOCATION_TEXT_LENGTH = 1000;

const Text = z.string().trim().min(1);
const Alpha2 = z.string().regex(/^[A-Z]{2}$/);
const Key = z.string().regex(/^[a-z0-9]+( [a-z0-9]+)*$/, "Keys are lower case words separated by single spaces.");
const Keyed = <T extends z.ZodTypeAny>(value: T) => z.record(Key, value);

/** The alias table (`config/reference/location-aliases.json`). */
export const LocationAliasesSchema = z.object({
  _meta: z.object({
    catalogue: z.literal("location_aliases"),
    version: Text,
    retrieved_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    sources: z.array(z.object({ name: Text, url: Text.optional(), licence: Text }).strict()).min(1),
    notes: Text.optional(),
  }).strict(),
  countries: Keyed(Alpha2),
  subdivisions: Keyed(z.array(Alpha2).min(1)),
  subdivision_abbreviations: z.record(z.string().regex(/^[A-Z]{2,3}$/), z.array(Alpha2).min(1)),
  cities: Keyed(z.array(Alpha2).min(1)),
  region_words: Keyed(z.string().regex(/^\d{3}$/)),
  region_word_countries: Keyed(z.array(Alpha2).min(2)),
  unresolvable_region_words: z.array(Key),
  worldwide_words: z.array(Key),
  remote_words: z.array(Key),
  noise_words: z.array(Key),
  placeholders: z.array(Key),
}).strict();
export type LocationAliases = z.infer<typeof LocationAliasesSchema>;

/** Country and region codes the alias table uses that the catalogues do not have. Empty when the files agree. */
export function unknownAliasTargets(aliases: LocationAliases, iso: IsoCountryCatalogue, m49: M49Catalogue): string[] {
  const countries = new Set(iso.countries.map((country) => country.alpha2));
  const regions = new Set(m49.regions.map((region) => region.code));
  const bad = new Set<string>();
  const country = (code: string): void => { if (!countries.has(code)) bad.add(code); };
  Object.values(aliases.countries).forEach(country);
  Object.values(aliases.subdivisions).forEach((list) => list.forEach(country));
  Object.values(aliases.subdivision_abbreviations).forEach((list) => list.forEach(country));
  Object.values(aliases.cities).forEach((list) => list.forEach(country));
  Object.values(aliases.region_word_countries).forEach((list) => list.forEach(country));
  for (const code of Object.values(aliases.region_words)) if (!regions.has(code)) bad.add(code);
  return [...bad].sort();
}

export type LocationField = "text" | "city" | "region" | "country" | "country_code";

/** The posting's location as the source gave it. Every field is optional; blank counts as absent. */
export interface LocationInput {
  text?: string | null;
  city?: string | null;
  region?: string | null;
  country?: string | null;
  countryCode?: string | null;
}

/** Text copied from one input field, character for character. */
export interface Quote { field: LocationField; text: string }
/** `quotes` holds one verbatim quote per input field the code came from (the free text, the city, the region, ...). */
export interface QuotedCountry { code: string; quotes: Quote[] }
export interface QuotedRegion { code: string; quotes: Quote[] }

export type UnresolvedReason =
  | "UNKNOWN_NAME"          // no table knows the name
  | "AMBIGUOUS_NAME"        // exists in several countries and nothing in the text picks one
  | "CONFLICTING_PLACES"    // the qualifiers in the text name other countries than the place can be in
  | "UNRESOLVABLE_REGION"   // a region word with no single M49 region or country list (for example EMEA)
  | "INVALID_COUNTRY_CODE"  // a structured country code that is not in the ISO list
  | "TOO_LONG";
export interface UnresolvedPlace {
  text: string;
  field: LocationField;
  reason: UnresolvedReason;
  /** The countries the name could be in, for AMBIGUOUS_NAME and CONFLICTING_PLACES; otherwise empty. */
  candidates: string[];
}

/**
 * The remote scope the posting states. `scope` is WORLDWIDE (anywhere), REGION (M49 regions), COUNTRIES (countries or a
 * group such as DACH), MIXED (more than one of those) or UNSTATED (remote, with nothing said about where). UNSTATED is
 * not worldwide: a caller must not read it as such.
 */
export interface RemoteInfo {
  scope: "WORLDWIDE" | "REGION" | "COUNTRIES" | "MIXED" | "UNSTATED";
  worldwide: boolean;
  regions: QuotedRegion[];
  countries: QuotedCountry[];
  /** The quoted words that state it is remote, and the field they were in. */
  quote: string;
  quoteField: LocationField;
}

export interface LocationResult {
  /** The full derived version key (code version, alias table version, digest of every reference table): record it with each gate decision. */
  normaliserVersion: string;
  aliasVersion: string;
  /** EMPTY: nothing to read. RESOLVED: no unresolved name. PARTIAL: some resolved, some not. UNRESOLVED: nothing resolved. */
  status: "EMPTY" | "RESOLVED" | "PARTIAL" | "UNRESOLVED";
  /** Every country the posting names, in order of appearance, one entry per code. Not a statement that the job is only there. */
  countries: QuotedCountry[];
  /** M49 regions the posting names (remote or not). */
  regions: QuotedRegion[];
  remote: RemoteInfo | null;
  unresolved: UnresolvedPlace[];
}

export interface LocationNormaliser {
  /** `<normaliser version>+<alias table version>`: the key stored with a result and compared to find stale results. */
  readonly versionKey: string;
  normalise(input: LocationInput): LocationResult;
}

// ---------------------------------------------------------------------------------------------------------------------

/** Folds one code unit at a time so offsets stay the same: accents off, lower case. */
function fold(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const unit = raw.charAt(i);
    const folded = unit.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
    out += folded.length === 1 ? folded : unit.toLowerCase().length === 1 ? unit.toLowerCase() : unit;
  }
  return out;
}

/** The key of a name: folded, dots and apostrophes dropped, "&" as "and", other punctuation as one space. */
function keyOf(raw: string): string {
  return fold(raw).replace(/&/g, " and ").replace(/['’`.]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
}

type SepKind = "CONTINUE" | "SOFT" | "HARD";
interface Segment {
  field: LocationField;
  start: number;
  end: number;
  /** The segment's text, trimmed. */
  text: string;
  /** What follows the segment: CONTINUE (same place chain), SOFT (" or ", " and ", "&": a new chain that may inherit "remote"), HARD (a new chain). */
  sep: SepKind;
  /** The separator word, for rejoining names such as "Trinidad and Tobago". */
  joiner: string;
}

const SEPARATOR = /(?<hard>\s*[;|\n\r•·+]\s*)|(?<cont>\s*[,/()[\]{}]\s*|\s+[-–—]+\s+|\s*[–—]+\s*)|(?<soft>\s+(?:or|and)\s+|\s*&\s*)/giu;

function segmentsOf(raw: string, field: LocationField): Segment[] {
  const folded = fold(raw);
  const out: Segment[] = [];
  let from = 0;
  const push = (start: number, end: number, sep: SepKind, joiner: string): void => {
    const slice = raw.slice(start, end);
    const lead = slice.length - slice.trimStart().length;
    const text = slice.trim();
    out.push({ field, start: start + lead, end: start + lead + text.length, text, sep, joiner });
  };
  for (const match of folded.matchAll(SEPARATOR)) {
    const groups = match.groups ?? {};
    const sep: SepKind = groups.hard !== undefined ? "HARD" : groups.cont !== undefined ? "CONTINUE" : "SOFT";
    const joiner = sep === "SOFT" ? "and" : sep === "CONTINUE" ? "" : "";
    push(from, match.index ?? 0, sep, joiner);
    from = (match.index ?? 0) + match[0].length;
  }
  push(from, raw.length, "HARD", "");
  return out;
}

type Level = 0 | 1 | 2; // 0 city, 1 subdivision / abbreviation / a name that is also a country elsewhere, 2 a country
interface Classified {
  seg: Segment;
  /** The words of the segment that name the place (the segment without remote and noise words); the quote of a code. */
  place: Segment;
  matchedKey?: string;
  kind: "PLACE" | "REGION" | "GROUP" | "WORLDWIDE" | "REMOTE_ONLY" | "UNRESOLVED";
  level: Level;
  candidates: string[];
  region?: string;
  group?: string[];
  reason?: UnresolvedReason;
  remote: boolean;
}

interface Tables {
  versionKey: string;
  aliasVersion: string;
  countryByName: Map<string, string>;
  subdivisionByName: Map<string, string[]>;
  abbreviations: Map<string, string[]>;
  isoCodes: Set<string>;
  cities: Map<string, string[]>;
  regionByName: Map<string, string>;
  groups: Map<string, string[]>;
  unresolvableRegions: Set<string>;
  worldwide: Set<string>;
  worldwideNeedsRemote: Set<string>;
  remotePhrases: string[];
  noise: Set<string>;
  placeholders: Set<string>;
}

const UNIVERSAL_WORLDWIDE = new Set(["global", "globally"]);

/** Stable text of a JSON value: object keys in code-unit order, so the order in a file does not matter. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** 64 bits of two FNV-1a runs over the canonical text, as 16 hex digits. Detects an edit; it is not a security hash. */
export function contentDigest(parts: readonly unknown[]): string {
  const text = canonical(parts);
  let a = 0x811c9dc5;
  let b = 0x9747b28c;
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    a = Math.imul(a ^ unit, 0x01000193) >>> 0;
    b = Math.imul(b ^ unit, 0x85ebca6b) >>> 0;
    b = (b ^ (b >>> 13)) >>> 0;
  }
  return a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0");
}

function buildTables(iso: IsoCountryCatalogue, m49: M49Catalogue, aliases: LocationAliases): Tables {
  const countryByName = new Map<string, string>();
  for (const country of iso.countries) {
    const name = country.name;
    const variants = new Set([name, name.replace(/\s*\([^)]*\)/g, ""), name.replace(/\bSt\.? /g, "Saint "), name.replace(/\bSt\.? /g, "Saint ").replace(/,.*$/, "")]);
    const parenthetical = /\(([^)]+)\)/.exec(name)?.[1];
    if (parenthetical && !/^keeling$/i.test(parenthetical)) variants.add(parenthetical);
    for (const variant of variants) {
      const key = keyOf(variant);
      if (key && !countryByName.has(key)) countryByName.set(key, country.alpha2);
    }
  }
  for (const [name, code] of Object.entries(aliases.countries)) countryByName.set(name, code);
  const regionByName = new Map<string, string>();
  for (const region of m49.regions) if (region.code !== WORLD_REGION) regionByName.set(keyOf(region.name), region.code);
  for (const [name, code] of Object.entries(aliases.region_words)) regionByName.set(name, code);
  const worldwide = new Set(aliases.worldwide_words);
  return {
    versionKey: `${LOCATION_NORMALISER_VERSION}+${aliases._meta.version}+${contentDigest([iso, m49, aliases])}`,
    aliasVersion: aliases._meta.version,
    countryByName,
    subdivisionByName: new Map(Object.entries(aliases.subdivisions)),
    abbreviations: new Map(Object.entries(aliases.subdivision_abbreviations)),
    isoCodes: new Set(iso.countries.map((country) => country.alpha2)),
    cities: new Map(Object.entries(aliases.cities)),
    regionByName,
    groups: new Map(Object.entries(aliases.region_word_countries)),
    unresolvableRegions: new Set(aliases.unresolvable_region_words),
    worldwide,
    worldwideNeedsRemote: new Set([...worldwide].filter((word) => UNIVERSAL_WORLDWIDE.has(word))),
    remotePhrases: [...aliases.remote_words].sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0)),
    noise: new Set(aliases.noise_words.flatMap((phrase) => phrase.split(" "))),
    placeholders: new Set(aliases.placeholders),
  };
}

function isKnownName(tables: Tables, key: string): boolean {
  return tables.countryByName.has(key) || tables.subdivisionByName.has(key) || tables.cities.has(key) || tables.regionByName.has(key)
    || tables.groups.has(key) || tables.unresolvableRegions.has(key) || tables.worldwide.has(key);
}

const MAX_MERGED_SEGMENTS = 6;

/** Puts back a name that a separator cut apart ("Trinidad and Tobago", "Washington, D.C.", "Cocos (Keeling) Islands"): the longest run of segments that reads as one known name. */
function mergeKnownNames(tables: Tables, raw: string, segments: Segment[]): Segment[] {
  const out: Segment[] = [];
  for (let i = 0; i < segments.length; i += 1) {
    const current = segments[i];
    if (!current) continue;
    let merged: Segment | undefined;
    let used = 1;
    for (let length = Math.min(MAX_MERGED_SEGMENTS, segments.length - i); length >= 2 && !merged; length -= 1) {
      const run = segments.slice(i, i + length);
      const last = run[length - 1] as Segment;
      if (run.some((piece) => piece.field !== current.field) || run.slice(0, -1).some((piece) => piece.sep === "HARD")) continue;
      const allKnownAlone = run.every((piece) => isKnownName(tables, keyOf(piece.text)));
      if (allKnownAlone || !isKnownName(tables, keyOf(raw.slice(current.start, last.end)))) continue;
      merged = { ...current, end: last.end, text: raw.slice(current.start, last.end), sep: last.sep, joiner: last.joiner };
      used = length;
    }
    out.push(merged ?? current);
    i += used - 1;
  }
  return out;
}

const MAX_EXTRA_WORDS = 4;

/** The shortest run of whole words of the segment that reads as the matched name; the whole segment when none does. */
function tighten(seg: Segment, matchedKey: string | undefined): Segment {
  if (!matchedKey) return seg;
  const words = [...seg.text.matchAll(/\S+/g)].map((match) => ({ start: match.index ?? 0, end: (match.index ?? 0) + match[0].length }));
  // The runs tried are bounded by the words of the matched name plus a few punctuation-only words, so the work is linear in the segment.
  const longest = Math.min(words.length, matchedKey.split(" ").length + MAX_EXTRA_WORDS);
  for (let length = 1; length <= longest; length += 1) {
    for (let i = 0; i + length <= words.length; i += 1) {
      const first = words[i] as { start: number; end: number };
      const last = words[i + length - 1] as { start: number; end: number };
      if (keyOf(seg.text.slice(first.start, last.end)) === matchedKey) {
        return { ...seg, start: seg.start + first.start, end: seg.start + last.end, text: seg.text.slice(first.start, last.end) };
      }
    }
  }
  return seg;
}

function classify(tables: Tables, seg: Segment, chainHasRemote: (seg: Segment) => boolean): Classified {
  const found = classifyKey(tables, seg, chainHasRemote);
  return found.kind === "PLACE" || found.kind === "REGION" || found.kind === "GROUP" ? { ...found, place: tighten(seg, found.matchedKey) } : found;
}

function classifyKey(tables: Tables, seg: Segment, chainHasRemote: (seg: Segment) => boolean): Classified {
  const base = { seg, place: seg, level: 0 as Level, candidates: [] as string[], remote: false };
  if (seg.field === "country_code") return { ...base, kind: "PLACE", level: 2, candidates: [seg.text.toUpperCase()] };
  let key = keyOf(seg.text);
  if (!key || tables.placeholders.has(key)) return { ...base, kind: "REMOTE_ONLY" };
  // Remote words, longest first, as whole words.
  let padded = ` ${key} `;
  let remote = false;
  for (const phrase of tables.remotePhrases) {
    const needle = ` ${phrase} `;
    while (padded.includes(needle)) {
      padded = padded.replace(needle, " ");
      remote = true;
    }
  }
  key = padded.trim().replace(/ +/g, " ");
  base.remote = remote;
  if (!key) return { ...base, kind: "REMOTE_ONLY" };
  if (tables.placeholders.has(key)) return { ...base, kind: "REMOTE_ONLY" };
  if (tables.worldwide.has(key)) {
    if (!tables.worldwideNeedsRemote.has(key) || remote || chainHasRemote(seg)) return { ...base, kind: "WORLDWIDE" };
    return { ...base, kind: "UNRESOLVED", reason: "UNKNOWN_NAME" };
  }
  const attempt = (k: string): Classified | undefined => lookup(tables, base, k, seg.text);
  const direct = attempt(key);
  if (direct) return direct;
  const words = key.split(" ");
  let lo = 0;
  let hi = words.length;
  while (lo < hi && tables.noise.has(words[lo] ?? "")) lo += 1;
  while (hi > lo && tables.noise.has(words[hi - 1] ?? "")) hi -= 1;
  // A stripped all-capital 2 or 3 letter word may be a code or a state ("Remote in IN"): it is read, not dropped.
  const strippedCaps = seg.text.split(/[\s,;/()]+/).find((word) => /^[A-Z]{2,3}$/.test(word) && tables.noise.has(word.toLowerCase()) && !(lo < hi && words.slice(lo, hi).includes(word.toLowerCase())));
  const readCaps = (): Classified | undefined => {
    if (!strippedCaps) return undefined;
    return lookup(tables, base, strippedCaps.toLowerCase(), strippedCaps) ?? { ...base, kind: "UNRESOLVED", reason: "UNKNOWN_NAME" };
  };
  if (lo === hi) return readCaps() ?? { ...base, kind: "REMOTE_ONLY" };
  if (lo > 0 || hi < words.length) {
    const stripped = words.slice(lo, hi).join(" ");
    if (tables.worldwide.has(stripped) && (!tables.worldwideNeedsRemote.has(stripped) || remote || chainHasRemote(seg))) {
      return { ...base, kind: "WORLDWIDE" };
    }
    const second = attempt(stripped);
    if (second) return second;
  }
  return readCaps() ?? { ...base, kind: "UNRESOLVED", reason: "UNKNOWN_NAME" };
}

function lookup(tables: Tables, base: Omit<Classified, "kind">, key: string, rawText: string): Classified | undefined {
  if (tables.unresolvableRegions.has(key)) return { ...base, kind: "UNRESOLVED", reason: "UNRESOLVABLE_REGION" };
  const group = tables.groups.get(key);
  if (group) return { ...base, kind: "GROUP", group: [...group], level: 2, matchedKey: key };
  const region = tables.regionByName.get(key);
  if (region) return { ...base, kind: "REGION", region, matchedKey: key };
  const countries = new Set<string>();
  let level: Level = 0;
  const country = tables.countryByName.get(key);
  if (country) { countries.add(country); level = 2; }
  const subdivision = tables.subdivisionByName.get(key);
  if (subdivision) { subdivision.forEach((code) => countries.add(code)); level = 1; }
  const city = tables.cities.get(key);
  if (city && !country) { city.forEach((code) => countries.add(code)); }
  // A two or three capital letter token is a country code or a state abbreviation, never a lower case word.
  if (!country && !subdivision && !city && /^[a-z]{2,3}$/.test(key)) {
    const token = rawText.match(/\b[A-Z]{2,3}\b/g)?.find((candidate) => candidate.toLowerCase() === key);
    if (token) {
      if (tables.isoCodes.has(token)) countries.add(token);
      tables.abbreviations.get(token)?.forEach((code) => countries.add(code));
      if (countries.size > 0) level = tables.abbreviations.has(token) ? 1 : 2;
    }
  }
  if (countries.size === 0) return undefined;
  const list = [...countries].sort();
  // A country name that is also a subdivision elsewhere ("Georgia") or an abbreviation that is also a code ("CA") picks no country alone.
  return { ...base, kind: "PLACE", level: list.length === 1 && level === 2 ? 2 : level === 0 ? 0 : 1, candidates: list, matchedKey: key };
}

interface Contribution { code: string; indexes: number[] }

function resolveChain(items: Classified[]): { resolved: Map<number, Contribution>; unresolved: Map<number, { reason: UnresolvedReason; candidates: string[] }> } {
  const resolved = new Map<number, Contribution>();
  const unresolved = new Map<number, { reason: UnresolvedReason; candidates: string[] }>();
  items.forEach((item, index) => {
    if (item.kind !== "PLACE") return;
    if (item.level === 2 && item.candidates.length === 1) {
      resolved.set(index, { code: item.candidates[0] as string, indexes: [index] });
      return;
    }
    let current = item.candidates;
    const used: number[] = [];
    let conflict = false;
    items.forEach((other, otherIndex) => {
      if (otherIndex === index || other.kind !== "PLACE" || other.level === item.level) return;
      const overlap = current.filter((code) => other.candidates.includes(code));
      // The qualifiers must all agree. One that shares no country with what is left is a conflict, never skipped.
      if (overlap.length === 0) { conflict = true; return; }
      current = overlap;
      used.push(otherIndex);
    });
    if (conflict) {
      unresolved.set(index, { reason: "CONFLICTING_PLACES", candidates: item.candidates });
    } else if (current.length === 1) {
      resolved.set(index, { code: current[0] as string, indexes: [index, ...used] });
    } else {
      unresolved.set(index, { reason: "AMBIGUOUS_NAME", candidates: current });
    }
  });
  return { resolved, unresolved };
}

// ---------------------------------------------------------------------------------------------------------------------

interface Source { field: LocationField; raw: string }

function quotesOf(sources: Map<LocationField, string>, segments: Segment[]): Quote[] {
  const out: Quote[] = [];
  const fields = [...new Set(segments.map((segment) => segment.field))];
  for (const field of fields) {
    const own = segments.filter((segment) => segment.field === field);
    const raw = sources.get(field) ?? "";
    const start = Math.min(...own.map((segment) => segment.start));
    let end = Math.max(...own.map((segment) => segment.end));
    // Keep a bracket pair whole: "Munich (Germany)" and not "Munich (Germany".
    for (const [open, close] of [["(", ")"], ["[", "]"]] as const) {
      const quote = raw.slice(start, end);
      if (quote.split(open).length > quote.split(close).length && raw.charAt(end) === close) end += 1;
    }
    out.push({ field, text: raw.slice(start, end).trim() });
  }
  return out;
}

function mergeQuotes(into: Quote[], more: Quote[]): void {
  for (const quote of more) {
    // A quote inside a longer quote of the same field adds nothing ("France" inside "Paris, France"); the longer one is kept.
    if (into.some((entry) => entry.field === quote.field && entry.text.includes(quote.text))) continue;
    for (let i = into.length - 1; i >= 0; i -= 1) {
      const entry = into[i];
      if (entry && entry.field === quote.field && quote.text.includes(entry.text)) into.splice(i, 1);
    }
    into.push(quote);
  }
}

export function buildLocationNormaliser(iso: IsoCountryCatalogue, m49: M49Catalogue, aliases: LocationAliases): LocationNormaliser {
  const tables = buildTables(iso, m49, aliases);

  function normalise(input: LocationInput): LocationResult {
    const countries: QuotedCountry[] = [];
    const regions: QuotedRegion[] = [];
    const unresolved: UnresolvedPlace[] = [];
    let remote: RemoteInfo | null = null;
    const addTo = <T extends { code: string; quotes: Quote[] }>(list: T[], code: string, quotes: Quote[]): void => {
      const existing = list.find((entry) => entry.code === code);
      if (existing) mergeQuotes(existing.quotes, quotes);
      else list.push({ code, quotes: [...quotes] } as T);
    };
    const addCountry = (code: string, quotes: Quote[]): void => addTo(countries, code, quotes);
    const addRegion = (code: string, quotes: Quote[]): void => addTo(regions, code, quotes);
    const result = (): LocationResult => {
      const anyResolved = countries.length > 0 || regions.length > 0 || remote !== null;
      const status = unresolved.length > 0 ? (anyResolved ? "PARTIAL" : "UNRESOLVED") : anyResolved ? "RESOLVED" : "EMPTY";
      return { normaliserVersion: tables.versionKey, aliasVersion: tables.aliasVersion, status, countries, regions, remote, unresolved };
    };

    // The length is checked first, on the raw value, before anything folds, splits or trims it.
    for (const [field, value] of [["text", input.text], ["city", input.city], ["region", input.region], ["country", input.country], ["country_code", input.countryCode]] as const) {
      if (typeof value === "string" && value.length > MAX_LOCATION_TEXT_LENGTH) {
        unresolved.push({ text: value.slice(0, 80), field, reason: "TOO_LONG", candidates: [] });
        return result();
      }
    }
    const sources: Source[] = [];
    const present = (value: string | null | undefined): value is string => typeof value === "string" && value.trim() !== "" && !tables.placeholders.has(keyOf(value));
    if (present(input.text)) sources.push({ field: "text", raw: input.text });
    for (const [field, value] of [["city", input.city], ["region", input.region], ["country", input.country]] as const) {
      if (present(value)) sources.push({ field, raw: value });
    }
    const code = typeof input.countryCode === "string" ? input.countryCode.trim() : "";
    const validCode = /^[A-Za-z]{2}$/.test(code) && tables.isoCodes.has(code.toUpperCase());
    if (validCode) sources.push({ field: "country_code", raw: code });
    const rawByField = new Map(sources.map((source) => [source.field, source.raw]));

    // Chains: the free text is read on its own; the structured fields form one chain in the order city, region, country.
    type Chain = { items: Classified[]; inheritsFrom: number | undefined; soft: boolean };
    const chains: Chain[] = [];
    const readSource = (list: Source[], joinAsOneChain: boolean): void => {
      let segments: Segment[] = [];
      for (const source of list) {
        const own = segmentsOf(source.raw, source.field);
        const merged = mergeKnownNames(tables, source.raw, own.filter((segment) => segment.text !== ""));
        if (joinAsOneChain && merged.length > 0) {
          const last = merged[merged.length - 1] as Segment;
          merged[merged.length - 1] = { ...last, sep: "CONTINUE" };
        }
        segments = segments.concat(merged);
      }
      let current: Segment[] = [];
      let previousSoft = false;
      const flush = (soft: boolean): void => {
        if (current.length === 0) { previousSoft = soft; return; }
        const hasRemote = (segment: Segment): boolean => current.some((other) => other !== segment && keyHasRemote(other.text));
        const items = current.map((segment) => classify(tables, segment, hasRemote));
        chains.push({ items, inheritsFrom: previousSoft ? chains.length - 1 : undefined, soft });
        current = [];
        previousSoft = soft;
      };
      for (const segment of segments) {
        current.push(segment);
        if (segment.sep !== "CONTINUE") flush(segment.sep === "SOFT");
      }
      flush(false);
    };
    const keyHasRemote = (value: string): boolean => {
      const padded = ` ${keyOf(value)} `;
      return tables.remotePhrases.some((phrase) => padded.includes(` ${phrase} `));
    };
    const textSources = sources.filter((source) => source.field === "text");
    const structured = sources.filter((source) => source.field !== "text");
    if (textSources.length > 0) readSource(textSources, false);
    if (structured.length > 0) readSource(structured, true);

    const remoteCountries: QuotedCountry[] = [];
    const remoteRegions: QuotedRegion[] = [];
    let remoteWorldwide = false;
    let remoteQuote = "";
    let remoteField: LocationField = "text";
    const remoteChain = new Set<number>();

    chains.forEach((chain, chainIndex) => {
      const { resolved, unresolved: failed } = resolveChain(chain.items);
      const segmentsOfItems = chain.items.map((item) => item.place);
      const chainRemote = chain.items.some((item) => item.remote);
      const remoteSeg = chain.items.find((item) => item.remote);
      const placesOnly = chain.items.every((item) => item.kind === "REGION" || item.kind === "GROUP" || (item.kind === "PLACE" && item.level >= 1)
        || item.kind === "REMOTE_ONLY" || item.kind === "WORLDWIDE");
      const inherits = chain.inheritsFrom !== undefined && remoteChain.has(chain.inheritsFrom) && placesOnly;
      const isRemote = chainRemote || inherits || chain.items.some((item) => item.kind === "WORLDWIDE");
      if (isRemote) remoteChain.add(chainIndex);
      if (chainRemote && !remoteQuote && remoteSeg) { remoteQuote = remoteSeg.seg.text; remoteField = remoteSeg.seg.field; }
      const note = (c: string, indexes: number[]): void => {
        const quotes = quotesOf(rawByField, indexes.map((i) => segmentsOfItems[i] as Segment).sort((a, b) => a.start - b.start));
        addCountry(c, quotes);
        if (isRemote) addTo(remoteCountries, c, quotes);
      };
      chain.items.forEach((item, index) => {
        const seg = item.seg;
        if (item.kind === "WORLDWIDE") {
          remoteWorldwide = true;
          if (!remoteQuote) { remoteQuote = seg.text; remoteField = seg.field; }
        } else if (item.kind === "REGION" && item.region) {
          const quotes = quotesOf(rawByField, [item.place]);
          addRegion(item.region, quotes);
          if (isRemote) addTo(remoteRegions, item.region, quotes);
        } else if (item.kind === "GROUP" && item.group) {
          for (const member of item.group) {
            const quotes = quotesOf(rawByField, [item.place]);
            addCountry(member, quotes);
            if (isRemote) addTo(remoteCountries, member, quotes);
          }
        } else if (item.kind === "PLACE") {
          const hit = resolved.get(index);
          if (hit) note(hit.code, hit.indexes);
          const miss = failed.get(index);
          if (miss) unresolved.push({ text: seg.text, field: seg.field, reason: miss.reason, candidates: miss.candidates });
        } else if (item.kind === "UNRESOLVED") {
          unresolved.push({ text: seg.text, field: seg.field, reason: item.reason ?? "UNKNOWN_NAME", candidates: [] });
        }
      });
    });

    if (code && !validCode) unresolved.push({ text: code, field: "country_code", reason: "INVALID_COUNTRY_CODE", candidates: [] });

    if (remoteQuote || remoteWorldwide) {
      const kinds = Number(remoteWorldwide) + Number(remoteRegions.length > 0) + Number(remoteCountries.length > 0);
      const scope: RemoteInfo["scope"] = kinds === 0 ? "UNSTATED" : kinds > 1 ? "MIXED"
        : remoteWorldwide ? "WORLDWIDE" : remoteRegions.length > 0 ? "REGION" : "COUNTRIES";
      remote = { scope, worldwide: remoteWorldwide, regions: remoteRegions, countries: remoteCountries, quote: remoteQuote, quoteField: remoteField };
    }
    return result();
  }

  return { versionKey: tables.versionKey, normalise };
}
