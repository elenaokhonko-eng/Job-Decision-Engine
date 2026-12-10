import { describe, it, expect } from "vitest";
import { evaluateHardGatesForJob, remoteTerritoryScopeForPolicy } from "../../pipeline/hardGate.js";
import { loadWorkabilityPolicy } from "../../pipeline/workabilityPolicy.js";
import { evidenceIsPostingQuote } from "../../pipeline/postingQuoteRule.js";
import { compensationEvidence, narrowRejectEvidence, NON_POSTING_BASIS_PREFIX } from "../../pipeline/gateEvidenceQuote.js";
import { MOBILITY_QUOTE_MAX_LENGTH } from "../../policy/stage3PolicyEngine.js";
import { GATE_VERSION } from "../../contracts/version.js";
import type { GateResult } from "../../services/criteria.js";
import { GATE_QUOTE_FIXTURES, type GateQuoteFixture } from "../fixtures/gateQuoteFixtures.js";

// Invented text only (gate-2026-12.3).
const policy = loadWorkabilityPolicy();

function run(fixture: GateQuoteFixture) {
  return evaluateHardGatesForJob({
    job: fixture.job as never,
    requirements: [...(fixture.requirements ?? [])],
    profileFacts: [],
    policy,
    stage3Preferences: (fixture.stage3Preferences ?? {}) as never,
    territoryScope: remoteTerritoryScopeForPolicy(policy),
  });
}

const FIELD_LINE = /^(Job title|Employer name|Job location)(?: \([^)]*\))?: "(.+)"$/;
const LISTED_COMPENSATION = /^Listed compensation: "(.+)"$/;
const SENTENCE_BREAK = /(?<=[.!?])\s+|[\r\n]+/;

describe("gate-2026-12.3: every hard rejection stores its own one-sentence posting quote", () => {
  it("is the current gate version", () => {
    expect(GATE_VERSION).toBe("gate-2026-12.3");
  });

  describe("the decision is unchanged", () => {
    // `expected` is what the gate decided before gate-2026-12.3 (the same fixtures run on origin/main at 0405c98d give the same status, codes and facts).
    for (const fixture of GATE_QUOTE_FIXTURES) {
      it(`${fixture.name}: ${fixture.expected.status} ${fixture.expected.codes.join("+")}`, () => {
        const result = run(fixture);
        expect(result.status).toBe(fixture.expected.status);
        expect(result.rejection_codes).toEqual(fixture.expected.codes);
      });
    }
  });

  describe("the evidence is the one posting sentence that triggered each rejection", () => {
    for (const fixture of GATE_QUOTE_FIXTURES.filter((entry) => entry.expected.status === "HARD_REJECT")) {
      it(fixture.name, () => {
        const result = run(fixture);
        const posting = [fixture.job.description, ...(fixture.requirements ?? []).map((requirement) => requirement.quote_text ?? "")].join("\n");
        expect(result.evidence_quotes.length).toBeGreaterThan(0);
        if (fixture.evidence) expect(result.evidence_quotes).toEqual(fixture.evidence);
        if (fixture.trigger) {
          for (const line of result.evidence_quotes) expect(line).toContain(fixture.trigger);
        }
        for (const line of result.evidence_quotes) {
          expect(line.length).toBeLessThanOrEqual(MOBILITY_QUOTE_MAX_LENGTH + 40); // field lines add their label
          expect(line).not.toBe(fixture.job.description);
          expect(line.startsWith(NON_POSTING_BASIS_PREFIX)).toBe(false);
          const field = FIELD_LINE.exec(line);
          const listed = LISTED_COMPENSATION.exec(line);
          if (field) {
            const label = field[1] as string;
            const value = field[2] as string;
            const source = label === "Job title" ? fixture.job.title : label === "Employer name" ? fixture.job.company_name : fixture.job.location;
            expect(value).toBe(source); // the field, verbatim, original case
          } else if (listed) {
            expect(fixture.job.compensation_raw).toBe(listed[1]);
          } else {
            expect(line.length).toBeLessThanOrEqual(MOBILITY_QUOTE_MAX_LENGTH);
            expect(posting).toContain(line); // verbatim, original case
            expect(line.split(SENTENCE_BREAK).filter(Boolean)).toHaveLength(1); // one sentence
            expect(evidenceIsPostingQuote(line, posting)).toBe(true);
          }
        }
      });
    }

    it("a sentence longer than 300 characters is a verbatim window that holds the trigger", () => {
      const fixture = GATE_QUOTE_FIXTURES.find((entry) => entry.name.startsWith("a very long sentence")) as GateQuoteFixture;
      const [line] = run(fixture).evidence_quotes;
      expect(line).toBeDefined();
      expect((line as string).length).toBeLessThanOrEqual(MOBILITY_QUOTE_MAX_LENGTH);
      expect(fixture.job.description).toContain(line as string);
      expect(line).toContain("regular on-call rotation");
    });

    it("the evidence of a multi-code rejection keeps one trigger line, not one line per code", () => {
      const fixture = GATE_QUOTE_FIXTURES.find((entry) => entry.name === "non-target title family (title line)") as GateQuoteFixture;
      const result = run(fixture);
      expect(result.rejection_codes).toHaveLength(2);
      expect(result.evidence_quotes).toHaveLength(1);
    });

    it("a rule that produced the same trigger twice (a label and a stored quote) stores it once", () => {
      const fixture = GATE_QUOTE_FIXTURES.find((entry) => entry.name === "travel share in a persisted requirement's structured value") as GateQuoteFixture;
      const result = run(fixture);
      expect(result.evidence_quotes).toEqual(["Expect roughly 45% travel."]);
      expect(result.evidence_quotes.join(" ")).not.toMatch(/Travel above/);
    });
  });
});

describe("narrowRejectEvidence", () => {
  const description = "We build data tools. The role needs up to 40% travel to customer sites. Benefits are generous.";
  const context = { title: "Data Engineer", company: "Example Analytics", locations: ["Singapore"], description, hints: "" };
  const reject = (evidence: string[], codes = ["GATE_TRAVEL_ABOVE_LIMIT"]): GateResult => ({
    passed: false,
    status: "HARD_REJECT",
    rejection_code: codes[0],
    rejection_codes: codes,
    evidence_quotes: evidence,
    workability_facts: { office_days_min: null, office_days_max: null, travel_pct_max: 40, employment_type: "UNKNOWN", location_restriction: null },
  });

  it("keeps the status, the codes and the facts", () => {
    const input = reject(["Travel above 20%: the posting states up to 40%", "up to 40% travel"]);
    const output = narrowRejectEvidence(input, context);
    expect(output.status).toBe(input.status);
    expect(output.rejection_codes).toEqual(input.rejection_codes);
    expect(output.workability_facts).toEqual(input.workability_facts);
    expect(output.evidence_quotes).toEqual(["The role needs up to 40% travel to customer sites."]);
  });

  it("is idempotent", () => {
    const once = narrowRejectEvidence(reject(["up to 40% travel"]), context);
    expect(narrowRejectEvidence(once, context)).toEqual(once);
  });

  it("marks a line the rule generated when the result has no posting line", () => {
    const output = narrowRejectEvidence(reject(["Travel above 20%: the posting states up to 40%"]), context);
    expect(output.evidence_quotes).toEqual([`${NON_POSTING_BASIS_PREFIX}Travel above 20%: the posting states up to 40%`]);
  });

  it("leaves a result that is not a rejection alone", () => {
    const verification: GateResult = { ...reject(["a policy sentence"]), status: "NEEDS_VERIFICATION", passed: false };
    expect(narrowRejectEvidence(verification, context)).toBe(verification);
  });

  it("keeps a line the caller says to keep", () => {
    const kept = "User-confirmed (source: other): travel is 40%";
    expect(narrowRejectEvidence(reject([kept, "up to 40% travel"]), { ...context, keepLines: [kept] }).evidence_quotes).toEqual([kept, "The role needs up to 40% travel to customer sites."]);
  });
});

describe("evidence invariants", () => {
  it("a rejection never ends with empty evidence: the rule's own lines stay when narrowing yields none", () => {
    const input: GateResult = {
      passed: false, status: "HARD_REJECT", rejection_code: "GATE_EXCLUDED_EMPLOYER", rejection_codes: ["GATE_EXCLUDED_EMPLOYER"],
      evidence_quotes: ["whole description"],
      workability_facts: { office_days_min: null, office_days_max: null, travel_pct_max: null, employment_type: "UNKNOWN", location_restriction: null },
    };
    const output = narrowRejectEvidence(input, { title: "T", company: "C", locations: [], description: "", hints: "", replacements: new Map([["whole description", []]]) });
    expect(output.evidence_quotes).toEqual(["whole description"]);
  });

  it("a 5,000-word rule line does not throw and the rejection keeps evidence", () => {
    const line = `Explicit restriction: ${"word ".repeat(5000)}end`;
    const input: GateResult = {
      passed: false, status: "HARD_REJECT", rejection_code: "GATE_ON_CALL_REQUIRED", rejection_codes: ["GATE_ON_CALL_REQUIRED"],
      evidence_quotes: [line],
      workability_facts: { office_days_min: null, office_days_max: null, travel_pct_max: null, employment_type: "UNKNOWN", location_restriction: null },
    };
    const output = narrowRejectEvidence(input, { title: "T", company: "C", locations: [], description: "word ".repeat(6000), hints: "" });
    expect(output.status).toBe("HARD_REJECT");
    expect(output.evidence_quotes.length).toBeGreaterThan(0);
  });

  it("splits a 200 KB hostile posting of unterminated tags in linear time", () => {
    const hostile = `${"<p ".repeat(70_000)}You will join a regular on-call rotation for production incidents.${"<li ".repeat(1000)}`;
    const input: GateResult = {
      passed: false, status: "HARD_REJECT", rejection_code: "GATE_ON_CALL_REQUIRED", rejection_codes: ["GATE_ON_CALL_REQUIRED"],
      evidence_quotes: ['"…join a regular on-call rotation for production incidents.…"'],
      workability_facts: { office_days_min: null, office_days_max: null, travel_pct_max: null, employment_type: "UNKNOWN", location_restriction: null },
    };
    const started = Date.now();
    const output = narrowRejectEvidence(input, { title: "T", company: "C", locations: [], description: hostile, hints: "" });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(output.status).toBe("HARD_REJECT");
    expect(output.evidence_quotes.length).toBeGreaterThan(0);
  });
});

describe("compensationEvidence", () => {
  it("quotes the sentence that states the amounts when the listing text is not in the posting", () => {
    const description = "We serve 5,000 users every day. Monthly pay is between 5,000 and 6,000 SGD. Apply today.";
    expect(compensationEvidence({ description, compensationRaw: "S$5k-6k pm", amounts: [5000, 6000], ruleEvidence: "below floor" }))
      .toEqual(["Monthly pay is between 5,000 and 6,000 SGD."]);
  });

  it("does not pick a sentence with the number but no pay wording", () => {
    const description = "We serve 5,000 users every day. Apply today.";
    expect(compensationEvidence({ description, compensationRaw: "S$5k-6k pm", amounts: [5000, 6000], ruleEvidence: "below floor" }))
      .toEqual(['Listed compensation: "S$5k-6k pm"']);
  });

  it("is a marked basis when neither the posting nor the listing states the pay", () => {
    expect(compensationEvidence({ description: "Apply today.", compensationRaw: null, amounts: [5000], ruleEvidence: "below floor" }))
      .toEqual([`${NON_POSTING_BASIS_PREFIX}below floor`]);
  });
});
