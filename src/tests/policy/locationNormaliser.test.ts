import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  IsoCountryCatalogueSchema,
  LOCATION_NORMALISER_VERSION,
  LocationAliasesSchema,
  M49CatalogueSchema,
  buildLocationNormaliser,
  unknownAliasTargets,
  unknownMembers,
  type LocationAliases,
  type LocationInput,
  contentDigest,
} from "../../modules/policy/index.js";
import { LOCATION_FIXTURES } from "../fixtures/locationPostings.js";

const REFERENCE = path.resolve(__dirname, "../../../config/reference");
const readJson = (name: string): unknown => JSON.parse(fs.readFileSync(path.join(REFERENCE, name), "utf8").replace(/^\uFEFF/, ""));
const iso = IsoCountryCatalogueSchema.parse(readJson("iso3166-1.json"));
const m49 = M49CatalogueSchema.parse(readJson("m49-regions.json"));
const aliases = LocationAliasesSchema.parse(readJson("location-aliases.json"));
const normaliser = buildLocationNormaliser(iso, m49, aliases);
// Pinned: an edit to the alias table or a catalogue changes this value, so the version must be bumped on purpose and this line updated.
const PINNED_DIGEST = "fecff6131b091970";
const EXPECTED_MISSES: string[] = ["GE"];

describe("location alias table", () => {
  it("parses, names its source and uses only codes the catalogues have", () => {
    expect(aliases._meta.sources.length).toBeGreaterThan(0);
    expect(unknownMembers(iso, m49)).toEqual([]);
    expect(unknownAliasTargets(aliases, iso, m49)).toEqual([]);
  });

  it("refuses a table that names a code the catalogues do not have", () => {
    const bad: LocationAliases = { ...aliases, cities: { ...aliases.cities, atlantis: ["XX"] } };
    expect(unknownAliasTargets(bad, iso, m49)).toEqual(["XX"]);
  });

  it("refuses an unknown key shape", () => {
    expect(LocationAliasesSchema.safeParse({ ...aliases, cities: { "Not Lower": ["DE"] } }).success).toBe(false);
  });

  it("keeps every city that sits in more than one country as an ambiguous entry", () => {
    for (const city of ["paris", "london", "cambridge", "birmingham", "hyderabad"]) {
      expect(aliases.cities[city]?.length).toBeGreaterThan(1);
    }
  });
});

describe("location normaliser fixtures", () => {
  it("covers every required kind of posting", () => {
    const groups = new Set(LOCATION_FIXTURES.map((fixture) => fixture.group));
    for (const group of ["city_only", "city_country", "multiple_countries", "remote_region", "remote_worldwide", "ambiguous", "empty", "junk"]) {
      expect(groups.has(group as never)).toBe(true);
    }
    expect(new Set(LOCATION_FIXTURES.map((fixture) => fixture.id)).size).toBe(LOCATION_FIXTURES.length);
  });

  for (const fixture of LOCATION_FIXTURES) {
    it(`${fixture.group}: ${fixture.id}`, () => {
      const result = normaliser.normalise(fixture.input);
      expect(result.status).toBe(fixture.status);
      expect(result.countries.map((entry) => [entry.code, entry.quotes.map((quote) => quote.text)])).toEqual(fixture.countries);
      expect(result.regions.map((entry) => entry.code)).toEqual(fixture.regions ?? []);
      if (fixture.remote === undefined || fixture.remote === null) {
        if (fixture.remote === null || fixture.remote === undefined) expect(result.remote).toBeNull();
      } else {
        expect(result.remote?.scope).toBe(fixture.remote.scope);
        expect(result.remote?.countries.map((entry) => entry.code) ?? []).toEqual(fixture.remote.countries ?? []);
        expect(result.remote?.regions.map((entry) => entry.code) ?? []).toEqual(fixture.remote.regions ?? []);
      }
      expect(result.unresolved.map((entry) => ({ text: entry.text, reason: entry.reason, ...(fixture.unresolved?.some((u) => u.candidates) ? { candidates: entry.candidates } : {}) })))
        .toEqual((fixture.unresolved ?? []).map((entry) => ({ text: entry.text, reason: entry.reason, ...(fixture.unresolved?.some((u) => u.candidates) ? { candidates: entry.candidates ?? [] } : {}) })));
      expect(result.normaliserVersion).toBe(normaliser.versionKey);
      expect(result.normaliserVersion.startsWith(`${LOCATION_NORMALISER_VERSION}+`)).toBe(true);
      expect(result.aliasVersion).toBe(aliases._meta.version);
    });
  }
});

describe("location normaliser contract", () => {
  it("every quote is a verbatim, case-sensitive substring of the input field it names", () => {
    const valueOf = (input: LocationInput, field: string): string => {
      const value = field === "text" ? input.text : field === "city" ? input.city : field === "region" ? input.region : field === "country" ? input.country : input.countryCode;
      return value ?? "";
    };
    for (const fixture of LOCATION_FIXTURES) {
      const result = normaliser.normalise(fixture.input);
      const quoted = [...result.countries, ...result.regions, ...(result.remote?.countries ?? []), ...(result.remote?.regions ?? [])];
      for (const entry of quoted) {
        expect(entry.quotes.length).toBeGreaterThan(0);
        for (const quote of entry.quotes) expect(valueOf(fixture.input, quote.field).includes(quote.text)).toBe(true);
      }
      if (result.remote?.quote) expect(valueOf(fixture.input, result.remote.quoteField).includes(result.remote.quote)).toBe(true);
    }
  });

  it("an unresolved name never produces a code (unknown is not foreign)", () => {
    for (const text of ["Zzyzx Springs", "Narnia", "Paris", "Georgia", "Remote - EMEA", "qwerty", "Victoria", "Ontario", "Remote in IN"]) {
      const result = normaliser.normalise({ text });
      expect(result.countries).toEqual([]);
      expect(result.unresolved.length).toBeGreaterThan(0);
      expect(result.status).not.toBe("RESOLVED");
    }
  });

  it("a conflict between qualifiers never yields a foreign code", () => {
    for (const text of ["Manchester, UK, Georgia", "Paris, France, Texas", "Birmingham, Alabama, UK"]) {
      const result = normaliser.normalise({ text });
      expect(result.countries.map((entry) => entry.code)).not.toContain("US");
      expect(result.unresolved.some((entry) => entry.reason === "CONFLICTING_PLACES")).toBe(true);
      expect(result.status).toBe("PARTIAL");
    }
  });

  it("is deterministic and does not change its input", () => {
    const input = Object.freeze({ text: "Remote - Germany or France", city: "Paris", country: "France" });
    const first = JSON.stringify(normaliser.normalise(input));
    expect(JSON.stringify(normaliser.normalise(input))).toBe(first);
    expect(JSON.stringify(buildLocationNormaliser(iso, m49, aliases).normalise(input))).toBe(first);
  });

  it("carries a version key made of the normaliser version, the alias table version and a digest of the content", () => {
    expect(normaliser.versionKey).toBe(`${LOCATION_NORMALISER_VERSION}+${aliases._meta.version}+${PINNED_DIGEST}`);
  });

  it("exposes the full derived version on every result, and it changes when one table entry changes", () => {
    const input = { text: "Paris, France" };
    const before = normaliser.normalise(input);
    expect(before.normaliserVersion).toBe(normaliser.versionKey);
    expect(before.countries.map((entry) => entry.code)).toEqual(["FR"]);
    const oneEntry: LocationAliases = { ...aliases, cities: { ...aliases.cities, atlantis: ["DE"] } };
    const after = buildLocationNormaliser(iso, m49, oneEntry).normalise(input);
    expect(after.normaliserVersion).not.toBe(before.normaliserVersion);
    expect(after.aliasVersion).toBe(before.aliasVersion);
  });

  it("the digest changes with any edit of the alias table, with no version bump, and with either catalogue", () => {
    const edited: LocationAliases = { ...aliases, cities: { ...aliases.cities, atlantis: ["DE"] } };
    expect(buildLocationNormaliser(iso, m49, edited).versionKey).not.toBe(normaliser.versionKey);
    const editedIso = { ...iso, countries: iso.countries.slice(1) };
    expect(buildLocationNormaliser(editedIso, m49, aliases).versionKey).not.toBe(normaliser.versionKey);
    const editedM49 = { ...m49, regions: m49.regions.slice(1) };
    expect(buildLocationNormaliser(iso, editedM49, aliases).versionKey).not.toBe(normaliser.versionKey);
    expect(contentDigest([{ b: 1, a: 2 }])).toBe(contentDigest([{ a: 2, b: 1 }]));
  });

  it("only codes of the ISO catalogue and regions of the M49 catalogue come out", () => {
    const codes = new Set(iso.countries.map((country) => country.alpha2));
    const regions = new Set(m49.regions.map((region) => region.code));
    for (const fixture of LOCATION_FIXTURES) {
      const result = normaliser.normalise(fixture.input);
      for (const entry of result.countries) expect(codes.has(entry.code)).toBe(true);
      for (const entry of result.regions) expect(regions.has(entry.code)).toBe(true);
    }
  });

  it("reads every ISO country name by its own name, and misses only the names listed here", () => {
    const misses = iso.countries.filter((country) => !normaliser.normalise({ text: country.name }).countries.some((entry) => entry.code === country.alpha2));
    // These stay unresolved on purpose: another table also uses the name (Georgia, a US state too).
    expect(misses.map((country) => country.alpha2)).toEqual(EXPECTED_MISSES);
    for (const country of iso.countries) {
      const result = normaliser.normalise({ text: country.name });
      expect(result.countries.every((entry) => entry.code === country.alpha2)).toBe(true);
    }
  });
});

describe("location normaliser limits", () => {
  const adversarial = [
    "in ".repeat(160) + "new remote york" + " in".repeat(160),
    "in ".repeat(330).slice(0, 1000),
    ", ".repeat(500),
    " ".repeat(990) + "x",
    "remote ".repeat(142),
    "( ".repeat(500),
    "Paris, ".repeat(140),
    "a and b or c & d ".repeat(58),
    "IN ".repeat(330),
  ];

  it("a 1000 character adversarial value in every field finishes in under 200 ms", () => {
    for (const value of adversarial) {
      const text = value.slice(0, 1000);
      const started = performance.now();
      const result = normaliser.normalise({ text, city: text, region: text, country: text, countryCode: "DE" });
      expect(performance.now() - started).toBeLessThan(200);
      expect(result.status).not.toBe("TOO_LONG");
    }
  });

  it("an input over the limit is refused as TOO_LONG before any work, on every field", () => {
    const huge = "x".repeat(5 * 1024 * 1024);
    for (const field of ["text", "city", "region", "country", "countryCode"] as const) {
      const started = performance.now();
      const result = normaliser.normalise({ [field]: huge });
      expect(performance.now() - started).toBeLessThan(50);
      expect(result.status).toBe("UNRESOLVED");
      expect(result.unresolved).toHaveLength(1);
      expect(result.unresolved[0]?.reason).toBe("TOO_LONG");
      expect(result.unresolved[0]?.text.length).toBe(80);
    }
  });
});
