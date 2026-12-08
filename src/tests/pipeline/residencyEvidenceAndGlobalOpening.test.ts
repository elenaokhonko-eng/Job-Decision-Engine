import { describe, it, expect } from "vitest";
import { applyPersistedRequirementGates } from "../../pipeline/hardGate.js";
import { evaluateMobilityMatch, MOBILITY_QUOTE_MAX_LENGTH } from "../../policy/stage3PolicyEngine.js";
import { MobilityPreferencesSchema } from "../../policy/stage3Contracts.js";
import { evidenceIsPostingQuote } from "../../pipeline/postingQuoteRule.js";
import { isRoutableWorkabilityVerification } from "../../pipeline/verificationRouting.js";
import { GATE_VERSION } from "../../contracts/version.js";

// Invented text only (gate-2026-12.2).
const mobility = MobilityPreferencesSchema.parse({ employment_home_base: "SINGAPORE", requires_residency_in_home_base: true });
const prefs = { mobility } as never;
const FILLER = "Build data pipelines and evaluation tooling for an analytics platform.";

function gate(description: string, location = "Remote") {
  return applyPersistedRequirementGates(
    { title: "Data Engineer", company_name: "Example Co", location, workplace_type: "FULLY_REMOTE", description },
    [],
    undefined,
    null,
    prefs,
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
});
