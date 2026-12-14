import type { LocationInput, UnresolvedReason } from "../../modules/policy/index.js";

/**
 * Invented posting locations for the location normaliser. No real posting, employer or title. Each case states what the
 * normaliser must return: the codes with their quotes, the M49 regions, the remote scope and the unresolved names.
 */
export interface LocationFixture {
  id: string;
  group: "city_only" | "city_country" | "multiple_countries" | "remote_region" | "remote_worldwide" | "remote_other" | "ambiguous" | "structured" | "empty" | "junk";
  input: LocationInput;
  status: "EMPTY" | "RESOLVED" | "PARTIAL" | "UNRESOLVED";
  /** [code, verbatim quotes, one per input field] in order of appearance. */
  countries: [string, string[]][];
  regions?: string[];
  remote?: { scope: "WORLDWIDE" | "REGION" | "COUNTRIES" | "MIXED" | "UNSTATED"; countries?: string[]; regions?: string[] } | null;
  unresolved?: { text: string; reason: UnresolvedReason; candidates?: string[] }[];
}

export const LOCATION_FIXTURES: LocationFixture[] = [
  // City only: a name that sits in one country only.
  { id: "city-berlin", group: "city_only", input: { text: "Berlin" }, status: "RESOLVED", countries: [["DE", ["Berlin"]]] },
  { id: "city-accented", group: "city_only", input: { text: "Zürich" }, status: "RESOLVED", countries: [["CH", ["Zürich"]]] },
  { id: "city-with-noise-words", group: "city_only", input: { text: "Hybrid - Based in Lisbon" }, status: "RESOLVED", countries: [["PT", ["Lisbon"]]] },
  { id: "city-lowercase-singapore", group: "city_only", input: { text: "singapore" }, status: "RESOLVED", countries: [["SG", ["singapore"]]] },
  { id: "structured-value-with-comma", group: "structured", input: { city: "Washington, D.C.", country: "United States" }, status: "RESOLVED", countries: [["US", ["Washington, D.C.", "United States"]]] },

  // City with country, state or province.
  { id: "city-country", group: "city_country", input: { text: "Paris, France" }, status: "RESOLVED", countries: [["FR", ["Paris, France"]]] },
  { id: "city-state-abbreviation", group: "city_country", input: { text: "Austin, TX" }, status: "RESOLVED", countries: [["US", ["Austin, TX"]]] },
  { id: "city-abbreviation-that-is-also-a-code", group: "city_country", input: { text: "San Francisco, CA" }, status: "RESOLVED", countries: [["US", ["San Francisco, CA"]]] },
  { id: "city-state-name-picks-the-country", group: "city_country", input: { text: "Paris, Texas" }, status: "RESOLVED", countries: [["US", ["Paris, Texas"]]] },
  { id: "city-province-country", group: "city_country", input: { text: "Toronto, ON, Canada" }, status: "RESOLVED", countries: [["CA", ["Toronto, ON, Canada"]]] },
  { id: "city-country-in-brackets", group: "city_country", input: { text: "Munich (Germany)" }, status: "RESOLVED", countries: [["DE", ["Munich (Germany)"]]] },
  { id: "name-with-and", group: "city_country", input: { text: "Trinidad and Tobago" }, status: "RESOLVED", countries: [["TT", ["Trinidad and Tobago"]]] },
  { id: "name-with-ampersand", group: "city_country", input: { text: "Sarajevo, Bosnia & Herzegovina" }, status: "PARTIAL", countries: [["BA", ["Bosnia & Herzegovina"]]], unresolved: [{ text: "Sarajevo", reason: "UNKNOWN_NAME" }] },
  { id: "country-alias", group: "city_country", input: { text: "United Kingdom" }, status: "RESOLVED", countries: [["GB", ["United Kingdom"]]] },
  { id: "country-short-form", group: "city_country", input: { text: "UK" }, status: "RESOLVED", countries: [["GB", ["UK"]]] },

  // Several countries.
  { id: "two-countries-slash", group: "multiple_countries", input: { text: "Singapore / Malaysia" }, status: "RESOLVED", countries: [["SG", ["Singapore"]], ["MY", ["Malaysia"]]] },
  { id: "two-cities-or", group: "multiple_countries", input: { text: "London, UK or Dublin, Ireland" }, status: "RESOLVED", countries: [["GB", ["London, UK"]], ["IE", ["Dublin, Ireland"]]] },
  { id: "three-countries-semicolon", group: "multiple_countries", input: { text: "Spain; Portugal; Italy" }, status: "RESOLVED", countries: [["ES", ["Spain"]], ["PT", ["Portugal"]], ["IT", ["Italy"]]] },
  { id: "two-cities-in-two-countries", group: "multiple_countries", input: { text: "Berlin | Amsterdam" }, status: "RESOLVED", countries: [["DE", ["Berlin"]], ["NL", ["Amsterdam"]]] },

  // Remote with a region.
  { id: "remote-europe", group: "remote_region", input: { text: "Remote - Europe" }, status: "RESOLVED", countries: [], regions: ["150"], remote: { scope: "REGION", regions: ["150"] } },
  { id: "remote-southeast-asia", group: "remote_region", input: { text: "Remote, Southeast Asia" }, status: "RESOLVED", countries: [], regions: ["035"], remote: { scope: "REGION", regions: ["035"] } },
  { id: "remote-dach-group", group: "remote_region", input: { text: "Remote (DACH)" }, status: "RESOLVED", countries: [["DE", ["DACH"]], ["AT", ["DACH"]], ["CH", ["DACH"]]], remote: { scope: "COUNTRIES", countries: ["DE", "AT", "CH"] } },
  { id: "remote-emea-is-not-a-region", group: "remote_region", input: { text: "Remote - EMEA" }, status: "PARTIAL", countries: [], remote: { scope: "UNSTATED" }, unresolved: [{ text: "EMEA", reason: "UNRESOLVABLE_REGION" }] },
  { id: "remote-north-america-is-not-guessed", group: "remote_region", input: { text: "Remote, North America" }, status: "PARTIAL", countries: [], remote: { scope: "UNSTATED" }, unresolved: [{ text: "North America", reason: "UNRESOLVABLE_REGION" }] },

  // Remote worldwide.
  { id: "remote-worldwide", group: "remote_worldwide", input: { text: "Remote - Worldwide" }, status: "RESOLVED", countries: [], remote: { scope: "WORLDWIDE" } },
  { id: "work-from-anywhere", group: "remote_worldwide", input: { text: "Work from anywhere" }, status: "RESOLVED", countries: [], remote: { scope: "WORLDWIDE" } },
  { id: "global-remote", group: "remote_worldwide", input: { text: "Global (remote)" }, status: "RESOLVED", countries: [], remote: { scope: "WORLDWIDE" } },

  // Remote with other statements.
  { id: "remote-alone-is-unstated", group: "remote_other", input: { text: "Remote" }, status: "RESOLVED", countries: [], remote: { scope: "UNSTATED" } },
  { id: "remote-country", group: "remote_other", input: { text: "Remote in Germany" }, status: "RESOLVED", countries: [["DE", ["Germany"]]], remote: { scope: "COUNTRIES", countries: ["DE"] } },
  { id: "remote-two-countries-inherited", group: "remote_other", input: { text: "Remote - Germany or France" }, status: "RESOLVED", countries: [["DE", ["Germany"]], ["FR", ["France"]]], remote: { scope: "COUNTRIES", countries: ["DE", "FR"] } },
  { id: "hybrid-is-not-remote", group: "remote_other", input: { text: "Hybrid - London, United Kingdom" }, status: "RESOLVED", countries: [["GB", ["London, United Kingdom"]]], remote: null },
  { id: "office-or-remote", group: "remote_other", input: { text: "Madrid or Remote - Europe" }, status: "RESOLVED", countries: [["ES", ["Madrid"]]], regions: ["150"], remote: { scope: "REGION", regions: ["150"] } },

  // Ambiguous: never guessed.
  { id: "ambiguous-paris", group: "ambiguous", input: { text: "Paris" }, status: "UNRESOLVED", countries: [], unresolved: [{ text: "Paris", reason: "AMBIGUOUS_NAME", candidates: ["FR", "US"] }] },
  { id: "ambiguous-london", group: "ambiguous", input: { text: "London" }, status: "UNRESOLVED", countries: [], unresolved: [{ text: "London", reason: "AMBIGUOUS_NAME", candidates: ["CA", "GB"] }] },
  { id: "ambiguous-hyderabad", group: "ambiguous", input: { text: "Hyderabad" }, status: "UNRESOLVED", countries: [], unresolved: [{ text: "Hyderabad", reason: "AMBIGUOUS_NAME", candidates: ["IN", "PK"] }] },
  { id: "ambiguous-georgia", group: "ambiguous", input: { text: "Georgia" }, status: "UNRESOLVED", countries: [], unresolved: [{ text: "Georgia", reason: "AMBIGUOUS_NAME", candidates: ["GE", "US"] }] },
  { id: "ambiguous-abbreviation", group: "ambiguous", input: { text: "CA" }, status: "UNRESOLVED", countries: [], unresolved: [{ text: "CA", reason: "AMBIGUOUS_NAME", candidates: ["CA", "US"] }] },
  { id: "ambiguous-city-stays-ambiguous-next-to-a-city", group: "ambiguous", input: { text: "Austin, Cambridge" }, status: "PARTIAL", countries: [["US", ["Austin"]]], unresolved: [{ text: "Cambridge", reason: "AMBIGUOUS_NAME", candidates: ["GB", "US"] }] },
  { id: "ambiguous-resolved-by-country", group: "ambiguous", input: { text: "London, Canada" }, status: "RESOLVED", countries: [["CA", ["London, Canada"]]] },
  { id: "ambiguous-resolved-by-state", group: "ambiguous", input: { text: "Cambridge, MA" }, status: "RESOLVED", countries: [["US", ["Cambridge, MA"]]] },
  { id: "conflicting-places", group: "ambiguous", input: { text: "Paris, Germany" }, status: "PARTIAL", countries: [["DE", ["Germany"]]], unresolved: [{ text: "Paris", reason: "CONFLICTING_PLACES", candidates: ["FR", "US"] }] },

  // A qualifier that disagrees with another qualifier is a conflict: no code from the place, never a foreign one.
  { id: "conflict-uk-then-georgia", group: "ambiguous", input: { text: "Manchester, UK, Georgia" }, status: "PARTIAL", countries: [["GB", ["UK"]]], unresolved: [{ text: "Manchester", reason: "CONFLICTING_PLACES", candidates: ["GB", "US"] }, { text: "Georgia", reason: "CONFLICTING_PLACES", candidates: ["GE", "US"] }] },
  { id: "conflict-france-then-texas", group: "ambiguous", input: { text: "Paris, France, Texas" }, status: "PARTIAL", countries: [["FR", ["France"]]], unresolved: [{ text: "Paris", reason: "CONFLICTING_PLACES", candidates: ["FR", "US"] }, { text: "Texas", reason: "CONFLICTING_PLACES", candidates: ["US"] }] },
  { id: "conflict-alabama-then-uk", group: "ambiguous", input: { text: "Birmingham, Alabama, UK" }, status: "PARTIAL", countries: [["GB", ["UK"]]], unresolved: [{ text: "Birmingham", reason: "CONFLICTING_PLACES", candidates: ["GB", "US"] }, { text: "Alabama", reason: "CONFLICTING_PLACES", candidates: ["US"] }] },
  { id: "namesake-victoria", group: "ambiguous", input: { text: "Victoria" }, status: "UNRESOLVED", countries: [], unresolved: [{ text: "Victoria", reason: "AMBIGUOUS_NAME", candidates: ["AU", "CA", "SC"] }] },
  { id: "namesake-berlin-resolved-by-country", group: "ambiguous", input: { text: "Berlin, Germany" }, status: "RESOLVED", countries: [["DE", ["Berlin, Germany"]]] },
  { id: "namesake-ontario", group: "ambiguous", input: { text: "Ontario" }, status: "UNRESOLVED", countries: [], unresolved: [{ text: "Ontario", reason: "AMBIGUOUS_NAME", candidates: ["CA", "US"] }] },
  { id: "stripped-capital-token-is-read", group: "ambiguous", input: { text: "Remote in IN" }, status: "PARTIAL", countries: [], remote: { scope: "UNSTATED" }, unresolved: [{ text: "Remote in IN", reason: "AMBIGUOUS_NAME", candidates: ["IN", "US"] }] },

  // Structured fields.
  { id: "structured-city-country", group: "structured", input: { city: "Munich", country: "Germany" }, status: "RESOLVED", countries: [["DE", ["Munich", "Germany"]]] },
  { id: "structured-city-region-country", group: "structured", input: { city: "Paris", region: "Texas", country: "United States" }, status: "RESOLVED", countries: [["US", ["Paris", "Texas", "United States"]]] },
  { id: "structured-code-picks-the-city", group: "structured", input: { city: "Paris", countryCode: "fr" }, status: "RESOLVED", countries: [["FR", ["Paris", "fr"]]] },
  { id: "structured-code-only", group: "structured", input: { countryCode: "NA" }, status: "RESOLVED", countries: [["NA", ["NA"]]] },
  { id: "structured-lowercase-code-quoted-as-given", group: "structured", input: { countryCode: " de " }, status: "RESOLVED", countries: [["DE", ["de"]]] },
  { id: "structured-invalid-code", group: "structured", input: { countryCode: "ZZ" }, status: "UNRESOLVED", countries: [], unresolved: [{ text: "ZZ", reason: "INVALID_COUNTRY_CODE" }] },
  { id: "structured-ambiguous-city", group: "structured", input: { city: "Paris" }, status: "UNRESOLVED", countries: [], unresolved: [{ text: "Paris", reason: "AMBIGUOUS_NAME", candidates: ["FR", "US"] }] },
  { id: "text-and-structured-together", group: "structured", input: { text: "Remote", country: "Canada" }, status: "RESOLVED", countries: [["CA", ["Canada"]]], remote: { scope: "UNSTATED" } },

  // Empty.
  { id: "empty-null", group: "empty", input: { text: null }, status: "EMPTY", countries: [] },
  { id: "empty-no-fields", group: "empty", input: {}, status: "EMPTY", countries: [] },
  { id: "empty-blank", group: "empty", input: { text: "   ", city: "", country: " " }, status: "EMPTY", countries: [] },
  { id: "placeholder-n-a", group: "empty", input: { text: "N/A" }, status: "EMPTY", countries: [] },
  { id: "placeholder-not-specified", group: "empty", input: { text: "Not specified" }, status: "EMPTY", countries: [] },
  { id: "work-mode-word-only", group: "empty", input: { text: "Hybrid" }, status: "EMPTY", countries: [] },

  // Junk: unknown, never foreign.
  { id: "junk-unknown-place", group: "junk", input: { text: "Zzyzx Springs" }, status: "UNRESOLVED", countries: [], unresolved: [{ text: "Zzyzx Springs", reason: "UNKNOWN_NAME" }] },
  { id: "junk-letters", group: "junk", input: { text: "asdf qwer 123" }, status: "UNRESOLVED", countries: [], unresolved: [{ text: "asdf qwer 123", reason: "UNKNOWN_NAME" }] },
  { id: "junk-punctuation-only", group: "junk", input: { text: "!!! ???" }, status: "EMPTY", countries: [] },
  { id: "junk-known-and-unknown", group: "junk", input: { text: "Berlin, Narnia" }, status: "PARTIAL", countries: [["DE", ["Berlin"]]], unresolved: [{ text: "Narnia", reason: "UNKNOWN_NAME" }] },
  { id: "junk-global-alone", group: "junk", input: { text: "Global" }, status: "UNRESOLVED", countries: [], unresolved: [{ text: "Global", reason: "UNKNOWN_NAME" }] },
  { id: "junk-too-long", group: "junk", input: { text: "Berlin ".repeat(200) }, status: "UNRESOLVED", countries: [], unresolved: [{ text: "Berlin ".repeat(200).slice(0, 80), reason: "TOO_LONG" }] },
];
