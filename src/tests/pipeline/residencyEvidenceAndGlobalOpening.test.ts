import { describe, it, expect } from "vitest";
import { applyPersistedRequirementGates } from "../../pipeline/hardGate.js";
import { evaluateMobilityMatch, MOBILITY_QUOTE_MAX_LENGTH } from "../../policy/stage3PolicyEngine.js";
import { CompensationPolicySchema, MobilityPreferencesSchema } from "../../policy/stage3Contracts.js";
import { evidenceIsPostingQuote } from "../../pipeline/postingQuoteRule.js";
import { isRoutableWorkabilityVerification } from "../../pipeline/verificationRouting.js";
import { GATE_VERSION } from "../../contracts/version.js";

// Invented text only (gate-2026-12.2).
const mobility = MobilityPreferencesSchema.parse({ employment_home_base: "SINGAPORE", requires_residency_in_home_base: true });
const prefs = { mobility } as Record<string, unknown>;
const FILLER = "Build data pipelines and evaluation tooling for an analytics platform.";

function gate(description: string, location = "Remote", extra: Record<string, unknown> = {}, preferences: unknown = prefs) {
  return applyPersistedRequirementGates(
    { title: "Data Engineer", company_name: "Example Co", location, workplace_type: "FULLY_REMOTE", description, ...extra },
    [],
    undefined,
    null,
    preferences as never,
  );
}

describe("gate-2026-12.2 (kept in 12.3): a residency rejection quotes its one sentence", () => {
  it("is the current gate version", () => {
    expect(GATE_VERSION).toBe("gate-2026-12.3");
  });

  it("global opening plus a based-in sentence gives no rejection", () => {
    const text = `${FILLER} This role is remote globally. Our team is based in Germany, with a hub office there.`;
    const r = gate(text);
    expect(r.status).toBe("NEEDS_VERIFICATION");
    expect(r.rejection_codes).toContain("NEEDS_VERIFICATION_LOCATION_DETAIL");
    expect(r.rejection_codes).not.toContain("UNWORKABLE_LOCATION_MODEL");
    expect(isRoutableWorkabilityVerification(r.status, r.rejection_codes)).toBe(true);
    expect(r.evidence_quotes.join("\n").length).toBeLessThan(text.length);
  });

  it("'remote globally; based in X preferred' on one line is not a rejection", () => {
    const r = gate(`${FILLER} Remote globally; based in Germany preferred.`);
    expect(r.status).not.toBe("HARD_REJECT");
  });

  it("global opening plus an explicit 'must reside in' elsewhere rejects with that sentence", () => {
    const sentence = "Candidates must reside in Germany for tax reasons.";
    const text = `${FILLER} We hire globally. ${sentence} Team events are monthly.`;
    const r = gate(text);
    expect(r.status).toBe("HARD_REJECT");
    expect(r.rejection_codes).toContain("UNWORKABLE_LOCATION_MODEL");
    expect(r.evidence_quotes).toEqual([sentence]);
    expect(evidenceIsPostingQuote(r.evidence_quotes[0]!, text)).toBe(true);
  });

  it("'must reside in' alone rejects with the sentence as evidence", () => {
    const sentence = "You must reside in Canada.";
    const text = `${FILLER} ${sentence} Benefits include a learning budget.`;
    const r = gate(text);
    expect(r.status).toBe("HARD_REJECT");
    expect(r.evidence_quotes).toEqual([sentence]);
  });

  it("a residency sentence naming the home base does not reject", () => {
    const r = gate(`${FILLER} Candidates must reside in Singapore.`);
    expect(r.status).not.toBe("HARD_REJECT");
  });

  it("no quotable sentence gives NEEDS_VERIFICATION, not a rejection", () => {
    // The restriction is detected in the combined text, but no field holds a sentence with the residency phrase.
    const result = evaluateMobilityMatch(
      { workplace_type: "FULLY_REMOTE", location: "Germany", description: "Open only to residents of", },
      mobility,
    );
    expect(result.is_hard_reject).toBe(false);
    expect(result.needs_verification).toBe(true);
    expect(result.evidence_quote).toBeNull();
    const r = gate("Open only to residents of", "Germany");
    expect(r.status).toBe("NEEDS_VERIFICATION");
    expect(r.rejection_codes).toContain("NEEDS_VERIFICATION_HIRING_TERRITORY");
  });

  it("evidence is bounded and is never the description", () => {
    const longClause = `Candidates must reside in Germany ${"and keep working from the same city with the same team ".repeat(20)}every year.`;
    const text = `${FILLER} ${longClause} ${FILLER}`;
    const r = gate(text);
    expect(r.status).toBe("HARD_REJECT");
    const quote = r.evidence_quotes[0]!;
    expect(quote.length).toBeLessThanOrEqual(MOBILITY_QUOTE_MAX_LENGTH);
    expect(quote).not.toBe(text);
    expect(quote).toContain("must reside in Germany");
    expect(evidenceIsPostingQuote(quote, text)).toBe(true);
  });

  it("'based in' alone on a non-global posting never rejects", () => {
    const r = gate(`${FILLER} Our headquarters is based in Germany.`);
    expect(r.status).toBe("NEEDS_VERIFICATION");
    expect(r.rejection_codes).toContain("NEEDS_VERIFICATION_LOCATION_DETAIL");
    expect(r.rejection_codes).not.toContain("UNWORKABLE_LOCATION_MODEL");
    expect(r.evidence_quotes).toEqual(["Our headquarters is based in Germany."]);
  });

  it("'residents of' without 'only' does not reject either", () => {
    expect(gate(`${FILLER} We welcome residents of Germany.`).status).toBe("NEEDS_VERIFICATION");
  });

  it("explicit equivalents reject with their sentence", () => {
    for (const sentence of [
      "You must live in Canada.",
      "Applicants must be located in Canada.",
      "Staff are required to reside in Canada.",
      "Only residents of Canada may apply.",
      "Candidates must be based in Canada.",
    ]) {
      const r = gate(`${FILLER} ${sentence}`);
      expect(r.status, sentence).toBe("HARD_REJECT");
      expect(r.evidence_quotes).toEqual([sentence]);
    }
  });

  it("an unrelated based-in line does not make an explicit requirement for the home base reject", () => {
    expect(gate(`${FILLER} Our office is based in Germany. Candidates must reside in Singapore.`).status).not.toBe("HARD_REJECT");
  });

  it("a plain based-in sentence first and an explicit requirement later rejects, quoting the second sentence only", () => {
    const sentence = "Candidates must reside in Germany.";
    const text = `${FILLER} Our office is based in Germany. ${sentence}`;
    const r = gate(text);
    expect(r.status).toBe("HARD_REJECT");
    expect(r.evidence_quotes).toEqual([sentence]);
  });

  it("the same with a global opening also rejects, quoting the second sentence only", () => {
    const sentence = "Candidates must reside in Germany.";
    const r = gate(`${FILLER} This role is remote globally. Our office is based in Germany. ${sentence}`);
    expect(r.status).toBe("HARD_REJECT");
    expect(r.evidence_quotes).toEqual([sentence]);
  });

  it("an explicit requirement for another country rejects even when an earlier based-in line names the home base", () => {
    const sentence = "Candidates must reside in Germany.";
    const r = gate(`${FILLER} Our office is based in Singapore. ${sentence}`);
    expect(r.status).toBe("HARD_REJECT");
    expect(r.evidence_quotes).toEqual([sentence]);
  });

  it("a residency sentence only in the location field: explicit rejects, plain based-in holds", () => {
    const rejected = gate(FILLER, "Must reside in Germany");
    expect(rejected.status).toBe("HARD_REJECT");
    expect(rejected.evidence_quotes).toEqual(["Must reside in Germany"]);
    const held = gate(FILLER, "Based in Germany");
    expect(held.status).toBe("NEEDS_VERIFICATION");
    expect(held.rejection_codes).toContain("NEEDS_VERIFICATION_LOCATION_DETAIL");
  });

  it("an explicit sentence that names no territory holds instead of rejecting", () => {
    for (const sentence of ["Candidates must live in a time zone close to the team.", "You must be located in a hub city."]) {
      const r = gate(`${FILLER} ${sentence}`);
      expect(r.status, sentence).toBe("NEEDS_VERIFICATION");
      expect(r.rejection_codes).toContain("NEEDS_VERIFICATION_LOCATION_DETAIL");
    }
  });

  it("an explicit sentence naming a territory that excludes the home base rejects; a region containing it does not", () => {
    const sentence = "You must be located in Germany.";
    const r = gate(`${FILLER} ${sentence}`);
    expect(r.status).toBe("HARD_REJECT");
    expect(r.evidence_quotes).toEqual([sentence]);
    expect(gate(`${FILLER} Candidates must reside in Southeast Asia.`).status).not.toBe("HARD_REJECT");
  });

  it("negated and place-less explicit sentences never reject; a based-in requirement on a job located in the home base holds", () => {
    const held: [string, string][] = [
      ["You are not required to live in Germany.", "Remote"],
      ["Candidates are not required to be located in the US.", "Remote"],
      ["Candidates must live in a timezone close to UTC.", "Remote"],
      ["Must live in a place with reliable internet access.", "Remote"],
      ["Must be located in a time zone between UTC-3 and UTC+3.", "Remote"],
      ["Must be based in Germany.", "Singapore"],
    ];
    for (const [sentence, location] of held) {
      const r = gate(`${FILLER} ${sentence}`, location);
      expect(r.status, sentence).not.toBe("HARD_REJECT");
    }
    // A sentence that names no place is held with the quoted sentence, as location detail.
    const noPlace = gate(`${FILLER} Must live in a place with reliable internet access.`);
    expect(noPlace.status).toBe("NEEDS_VERIFICATION");
    expect(noPlace.rejection_codes).toContain("NEEDS_VERIFICATION_LOCATION_DETAIL");
    expect(noPlace.evidence_quotes).toEqual(["Must live in a place with reliable internet access."]);
    // A region the territory table does not know still rejects when it cannot contain the home base.
    expect(gate(`${FILLER} Candidates must reside in Latin America.`).status).toBe("HARD_REJECT");
  });

  it("guard: no sentence that main passed is rejected now, except the owner's new explicit equivalents naming a place", () => {
    // is_hard_reject of origin/main (f7cf11ec) for "Remote role. <sentence>", home base Singapore, requires_residency_in_home_base.
    const mainResult: Array<{ sentence: string; location: string; main: boolean }> = [
      { sentence: "You are not required to live in Germany.", location: "Remote", main: false },
      { sentence: "Candidates are not required to be located in the US.", location: "Remote", main: false },
      { sentence: "Candidates must live in a timezone close to UTC.", location: "Remote", main: false },
      { sentence: "Must live in a place with reliable internet access.", location: "Remote", main: false },
      { sentence: "Must be located in a time zone between UTC-3 and UTC+3.", location: "Remote", main: false },
      { sentence: "Must be based in Germany.", location: "Singapore", main: false },
      { sentence: "Candidates must live in a time zone close to the team.", location: "Remote", main: false },
      { sentence: "You must be located in a hub city.", location: "Remote", main: false },
      { sentence: "Our office is based in Germany.", location: "Remote", main: true },
      { sentence: "We welcome residents of Germany.", location: "Remote", main: true },
      { sentence: "Candidates must reside in Southeast Asia.", location: "Remote", main: false },
      { sentence: "Candidates must reside in Latin America.", location: "Remote", main: true },
      { sentence: "Candidates must reside in Singapore.", location: "Remote", main: false },
      { sentence: "We do not require you to reside in Germany.", location: "Remote", main: false },
      { sentence: "You must be located in Germany.", location: "Remote", main: false },
    ];
    const newExplicitEquivalents = new Set(["You must be located in Germany."]);
    for (const row of mainResult) {
      const now = evaluateMobilityMatch(
        { workplace_type: "REMOTE", location: row.location, description: `Remote role. ${row.sentence}` },
        mobility,
      ).is_hard_reject;
      if (!row.main && now) expect(newExplicitEquivalents.has(row.sentence), row.sentence).toBe(true);
    }
  });

  it("every explicit sentence is read: one naming the home base holds, in either order", () => {
    for (const text of [
      `${FILLER} Must reside in Canada. Alternatively must reside in Singapore.`,
      `${FILLER} Must reside in Singapore. Alternatively must reside in Canada.`,
      `${FILLER} Must reside in Canada. Alternatively must reside in Southeast Asia.`,
    ]) {
      const r = gate(text);
      // Never a rejection. (Singapore named first is an alternative that fits, so the job may pass; named later it is held.)
      expect(r.status, text).not.toBe("HARD_REJECT");
      expect(r.rejection_codes).not.toContain("UNWORKABLE_LOCATION_MODEL");
    }
  });

  it("two excluding sentences reject, quoting the first one only", () => {
    const first = "Must reside in Canada.";
    const r = gate(`${FILLER} ${first} Alternatively must reside in Germany.`);
    expect(r.status).toBe("HARD_REJECT");
    expect(r.evidence_quotes).toEqual([first]);
  });

  it("a negated sentence beside an excluding one: only the excluding one counts", () => {
    const sentence = "Must reside in Canada.";
    const r = gate(`${FILLER} You are not required to live in Singapore. ${sentence}`);
    expect(r.status).toBe("HARD_REJECT");
    expect(r.evidence_quotes).toEqual([sentence]);
  });

  it("the location field is searched for an explicit requirement and for the home base", () => {
    expect(gate(FILLER, "Required to reside in Canada").status).toBe("HARD_REJECT");
    expect(gate(`${FILLER} Must reside in Canada.`, "Must reside in Singapore").status).toBe("NEEDS_VERIFICATION");
    expect(gate(`${FILLER} Candidates must be located in Germany.`, "Remote").status).toBe("HARD_REJECT");
  });

  describe("a place list is classified part by part", () => {
    const containing = [
      "Must be located in the Middle East or Asia.",
      "Must be located in Europe or Asia.",
      "Must live in the Americas or Asia.",
      "Must be located in Oceania or Asia.",
      "Must be located in Asia or Europe.",
      "Must reside in Germany or Asia.",
      "Must reside in Germany and Singapore.",
      "Must reside in Europe, the Middle East and APAC.",
      "Must reside in either Germany or Southeast Asia.",
      "Must reside in Germany / Asia-Pacific.",
      "Must reside in France or the ASEAN region.",
      "Must reside in Asia.",
    ];
    it.each(containing)("%s never rejects", (sentence) => {
      const r = gate(`${FILLER} ${sentence}`);
      expect(r.status).not.toBe("HARD_REJECT");
      expect(r.rejection_codes).not.toContain("UNWORKABLE_LOCATION_MODEL");
    });

    it("a part that cannot be classified holds with the quoted sentence", () => {
      const sentence = "Must reside in Germany or Narnia.";
      const r = gate(`${FILLER} ${sentence}`);
      expect(r.status).toBe("NEEDS_VERIFICATION");
      expect(r.rejection_codes).toContain("NEEDS_VERIFICATION_LOCATION_DETAIL");
      expect(r.evidence_quotes).toEqual([sentence]);
    });

    it("a list of places that all exclude the home base rejects", () => {
      for (const sentence of ["Must reside in Germany or France.", "Must reside in Latin America or Europe.", "Must reside in Germany and have the right to work there."]) {
        const r = gate(`${FILLER} ${sentence}`);
        expect(r.status, sentence).toBe("HARD_REJECT");
        expect(r.evidence_quotes).toEqual([sentence]);
      }
    });

    it("guard: none of these passed on main and none is rejected now", () => {
      // origin/main (f7cf11ec) is_hard_reject was false for each (a "must be located in" / "must live in" phrase was not read at all).
      for (const sentence of containing.filter((line) => /located in|live in/.test(line))) {
        const now = evaluateMobilityMatch({ workplace_type: "REMOTE", location: "Remote", description: `Remote role. ${sentence}` }, mobility);
        expect(now.is_hard_reject, sentence).toBe(false);
      }
    });
  });

  it("a later clause of the same sentence that names the home base is at least a hold", () => {
    for (const text of [
      `${FILLER} Must live in Germany; Singapore also fine.`,
      `${FILLER} Must live in Germany for tax reasons; Singapore also fine.`,
    ]) {
      const r = gate(text);
      expect(r.status, text).not.toBe("HARD_REJECT");
    }
  });

  it("a home base the territory table does not know is matched as a whole word", () => {
    const unknown = MobilityPreferencesSchema.parse({ employment_home_base: "ZANZIBAR", requires_residency_in_home_base: true });
    const evalWith = (description: string) => evaluateMobilityMatch({ workplace_type: "REMOTE", location: "Remote", description }, unknown);
    expect(evalWith("Remote role. Must live in Zanzibar or Germany.").is_hard_reject).toBe(false);
    expect(evalWith("Remote role. Must live in Germany or France.").is_hard_reject).toBe(true);
    expect(evalWith("Remote role. Must live in Germany or Zanzibarland.").is_hard_reject).toBe(false);
    // N1: fails on a broken word boundary (the second sentence is then not recognised as naming the home base, so the first rejects).
    expect(evalWith("Remote role. Must live in Germany. Alternatively must live in Zanzibar.").is_hard_reject).toBe(false);
    expect(evalWith("Remote role. Must live in Germany. Alternatively must live in Zanzibarland.").is_hard_reject).toBe(true);
    const atlantis = MobilityPreferencesSchema.parse({ employment_home_base: "ATLANTIS", requires_residency_in_home_base: true });
    const atlantisResult = evaluateMobilityMatch(
      { workplace_type: "REMOTE", location: "Remote", description: "Must live in Germany. Must live in Atlantis." },
      atlantis,
    );
    expect(atlantisResult.is_hard_reject).toBe(false);
  });

  describe("hostile input stays linear (100 KB, real time)", () => {
    const BIG = 100_000;
    const timed = (description: string): number => {
      const start = performance.now();
      evaluateMobilityMatch({ workplace_type: "REMOTE", location: "Remote", description }, mobility);
      return performance.now() - start;
    };
    const cases: Array<[string, string]> = [
      ["a whitespace run after a place", `Must live in Germany${" ".repeat(BIG)}x`],
      ["a whitespace run and a second place", `Must live in Germany${" ".repeat(BIG)}, France`],
      ["an 'a/' run", `Must live in ${"a/".repeat(BIG / 2)}`],
      ["a long place list", `Must live in ${Array.from({ length: BIG / 8 }, (_, i) => `Place${i}`).join(", ")}.`],
      ["repeated sentences", "Must live in Germany. ".repeat(BIG / 22)],
      ["repeated based-in lines", "Our office is based in Germany; ".repeat(BIG / 32)],
      ["a whitespace run before the phrase", `${" ".repeat(BIG)}Must reside in Germany.`],
      ["a long run of 'residents of'", "residents of ".repeat(BIG / 13)],
    ];
    it.each(cases)("%s finishes under 200 ms", (_name, description) => {
      expect(timed(description)).toBeLessThan(200);
    });
    it("a part list above 20 parts holds", () => {
      const r = gate(`${FILLER} Must live in ${Array.from({ length: 30 }, () => "Germany").join(", ")}.`);
      expect(r.status).not.toBe("HARD_REJECT");
    });
  });

  describe("each place-list delimiter and list end matters", () => {
    it.each([
      "Must reside in Germany/Narnia.",
      "Must reside in Germany, Narnia.",
      "Must reside in Germany & Narnia.",
      "Must reside in Germany and Narnia.",
      "Must reside in Germany or Narnia.",
    ])("%s holds because the second place cannot be classified", (sentence) => {
      expect(gate(`${FILLER} ${sentence}`).status).toBe("NEEDS_VERIFICATION");
    });

    it("a home-base place after '/' is not rejected", () => {
      expect(gate(`${FILLER} Must live in Germany/Singapore.`).status).not.toBe("HARD_REJECT");
      expect(gate(`${FILLER} Must live in Germany/Asia.`).status).not.toBe("HARD_REJECT");
    });

    it("a bare 'Asia' contains the home base (the territory table does not know it), also beside an excluding sentence", () => {
      const r = gate(`${FILLER} Must reside in Germany. Alternatively must reside in Asia.`);
      expect(r.status).not.toBe("HARD_REJECT");
    });

    it.each([
      ["for", "Must reside in Germany for tax, legal and payroll reasons."],
      ["to", "Must reside in Germany to support our team, partners and clients."],
      ["because", "Must reside in Germany because of tax, legal and payroll rules."],
      ["with", "Must reside in Germany with a valid permit, a lease and insurance."],
      ["a verb continuation", "Must reside in Germany and have the right to work, a permit and insurance."],
    ])("the list ends at '%s': %s rejects, quoting the sentence", (_end, sentence) => {
      const r = gate(`${FILLER} ${sentence}`);
      expect(r.status).toBe("HARD_REJECT");
      expect(r.evidence_quotes).toEqual([sentence]);
    });
  });

  describe("caps, window and list-end words each matter", () => {
    it("a home base named in the first of two sentences holds even though the second excludes it (unknown home base)", () => {
      const zanzibar = MobilityPreferencesSchema.parse({ employment_home_base: "ZANZIBAR", requires_residency_in_home_base: true });
      const r = evaluateMobilityMatch(
        { workplace_type: "REMOTE", location: "Remote", description: "Must live in Zanzibar. Must live in Germany." },
        zanzibar,
      );
      expect(r.is_hard_reject).toBe(false);
    });

    it("101 distinct explicit sentences hold; 50 of them reject", () => {
      const many = (n: number) => Array.from({ length: n }, (_, i) => `Must reside in Germany for team ${i}.`).join(" ");
      expect(gate(`${FILLER} ${many(101)}`).status).toBe("NEEDS_VERIFICATION");
      expect(gate(`${FILLER} ${many(50)}`).status).toBe("HARD_REJECT");
    });

    it("a place list longer than the 300-character window holds; the same list within it rejects", () => {
      const place = "Germany (including every federal state)";
      const list = (n: number) => `Must reside in ${Array.from({ length: n }, () => place).join(", ")}.`;
      expect(list(9).length).toBeGreaterThan(300);
      expect(list(3).length).toBeLessThan(300);
      expect(gate(`${FILLER} ${list(9)}`).status).toBe("NEEDS_VERIFICATION");
      expect(gate(`${FILLER} ${list(3)}`).status).toBe("HARD_REJECT");
    });

    it("a continuation word after the 300-character window does not end the list: the sentence holds", () => {
      const long = `Must reside in Germany ${"really ".repeat(50)}for tax reasons.`;
      expect(long.indexOf("for tax")).toBeGreaterThan(300);
      expect(gate(`${FILLER} ${long}`).status).toBe("NEEDS_VERIFICATION");
      expect(gate(`${FILLER} Must reside in Germany for tax reasons.`).status).toBe("HARD_REJECT");
    });

    it.each([
      ["who", "Must reside in Germany who accept tax, legal and payroll checks."],
      ["which", "Must reside in Germany which covers tax, legal and payroll."],
      ["so", "Must reside in Germany so tax, legal and payroll stay simple."],
      ["in order", "Must reside in Germany in order that tax, legal and payroll stay simple."],
    ])("the list ends at '%s': %s rejects, quoting the sentence", (_end, sentence) => {
      const r = gate(`${FILLER} ${sentence}`);
      expect(r.status).toBe("HARD_REJECT");
      expect(r.evidence_quotes).toEqual([sentence]);
    });
  });

  describe("a hold by the mobility check does not skip later deterministic rejections", () => {
    const excluding = { ...prefs, watchlist: { excluded_employers: ["Blocked Corp"] } };
    const global = `${FILLER} This role is remote globally. Our team is based in Germany.`;

    it("global opening plus based-in plus an excluded employer is HARD_REJECT with the employer code", () => {
      const r = gate(global, "Remote", { company_name: "Blocked Corp" }, excluding);
      expect(r.status).toBe("HARD_REJECT");
      expect(r.rejection_codes).toEqual(["GATE_EXCLUDED_EMPLOYER"]);
    });

    it("the same posting without the excluded employer is NEEDS_VERIFICATION", () => {
      const r = gate(global, "Remote", { company_name: "Fine Co" }, excluding);
      expect(r.status).toBe("NEEDS_VERIFICATION");
      expect(r.rejection_codes).toContain("NEEDS_VERIFICATION_LOCATION_DETAIL");
    });

    it("based-in alone on a non-global posting plus a compensation below the floor is HARD_REJECT", () => {
      const compensation = CompensationPolicySchema.parse({ target_salary_basis: "GROSS", commercial_min_annual_sgd: 240000, commercial_target_annual_sgd: 250000, disposition_below_floor: "HARD_REJECT" });
      const r = gate(`${FILLER} Our team is based in Germany.`, "Remote", {
        salary_min: null, salary_max: 200000, opportunity_category: "COMMERCIAL", salary_currency: "SGD", salary_period: "ANNUAL", salary_basis: "GROSS", component_type: "BASE_CASH",
      }, { mobility, compensation });
      expect(r.status).toBe("HARD_REJECT");
      expect(r.rejection_codes).toContain("COMPENSATION_BELOW_USER_FLOOR");
    });
  });
});
