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

describe("gate-2026-12.2: a residency rejection quotes its one sentence", () => {
  it("is the current gate version", () => {
    expect(GATE_VERSION).toBe("gate-2026-12.2");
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
