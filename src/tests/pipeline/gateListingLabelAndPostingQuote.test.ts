import { describe, it, expect } from "vitest";
import { applyGlobalGates, type GateResult } from "../../services/criteria.js";
import { loadWorkabilityPolicy } from "../../pipeline/workabilityPolicy.js";
import { enforcePostingQuote, evidenceIsPostingQuote } from "../../pipeline/postingQuoteRule.js";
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
    expect(r.status).not.toBe("HARD_REJECT");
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
    const location = enforcePostingQuote(
      { ...result, rejection_code: "GATE_JOB_LOCATION_MISMATCH", rejection_codes: ["GATE_JOB_LOCATION_MISMATCH"] } as GateResult,
      BASE,
    );
    expect(location.status).toBe("NEEDS_VERIFICATION");
    expect(location.rejection_codes).toContain("NEEDS_VERIFICATION_LOCATION_DETAIL");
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
    expect(r.evidence_quotes.some((q) => q.includes("4 days in the office"))).toBe(true);
  });

  it("(e) remote globally with Singapore-based hires passes the location rule despite a US listing location", () => {
    const text = `${BASE} Location: Remote globally. We hire people based in Singapore and employ them locally.`;
    const r = gate({ location: "United States (Remote)", workplace_type: "REMOTE" }, text);
    expect(r.rejection_codes).not.toContain("GATE_JOB_LOCATION_MISMATCH");
    expect(r.status).not.toBe("HARD_REJECT");
  });

  it("(f) explicit on-site text still rejects with a quote from the text", () => {
    const sentence = "This position is fully on-site at our office.";
    const r = gate({ workplace_type: "ONSITE" }, `${BASE} ${sentence}`);
    expect(r.status).toBe("HARD_REJECT");
    expect(r.evidence_quotes.some((q) => q.toLowerCase().includes("fully on-site"))).toBe(true);
  });

  it.each([
    ["4 office days", " You will work 4 days in the office each week.", "UNKNOWN", "GATE_HIGH_OFFICE_DAYS"],
    ["travel 30%", " Travel of up to 30% of the time is required.", "REMOTE", "GATE_TRAVEL_ABOVE_LIMIT"],
    ["travel 25%", " The role involves 25% travel.", "REMOTE", "GATE_TRAVEL_ABOVE_LIMIT"],
    ["on-call", " You will be part of a 24/7 on-call rotation.", "REMOTE", "GATE_ON_CALL_REQUIRED"],
  ])("(g) approved policy still rejects: %s", (_name, extra, wp, code) => {
    const r = gate({ workplace_type: wp }, BASE + extra);
    expect(r.status).toBe("HARD_REJECT");
    expect(r.rejection_codes).toContain(code);
    expect(r.evidence_quotes.some((q) => evidenceIsPostingQuote(q, BASE + extra))).toBe(true);
  });
});
