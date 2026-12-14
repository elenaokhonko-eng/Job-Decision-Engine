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
} from "../../modules/policy/index.js";
import { LOCATION_FIXTURES } from "../fixtures/locationPostings.js";

const REFERENCE = path.resolve(__dirname, "../../../config/reference");
const readJson = (name: string): unknown => JSON.parse(fs.readFileSync(path.join(REFERENCE, name), "utf8").replace(/^\uFEFF/, ""));
const iso = IsoCountryCatalogueSchema.parse(readJson("iso3166-1.json"));
const m49 = M49CatalogueSchema.parse(readJson("m49-regions.json"));
const aliases = LocationAliasesSchema.parse(readJson("location-aliases.json"));
const normaliser = buildLocationNormaliser(iso, m49, aliases);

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
      expect(result.countries.map((entry) => [entry.code, entry.quote])).toEqual(fixture.countries);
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
      expect(result.normaliserVersion).toBe(LOCATION_NORMALISER_VERSION);
      expect(result.aliasVersion).toBe(aliases._meta.version);
    });
  }
});

describe("location normaliser contract", () => {
  it("every quoted country text is a substring of the posting text, or the joined structured values", () => {
    for (const fixture of LOCATION_FIXTURES) {
      const result = normaliser.normalise(fixture.input);
      const text = fixture.input.text ?? "";
      for (const entry of [...result.countries, ...result.regions]) {
        if (entry.field === "text") expect(text).toContain(entry.quote);
        else {
          const parts = entry.quote.split(", ");
          const values = [fixture.input.city, fixture.input.region, fixture.input.country, fixture.input.countryCode].map((value) => (value ?? "").trim().toUpperCase());
          for (const part of parts) expect(values.some((value) => value === part.toUpperCase())).toBe(true);
        }
      }
    }
  });

  it("an unresolved name never produces a code (unknown is not foreign)", () => {
    for (const text of ["Zzyzx Springs", "Narnia", "Paris", "Georgia", "Remote - EMEA", "qwerty"]) {
      const result = normaliser.normalise({ text });
      expect(result.countries).toEqual([]);
      expect(result.unresolved.length).toBeGreaterThan(0);
      expect(result.status).not.toBe("RESOLVED");
    }
  });

  it("is deterministic and does not change its input", () => {
    const input = Object.freeze({ text: "Remote - Germany or France", city: "Paris", country: "France" });
    const first = JSON.stringify(normaliser.normalise(input));
    expect(JSON.stringify(normaliser.normalise(input))).toBe(first);
    expect(JSON.stringify(buildLocationNormaliser(iso, m49, aliases).normalise(input))).toBe(first);
  });

  it("carries a version key made of the normaliser and the alias table versions", () => {
    expect(normaliser.versionKey).toBe(`${LOCATION_NORMALISER_VERSION}+${aliases._meta.version}`);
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

  it("reads every ISO country name by its own name", () => {
    const misses = iso.countries.filter((country) => {
      const result = normaliser.normalise({ text: country.name });
      return !result.countries.some((entry) => entry.code === country.alpha2);
    });
    // A name that another table also uses (for example Georgia, a US state too) may stay ambiguous; none may resolve to a wrong code.
    for (const country of misses) {
      const result = normaliser.normalise({ text: country.name });
      expect(result.countries.every((entry) => entry.code === country.alpha2)).toBe(true);
    }
    expect(misses.length).toBeLessThan(15);
  });
});
