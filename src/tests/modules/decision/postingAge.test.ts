import { describe, expect, it } from "vitest";
import { evaluateHardGatesForJob, remoteTerritoryScopeForPolicy } from "../../../pipeline/hardGate.js";
import { loadWorkabilityPolicy } from "../../../pipeline/workabilityPolicy.js";
import {
  LIST_AGE_LIMIT_NOT_SET_NOTICE,
  placeInList,
  readListAgeLimit,
  resolvePostingAge,
} from "../../../modules/decision/index.js";
import { GATE_QUOTE_FIXTURES } from "../../fixtures/gateQuoteFixtures.js";

// Invented dates only; the clock is passed in.
const AS_OF = new Date("2026-12-14T00:00:00.000Z");

describe("age basis", () => {
  it("uses the posting date alone", () => {
    expect(resolvePostingAge({ postedAt: "2026-12-04T00:00:00.000Z" }, AS_OF))
      .toEqual({ basis: "POSTED_AT", basisAt: "2026-12-04T00:00:00.000Z", ageDays: 10 });
  });
  it("uses a confirmed repost date alone", () => {
    expect(resolvePostingAge({ repostedAt: "2026-12-09T00:00:00.000Z", repostConfirmed: true }, AS_OF))
      .toEqual({ basis: "REPOSTED_AT", basisAt: "2026-12-09T00:00:00.000Z", ageDays: 5 });
  });
  it("takes the later of the posting date and the repost date", () => {
    const later = resolvePostingAge({ postedAt: "2026-10-01T00:00:00.000Z", repostedAt: "2026-12-10T00:00:00.000Z", repostConfirmed: true }, AS_OF);
    expect(later.basis).toBe("REPOSTED_AT");
    expect(later.ageDays).toBe(4);
    const odd = resolvePostingAge({ postedAt: "2026-12-10T00:00:00.000Z", repostedAt: "2026-10-01T00:00:00.000Z", repostConfirmed: true }, AS_OF);
    expect(odd.basis).toBe("POSTED_AT");
    expect(odd.ageDays).toBe(4);
  });
  it("ignores a repost date the source did not mark as a repost", () => {
    const age = resolvePostingAge({ postedAt: "2026-10-01T00:00:00.000Z", repostedAt: "2026-12-10T00:00:00.000Z" }, AS_OF);
    expect(age.basis).toBe("POSTED_AT");
    expect(age.ageDays).toBe(74);
  });
  it("falls back to first seen when no posting or repost date exists, and says so", () => {
    expect(resolvePostingAge({ firstSeenAt: "2026-11-14T00:00:00.000Z" }, AS_OF))
      .toEqual({ basis: "FIRST_SEEN", basisAt: "2026-11-14T00:00:00.000Z", ageDays: 30 });
  });
  it("prefers a posting date over first seen, even when first seen is newer", () => {
    expect(resolvePostingAge({ postedAt: "2026-09-01T00:00:00.000Z", firstSeenAt: "2026-12-13T00:00:00.000Z" }, AS_OF).basis).toBe("POSTED_AT");
  });
  it("is unknown with no usable date, and ignores a date from the future", () => {
    expect(resolvePostingAge({}, AS_OF)).toEqual({ basis: "UNKNOWN", basisAt: null, ageDays: null });
    expect(resolvePostingAge({ postedAt: "not a date", firstSeenAt: "2027-02-01T00:00:00.000Z" }, AS_OF).basis).toBe("UNKNOWN");
  });
  it("does not reset on save or re-import: the same stored dates give the same basis date at a later read", () => {
    // Saving or importing again writes no date into these fields; first seen is the earliest sighting.
    const input = { firstSeenAt: "2026-11-01T00:00:00.000Z" };
    const first = resolvePostingAge(input, AS_OF);
    const later = resolvePostingAge(input, new Date("2026-12-20T00:00:00.000Z"));
    expect(later.basisAt).toBe(first.basisAt);
    expect(later.ageDays).toBe((first.ageDays ?? 0) + 6);
  });
  it("computes age at read time: the same job is older at a later clock", () => {
    const input = { postedAt: "2026-12-01T00:00:00.000Z" };
    expect(resolvePostingAge(input, AS_OF).ageDays).toBe(13);
    expect(resolvePostingAge(input, new Date("2027-01-14T00:00:00.000Z")).ageDays).toBe(44);
  });
});

describe("list age limit", () => {
  it("has no default: no value is not set, with a notice", () => {
    for (const lists of [null, undefined, {}, { list_age_limit_days: null }]) {
      expect(readListAgeLimit(lists)).toEqual({ status: "NOT_SET", notice: LIST_AGE_LIMIT_NOT_SET_NOTICE });
    }
  });
  it("reads a set value and refuses an invalid one", () => {
    expect(readListAgeLimit({ list_age_limit_days: 45 })).toEqual({ status: "SET", days: 45 });
    for (const bad of [0, -3, 2.5, "45", Number.NaN]) {
      expect(() => readListAgeLimit({ list_age_limit_days: bad })).toThrow(RangeError);
    }
  });
});

describe("older postings", () => {
  const limit = readListAgeLimit({ list_age_limit_days: 45 });
  const age = (postedAt: string, repost?: string) =>
    resolvePostingAge({ postedAt, repostedAt: repost, repostConfirmed: repost !== undefined }, AS_OF);

  it("keeps a job at the limit and moves one past it", () => {
    expect(placeInList({ age: age("2026-10-30T00:00:00.000Z"), limit })).toBe("LISTED"); // 45 days
    expect(placeInList({ age: age("2026-10-29T00:00:00.000Z"), limit })).toBe("OLDER_POSTING"); // 46 days
  });
  it("brings a job back on a repost", () => {
    expect(placeInList({ age: age("2026-09-01T00:00:00.000Z"), limit })).toBe("OLDER_POSTING");
    expect(placeInList({ age: age("2026-09-01T00:00:00.000Z", "2026-12-12T00:00:00.000Z"), limit })).toBe("LISTED");
  });
  it("moves nothing without a limit, and nothing whose age is unknown", () => {
    const unset = readListAgeLimit(null);
    expect(placeInList({ age: age("2020-01-01T00:00:00.000Z"), limit: unset })).toBe("LISTED");
    expect(placeInList({ age: resolvePostingAge({}, AS_OF), limit })).toBe("LISTED");
  });
  it("removes a closed job whatever its age, with or without a limit", () => {
    expect(placeInList({ age: age("2026-12-13T00:00:00.000Z"), limit, availabilityStatus: "CLOSED" })).toBe("REMOVED_CLOSED");
    expect(placeInList({ age: age("2020-01-01T00:00:00.000Z"), limit, availabilityStatus: "CLOSED" })).toBe("REMOVED_CLOSED");
    expect(placeInList({ age: age("2026-12-13T00:00:00.000Z"), limit: readListAgeLimit(null), availabilityStatus: "CLOSED" })).toBe("REMOVED_CLOSED");
    expect(placeInList({ age: age("2026-12-13T00:00:00.000Z"), limit, availabilityStatus: "OPEN" })).toBe("LISTED");
  });
});

describe("posting age never rejects (ADR 0002 decision 10)", () => {
  const policy = loadWorkabilityPolicy();
  const pass = GATE_QUOTE_FIXTURES.find((fixture) => fixture.expected.status === "PASS");
  const gate = (extra: Record<string, unknown>, postedAt: string | null) => evaluateHardGatesForJob({
    job: { ...(pass?.job as object), posted_at: postedAt, reposted_at: null, freshness_basis: postedAt ? "POSTED_AT" : null } as never,
    requirements: [...(pass?.requirements ?? [])],
    profileFacts: [],
    policy,
    stage3Preferences: { ...(pass?.stage3Preferences ?? {}), ...extra } as never,
    territoryScope: remoteTerritoryScopeForPolicy(policy),
  });

  it("has a passing fixture to test with", () => {
    expect(pass).toBeDefined();
  });
  it("gives the same outcome for a new and a very old posting under every freshness setting", () => {
    const baseline = gate({}, "2026-12-13T00:00:00.000Z");
    expect(baseline.status).toBe("PASS");
    for (const freshness of [
      {},
      { max_posting_age_days: 1 },
      { max_posting_age_days: 1, stale_gate_disposition: "HARD_REJECT" },
      { max_posting_age_days: 1, stale_gate_disposition: "DEFER" },
      { max_posting_age_days: 1, stale_gate_disposition: "WARN", freshness_ranking_weight: 100 },
    ]) {
      for (const postedAt of ["2026-12-13T00:00:00.000Z", "2015-01-01T00:00:00.000Z", null]) {
        const result = gate({ freshness }, postedAt);
        expect(result.status).toBe(baseline.status);
        expect(result.rejection_codes).toEqual(baseline.rejection_codes);
      }
    }
  });
});
