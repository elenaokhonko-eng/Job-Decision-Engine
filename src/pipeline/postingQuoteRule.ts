import type { GateResult } from "../services/criteria.js";

/**
 * A rejection quotes the posting (gate-2026-12.1). The evidence of a HARD_REJECT must hold at least one quote that the
 * posting record itself contains: the text, or a quoted fragment inside the evidence line ("... Posting evidence: \"fully on-site\"").
 * A rule that only has the engine's own policy sentence does not reject: the job needs verification, and the sentence is kept
 * in the evidence as what the rule found, not as a quote. Pure: no database, clock or environment.
 *
 * What counts as a quote:
 * - the fragment, squashed (case, whitespace), is at least MIN_QUOTE_LENGTH characters, and
 * - it occurs in the posting at word boundaries (not inside a longer word).
 * A line counts when ANY of its qualifying fragments is in the posting (the any-quote rule). A quoted excerpt that is cut with an
 * ellipsis counts only when every stretch of 6 or more characters between the ellipses is in the posting (the side of a stretch that meets an ellipsis may sit inside a word). A line that is itself
 * verbatim posting text (for example a one-word-pair such as "Full-time") is a quote by the same floor and boundary rule.
 * A recorded user confirmation is the one other accepted source: the caller passes the exact evidence lines of the confirmed facts it
 * applied (confirmedJobFacts.ts builds them from the fixed source labels), of any source type including OTHER.
 */
export const MIN_QUOTE_LENGTH = 6;

const squash = (value: string): string => value.toLowerCase().replace(/[\s ]+/g, " ").trim();
const isWordChar = (char: string | undefined): boolean => char !== undefined && /[\p{L}\p{N}]/u.test(char);

function containsAtWordBoundaries(haystack: string, needle: string, cutStart = false, cutEnd = false): boolean {
  if (needle.length < MIN_QUOTE_LENGTH) return false;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) return false;
    const before = at === 0 ? undefined : haystack[at - 1];
    const after = haystack[at + needle.length];
    // A needle that starts or ends with a non-word character (a quote mark, a dash) has its boundary built in on that side.
    const startsClean = cutStart || !isWordChar(needle[0]) || !isWordChar(before);
    const endsClean = cutEnd || !isWordChar(needle[needle.length - 1]) || !isWordChar(after);
    if (startsClean && endsClean) return true;
    from = at + 1;
  }
}

/** Each quoted string of the line; an ellipsis-cut excerpt is one entry holding its stretches. */
function quotedExcerpts(line: string): string[][] {
  const excerpts: string[][] = [];
  for (const match of line.matchAll(/"([^"]{3,})"/g)) {
    excerpts.push(match[1]!.split(/…|\.\.\./));
  }
  return excerpts;
}

export function evidenceIsPostingQuote(line: string, corpus: string, confirmedEvidenceLines: readonly string[] = []): boolean {
  if (confirmedEvidenceLines.includes(line)) return true;
  const haystack = squash(corpus);
  if (containsAtWordBoundaries(haystack, squash(line))) return true;
  return quotedExcerpts(line).some((stretches) => {
    // An excerpt is cut anywhere, so the side of a stretch that meets an ellipsis may sit inside a word; the other side may not.
    const substantial = stretches
      .map((stretch, index) => ({ text: squash(stretch), cutStart: index > 0, cutEnd: index < stretches.length - 1 }))
      .filter((stretch) => stretch.text.length >= MIN_QUOTE_LENGTH);
    return substantial.length > 0 && substantial.every((s) => containsAtWordBoundaries(haystack, s.text, s.cutStart, s.cutEnd));
  });
}

/**
 * Routable verification code per reject code (verificationRouting.ts). Every reject code of a result must be mapped for the
 * downgraded result to be routable; a result with an unmapped code stays the plain NEEDS_VERIFICATION (parked, see
 * docs/data-contracts.md gate-2026-12.1) because no existing routable code describes the open fact.
 */
const VERIFICATION_CODE_BY_REJECT_CODE: Readonly<Record<string, string>> = {
  UNWORKABLE_LOCATION_MODEL: "GATE_UNKNOWN_WORK_MODE",
  GATE_HIGH_OFFICE_DAYS: "GATE_UNKNOWN_WORK_MODE",
  GATE_TRAVEL_ABOVE_LIMIT: "NEEDS_VERIFICATION_TRAVEL",
  GATE_REMOTE_TERRITORY_RESTRICTED: "NEEDS_VERIFICATION_HIRING_TERRITORY",
  GATE_JOB_LOCATION_MISMATCH: "NEEDS_VERIFICATION_LOCATION_DETAIL",
  GATE_LOCATION_RESTRICTED: "NEEDS_VERIFICATION_LOCATION_DETAIL",
};

function verificationCodesFor(codes: readonly string[]): string[] {
  const mapped = codes.map((code) => VERIFICATION_CODE_BY_REJECT_CODE[code]);
  if (codes.length === 0 || mapped.some((code) => code === undefined)) return ["NEEDS_VERIFICATION"];
  return [...new Set(mapped as string[]), "NEEDS_VERIFICATION"];
}

export function enforcePostingQuote<T extends GateResult>(result: T, corpus: string, confirmedEvidenceLines: readonly string[] = []): T {
  if (result.status !== "HARD_REJECT") return result;
  if (result.evidence_quotes.some((line) => evidenceIsPostingQuote(line, corpus, confirmedEvidenceLines))) return result;
  const codes = result.rejection_codes;
  const verificationCodes = verificationCodesFor(codes);
  return {
    ...result,
    passed: false,
    status: "NEEDS_VERIFICATION",
    rejection_code: verificationCodes[0],
    rejection_codes: verificationCodes,
    // The rule's stated facts were not backed by a posting quote: none of them is kept.
    workability_facts: {
      ...result.workability_facts,
      office_days_min: null,
      office_days_max: null,
      travel_pct_max: null,
      location_restriction: null,
      attendance_basis: "UNKNOWN",
      workplace_type: null,
    },
    evidence_quotes: result.evidence_quotes.map((line) => `No posting quote for ${codes.join("+")}; rule result: ${line}`),
  };
}
