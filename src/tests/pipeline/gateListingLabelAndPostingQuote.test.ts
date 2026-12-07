import { describe, it, expect } from "vitest";
import { applyGlobalGates, type GateResult } from "../../services/criteria.js";
import { loadWorkabilityPolicy } from "../../pipeline/workabilityPolicy.js";
import { enforcePostingQuote, evidenceIsPostingQuote } from "../../pipeline/postingQuoteRule.js";
import { isRoutableWorkabilityVerification } from "../../pipeline/verificationRouting.js";
import { extractWorkModeFromText } from "../../services/workModeEnrichment.js";

// Invented text only. Each test is one shape from the copy rehearsal of 2026-12-06.
const BASE =
  "Build and operate machine learning platform services in Python. Responsibilities include model evaluation, data pipelines and reviews. Requirements: five years of engineering experience. Full-time permanent role.";
const policy = loadWorkabilityPolicy();

function gate(over: Record<string, unknown>, text = BASE): GateResult {
  return applyGlobalGates(
    {
      id: "job-x",
      title: "Machine Learning Engineer",
      company_name: "Example Co",
      location: "Singapore",
      workplace_type: "UNKNOWN",
      employment_type: "PERMANENT",
      raw_description: text,
      ...over,
    } as never,
    policy,
  );
}

describe("gate-2026-12.1: listing label is not evidence, rejections quote the posting", () => {
  it("(a) label On-site with silent posting text needs verification and names the label", () => {
    const r = gate({ location: "Singapore (On-site)", workplace_type: "ONSITE" });
    expect(r.status).toBe("NEEDS_VERIFICATION");
    expect(r.rejection_codes).toContain("GATE_UNKNOWN_WORK_MODE");
    expect(r.rejection_codes).not.toContain("UNWORKABLE_LOCATION_MODEL");
    expect(r.evidence_quotes.join("\n").toLowerCase()).toMatch(/on-?site/);
    expect(r.evidence_quotes.join("\n").toLowerCase()).toContain("does not state a work mode");
  });

  it("(b) null office days never produce GATE_HIGH_OFFICE_DAYS", () => {
    const r = gate({ location: "Singapore (On-site)", workplace_type: "ONSITE", office_days_min: null, office_days_max: null });
    expect(r.rejection_codes).not.toContain("GATE_HIGH_OFFICE_DAYS");
    expect(r.status).toBe("NEEDS_VERIFICATION");
    expect(r.workability_facts.office_days_min).toBeNull();
    expect(r.workability_facts.office_days_max).toBeNull();
  });

  it("(b) on-site text without a day count: no label stores 5 days (every working day); an ONSITE label stores no days; both quote the posting", () => {
    const sentence = "This position is fully on-site at our office.";
    const text = `${BASE} ${sentence}`;
    // Text states on-site, no label: the rule stores every working day (5), which is what the statement says.
    const fromText = gate({ workplace_type: "UNKNOWN" }, text);
    expect(fromText.status).toBe("HARD_REJECT");
    expect(fromText.workability_facts.office_days_min).toBe(5);
    expect(fromText.workability_facts.office_days_max).toBe(5);
    expect(fromText.evidence_quotes.some((q) => evidenceIsPostingQuote(q, text))).toBe(true);
    // Structured ONSITE label plus the same text: the work-mode branch rejects and stores no day count (null), only the mode.
    const withLabel = gate({ workplace_type: "ONSITE" }, text);
    expect(withLabel.status).toBe("HARD_REJECT");
    expect(withLabel.workability_facts.office_days_min).toBeNull();
    expect(withLabel.workability_facts.workplace_type).toBe("ONSITE");
    expect(withLabel.evidence_quotes.some((q) => evidenceIsPostingQuote(q, text))).toBe(true);
  });

  it("(c) a work mode that only the policy excludes (remote label, silent text) goes through applyGlobalGates to NEEDS_VERIFICATION", () => {
    const hybridOnly = { ...policy, allowedWorkModes: ["HYBRID" as const] };
    const r = applyGlobalGates(
      { id: "job-x", title: "Machine Learning Engineer", company_name: "Example Co", location: "Singapore", workplace_type: "REMOTE", employment_type: "PERMANENT", raw_description: BASE } as never,
      hybridOnly,
    );
    expect(r.status).toBe("NEEDS_VERIFICATION");
    expect(r.rejection_codes).toContain("GATE_UNKNOWN_WORK_MODE");
    expect(r.workability_facts.office_days_min).toBeNull();
  });

  it("(c) a rule result holding only a policy sentence never HARD_REJECTs", () => {
    const result = {
      passed: false,
      status: "HARD_REJECT",
      rejection_code: "UNWORKABLE_LOCATION_MODEL",
      rejection_codes: ["UNWORKABLE_LOCATION_MODEL", "GATE_HIGH_OFFICE_DAYS"],
      evidence_quotes: ["Office attendance is above the allowed limit for this profile."],
      workability_facts: {},
    } as unknown as GateResult;
    const out = enforcePostingQuote(result, BASE);
    expect(out.status).toBe("NEEDS_VERIFICATION");
    expect(out.rejection_codes).toEqual(["GATE_UNKNOWN_WORK_MODE", "NEEDS_VERIFICATION"]);
    expect(out.evidence_quotes[0]).toContain("No posting quote");
    // The downgrade resets every stated fact the rule set, as criteria.ts does in its own downgrade branches.
    const withFacts = enforcePostingQuote(
      {
        ...result,
        workability_facts: { office_days_min: 4, office_days_max: 4, travel_pct_max: 30, employment_type: "PERMANENT", location_restriction: "Berlin", attendance_basis: "EMPLOYER_STATED", workplace_type: "ONSITE" },
      } as unknown as GateResult,
      BASE,
    );
    expect(withFacts.workability_facts).toMatchObject({
      office_days_min: null,
      office_days_max: null,
      travel_pct_max: null,
      location_restriction: null,
      attendance_basis: "UNKNOWN",
      workplace_type: null,
      employment_type: "PERMANENT",
    });
    const location = enforcePostingQuote(
      { ...result, rejection_code: "GATE_JOB_LOCATION_MISMATCH", rejection_codes: ["GATE_JOB_LOCATION_MISMATCH"] } as GateResult,
      BASE,
    );
    expect(location.status).toBe("NEEDS_VERIFICATION");
    expect(location.rejection_codes).toContain("NEEDS_VERIFICATION_LOCATION_DETAIL");
  });

  it.each([
    ["GATE_LOCATION_RESTRICTED", ["NEEDS_VERIFICATION_LOCATION_DETAIL", "NEEDS_VERIFICATION"]],
    ["GATE_JOB_LOCATION_MISMATCH", ["NEEDS_VERIFICATION_LOCATION_DETAIL", "NEEDS_VERIFICATION"]],
    ["GATE_TRAVEL_ABOVE_LIMIT", ["NEEDS_VERIFICATION_TRAVEL", "NEEDS_VERIFICATION"]],
    ["GATE_REMOTE_TERRITORY_RESTRICTED", ["NEEDS_VERIFICATION_HIRING_TERRITORY", "NEEDS_VERIFICATION"]],
    ["GATE_HIGH_OFFICE_DAYS", ["GATE_UNKNOWN_WORK_MODE", "NEEDS_VERIFICATION"]],
    ["UNWORKABLE_LOCATION_MODEL", ["GATE_UNKNOWN_WORK_MODE", "NEEDS_VERIFICATION"]],
  ])("an unquoted %s downgrades to a routable verification code", (code, expected) => {
    const out = enforcePostingQuote(
      { passed: false, status: "HARD_REJECT", rejection_code: code, rejection_codes: [code], evidence_quotes: ["Engine sentence only."], workability_facts: {} } as unknown as GateResult,
      BASE,
    );
    expect(out.rejection_codes).toEqual(expected);
    expect(isRoutableWorkabilityVerification("NEEDS_VERIFICATION", out.rejection_codes)).toBe(true);
  });

  it.each(["GATE_ON_CALL_REQUIRED", "GATE_OUT_OF_SCOPE_DOMAIN", "GATE_CONTRACT_ROLE"])(
    "an unquoted %s has no routable code and stays plain NEEDS_VERIFICATION (parked)",
    (code) => {
      const out = enforcePostingQuote(
        { passed: false, status: "HARD_REJECT", rejection_code: code, rejection_codes: [code], evidence_quotes: ["Engine sentence only."], workability_facts: {} } as unknown as GateResult,
        BASE,
      );
      expect(out.status).toBe("NEEDS_VERIFICATION");
      expect(out.rejection_codes).toEqual(["NEEDS_VERIFICATION"]);
      expect(isRoutableWorkabilityVerification("NEEDS_VERIFICATION", out.rejection_codes)).toBe(false);
    },
  );

  it("a mix of a mapped and an unmapped code stays parked", () => {
    const out = enforcePostingQuote(
      { passed: false, status: "HARD_REJECT", rejection_code: "GATE_TRAVEL_ABOVE_LIMIT", rejection_codes: ["GATE_TRAVEL_ABOVE_LIMIT", "GATE_ON_CALL_REQUIRED"], evidence_quotes: ["Engine sentence."], workability_facts: {} } as unknown as GateResult,
      BASE,
    );
    expect(out.rejection_codes).toEqual(["NEEDS_VERIFICATION"]);
  });

  it("(c) a rejection that carries a posting quote is left alone", () => {
    const result = {
      passed: false,
      status: "HARD_REJECT",
      rejection_code: "GATE_ON_CALL_REQUIRED",
      rejection_codes: ["GATE_ON_CALL_REQUIRED"],
      evidence_quotes: ['Posting evidence: "model evaluation, data pipelines"'],
      workability_facts: {},
    } as unknown as GateResult;
    expect(enforcePostingQuote(result, BASE)).toBe(result);
    expect(evidenceIsPostingQuote("Policy sentence only.", BASE)).toBe(false);
  });

  it("(d) hybrid with 4 stated office days is HYBRID with 4 days and rejects only for office days, quoting the text", () => {
    const sentence = "This is a hybrid role with 4 days in the office each week.";
    const mode = extractWorkModeFromText(`${BASE} ${sentence}`);
    expect(mode.workplace_type).toBe("HYBRID");
    expect(mode.office_days_min).toBe(4);
    const r = gate({ workplace_type: "HYBRID", office_days_min: 4, office_days_max: 4 }, `${BASE} ${sentence}`);
    expect(r.status).toBe("HARD_REJECT");
    expect(r.rejection_codes).toContain("GATE_HIGH_OFFICE_DAYS");
    expect(r.rejection_codes).not.toContain("UNWORKABLE_LOCATION_MODEL");
    expect(r.workability_facts.workplace_type).toBe("HYBRID");
    expect(r.workability_facts.office_days_min).toBe(4);
    expect(r.evidence_quotes.some((q) => q.includes("4 days in the office"))).toBe(true);
  });

  it("(e) remote globally with Singapore-based hires passes the location rule despite a US listing location", () => {
    const text = `${BASE} Location: Remote globally. We hire people based in Singapore and employ them locally.`;
    const r = gate({ location: "United States (Remote)", workplace_type: "REMOTE" }, text);
    expect(r.rejection_codes).not.toContain("GATE_JOB_LOCATION_MISMATCH");
    expect(r.status).toBe("PASS");
  });

  it("(f) explicit on-site text still rejects with a quote from the text", () => {
    const sentence = "This position is fully on-site at our office.";
    const r = gate({ workplace_type: "ONSITE" }, `${BASE} ${sentence}`);
    expect(r.status).toBe("HARD_REJECT");
    expect(r.evidence_quotes.some((q) => q.toLowerCase().includes("fully on-site"))).toBe(true);
    expect(r.rejection_codes).toContain("GATE_HIGH_OFFICE_DAYS");
    expect(r.rejection_codes).toContain("UNWORKABLE_LOCATION_MODEL");
    expect(r.evidence_quotes.some((q) => evidenceIsPostingQuote(q, `${BASE} ${sentence}`))).toBe(true);
  });

  it.each([
    ["4 office days", " You will work 4 days in the office each week.", "UNKNOWN", "GATE_HIGH_OFFICE_DAYS"],
    ["travel 30%", " Travel of up to 30% of the time is required.", "REMOTE", "GATE_TRAVEL_ABOVE_LIMIT"],
    ["travel 25%", " The role involves 25% travel.", "REMOTE", "GATE_TRAVEL_ABOVE_LIMIT"],
    ["on-call", " You will be part of a 24/7 on-call rotation.", "REMOTE", "GATE_ON_CALL_REQUIRED"],
    ["pure governance", " This role has zero technical work and chairs vendor steering committees.", "REMOTE", "GATE_PURE_GOVERNANCE_ZERO_BUILD"],
  ])("(g) approved policy still rejects: %s", (_name, extra, wp, code) => {
    const r = gate({ workplace_type: wp }, BASE + extra);
    expect(r.status).toBe("HARD_REJECT");
    expect(r.rejection_codes).toContain(code);
    expect(r.evidence_quotes.some((q) => evidenceIsPostingQuote(q, BASE + extra))).toBe(true);
  });

  it("(g) governance keyword only in the title: the rejection quotes the title, which is posting text", () => {
    const title = "Chair of Vendor Steering Committees";
    const r = gate({ title, workplace_type: "REMOTE" });
    const corpus = `${title}
${BASE}`;
    expect(r.status).toBe("HARD_REJECT");
    expect(r.rejection_codes).toContain("GATE_PURE_GOVERNANCE_ZERO_BUILD");
    expect(r.evidence_quotes.some((q) => evidenceIsPostingQuote(q, corpus))).toBe(true);
    expect(enforcePostingQuote(r, corpus).status).toBe("HARD_REJECT");
  });

  it("(15) a label-only text with an unrelated phrase is not a HARD_REJECT after enforcePostingQuote", () => {
    const text = `${BASE} Colleagues value working together in person.`;
    const r = gate({ location: "Singapore (On-site)", workplace_type: "ONSITE" }, text);
    expect(enforcePostingQuote(r, text).status).not.toBe("HARD_REJECT");
    expect(enforcePostingQuote(r, text).status).toBe("NEEDS_VERIFICATION");
  });

  it.each([
    ["spelled out", " You will be in the office four days each week.", "four days"],
    ["digit read", " You will work 4 days in the office each week.", "4 days in the office"],
    ["spelled out, in the office", " The team works four days in the office.", "four days in the office"],
  ])("(16) an office-day rejection from a %s count keeps a raw posting quote", (_name, extra, raw) => {
    const text = BASE + extra;
    const r = gate({ workplace_type: "UNKNOWN" }, text);
    expect(r.status).toBe("HARD_REJECT");
    expect(r.rejection_codes).toContain("GATE_HIGH_OFFICE_DAYS");
    expect(r.evidence_quotes.some((q) => q.includes(raw))).toBe(true);
    expect(r.evidence_quotes.some((q) => evidenceIsPostingQuote(q, text))).toBe(true);
  });
});

describe("posting quote rule: what counts as a quote", () => {
  const posting = `${BASE} Remote globally. You report to the head of platform.`;

  it("a quoted fragment that is not in the posting does not count; the fabricated rejection becomes NEEDS_VERIFICATION", () => {
    const line = 'Posting evidence: "must be on-site five days"';
    expect(evidenceIsPostingQuote(line, posting)).toBe(false);
    const out = enforcePostingQuote(
      { passed: false, status: "HARD_REJECT", rejection_code: "GATE_HIGH_OFFICE_DAYS", rejection_codes: ["GATE_HIGH_OFFICE_DAYS"], evidence_quotes: [line], workability_facts: {} } as unknown as GateResult,
      posting,
    );
    expect(out.status).toBe("NEEDS_VERIFICATION");
    expect(out.rejection_codes).toContain("GATE_UNKNOWN_WORK_MODE");
  });

  it("an ellipsis excerpt counts only when every stretch of 6+ characters is in the posting", () => {
    expect(evidenceIsPostingQuote('Posting evidence: "machine learning platform…data pipelines"', posting)).toBe(true);
    // Only the first stretch is real: the invented tail makes the excerpt a fabrication.
    expect(evidenceIsPostingQuote('Posting evidence: "machine learning platform…invented trailing text"', posting)).toBe(false);
    // Stretches under 6 characters are ignored, so "a…b" holds no quote at all.
    expect(evidenceIsPostingQuote('Posting evidence: "a…b"', "a then b")).toBe(false);
    // An excerpt cut mid-word at its ellipsis edge still matches.
    expect(evidenceIsPostingQuote('Posting evidence: "…ine learning platform…"', posting)).toBe(true);
  });

  it("a fragment shorter than 6 characters does not count, even when it is in the posting", () => {
    expect(evidenceIsPostingQuote('Posting evidence: "the"', posting)).toBe(false);
    expect(evidenceIsPostingQuote('Posting evidence: "US"', "Open to US residents only")).toBe(false);
    expect(evidenceIsPostingQuote("remote", "Remote globally")).toBe(true);
    expect(evidenceIsPostingQuote("remot", "Remote globally")).toBe(false);
  });

  it("a fragment that is only inside another word does not count (word boundaries)", () => {
    expect(evidenceIsPostingQuote('Posting evidence: "platform"', "The platformer team")).toBe(false);
    expect(evidenceIsPostingQuote('Posting evidence: "platform"', "The platform team")).toBe(true);
  });

  it("a whitespace-only fragment does not count", () => {
    expect(evidenceIsPostingQuote('Policy says X: "   "', posting)).toBe(false);
    expect(evidenceIsPostingQuote('Policy says X: "      "', "a      b")).toBe(false);
    expect(evidenceIsPostingQuote("      ", posting)).toBe(false);
  });

  it("an evidence line that is itself verbatim posting text (such as 'full-time') counts: same floor and boundary rule", () => {
    expect(evidenceIsPostingQuote("Full-time", posting)).toBe(true);
    expect(evidenceIsPostingQuote("Full-tim", posting)).toBe(false);
  });

  it("any-quote rule: one real quote and one fabricated quote in the evidence keep the rejection", () => {
    const mixed = 'Posting evidence: "must be on-site five days" and "model evaluation, data pipelines"';
    expect(evidenceIsPostingQuote(mixed, posting)).toBe(true);
    // The rule applies to the evidence as a whole too: a second line with a real quote keeps the result.
    const result = {
      passed: false, status: "HARD_REJECT", rejection_code: "GATE_HIGH_OFFICE_DAYS", rejection_codes: ["GATE_HIGH_OFFICE_DAYS"],
      evidence_quotes: ['Posting evidence: "must be on-site five days"', 'Posting evidence: "model evaluation, data pipelines"'], workability_facts: {},
    } as unknown as GateResult;
    expect(enforcePostingQuote(result, posting).status).toBe("HARD_REJECT");
  });

  it("a recorded user confirmation counts only as the exact line the caller passes, of any source type", () => {
    const line = "User-confirmed (source: other): work mode is on-site only";
    expect(evidenceIsPostingQuote(line, posting)).toBe(false);
    expect(evidenceIsPostingQuote(line, posting, [line])).toBe(true);
    expect(evidenceIsPostingQuote("User-confirmed (source: made up): work mode is on-site only", posting, [line])).toBe(false);
  });
});
