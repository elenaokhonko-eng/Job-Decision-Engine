import type { GateResult } from "../services/criteria.js";

/**
 * A rejection quotes the posting (gate-2026-12.1). The evidence of a HARD_REJECT must hold at least one quote that the
 * posting record itself contains: the text, or a quoted fragment inside the evidence line ("... Posting evidence: \"fully on-site\"").
 * A rule that only has the engine's own policy sentence does not reject: the job needs verification, and the sentence is kept
 * in the evidence as what the rule found, not as a quote. Pure: no database, clock or environment.
 */
const squash = (value: string): string => value.toLowerCase().replace(/[\s ]+/g, " ").trim();

function quotedFragments(line: string): string[] {
  const fragments: string[] = [];
  for (const match of line.matchAll(/"([^"]{3,})"/g)) {
    fragments.push(match[1]!);
    // An excerpt is cut with an ellipsis at either end: each stretch between ellipses is a stretch of the posting.
    for (const piece of match[1]!.split(/[…]|\.\.\./)) if (piece.trim().length >= 6) fragments.push(piece);
  }
  return fragments;
}

export function evidenceIsPostingQuote(line: string, corpus: string): boolean {
  // An employer-confirmed fact is evidence from the employer, recorded with its source (confirmedJobFacts.ts), not an engine sentence.
  if (/^User-confirmed \(/.test(line)) return true;
  const haystack = squash(corpus);
  const whole = squash(line);
  if (whole.length >= 3 && haystack.includes(whole)) return true;
  return quotedFragments(line).some((fragment) => haystack.includes(squash(fragment)));
}

const WORK_MODE_CODES = new Set(["UNWORKABLE_LOCATION_MODEL", "GATE_HIGH_OFFICE_DAYS", "GATE_LOCATION_RESTRICTED"]);
const LOCATION_CODES = new Set(["GATE_JOB_LOCATION_MISMATCH"]);

export function enforcePostingQuote<T extends GateResult>(result: T, corpus: string): T {
  if (result.status !== "HARD_REJECT") return result;
  if (result.evidence_quotes.some((line) => evidenceIsPostingQuote(line, corpus))) return result;
  const codes = result.rejection_codes;
  const verificationCodes = codes.some((code) => WORK_MODE_CODES.has(code))
    ? ["GATE_UNKNOWN_WORK_MODE", "NEEDS_VERIFICATION"]
    : codes.some((code) => LOCATION_CODES.has(code))
      ? ["NEEDS_VERIFICATION_LOCATION_DETAIL", "NEEDS_VERIFICATION"]
      : ["NEEDS_VERIFICATION"];
  return {
    ...result,
    passed: false,
    status: "NEEDS_VERIFICATION",
    rejection_code: verificationCodes[0],
    rejection_codes: verificationCodes,
    evidence_quotes: result.evidence_quotes.map((line) => `No posting quote for ${codes.join("+")}; rule result: ${line}`),
  };
}
