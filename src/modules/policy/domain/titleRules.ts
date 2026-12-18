/**
 * Title rules: the hard-reject title families of a user config. Each rule names a reason code from the reject-rule
 * catalogue, a match, an optional exception and examples that must behave as written. Compiled and checked at publish;
 * nothing here reads a file, the clock or the environment. Pure.
 *
 * Errors name the rule id and the field, never a phrase, a pattern or an example title.
 */
import { z } from "zod";

import { NeverListMatch, PhraseMatch, RegexMatch, RequiresList, TitleScope, type RejectRuleCatalogue, type RequiresEvidenceItem } from "./catalogues.js";

export const MAX_REGEX_LENGTH = 200;
export const MAX_PHRASES_PER_MATCH = 100;
export const MAX_PHRASE_LENGTH = 80;
export const MAX_TITLE_RULES = 200;

const QualifierMatch = z.discriminatedUnion("kind", [PhraseMatch, RegexMatch]);
const Match = z.discriminatedUnion("kind", [PhraseMatch, RegexMatch, NeverListMatch]);
export type TitleMatch = z.infer<typeof Match>;

/**
 * True when a never-list phrase is one word: one token after trim, split on whitespace, in the written form OR in the
 * normalised form (letters and digits only). A hyphenated token ("co-op") is one word as written; "ml ." is one word
 * once the punctuation is gone. Either form with one token counts, so punctuation cannot make a broad word look like
 * two. A phrase with no letter or digit has no tokens in the normalised form and is a problem of its own.
 */
export function isSingleWordPhrase(phrase: string): boolean {
  const tokens = (text: string) => (text.trim() === "" ? 0 : text.trim().split(/\s+/).length);
  return tokens(phrase) === 1 || tokens(normalizeWords(phrase)) === 1;
}

const Id = z.string().regex(/^[a-z][a-z0-9_]{1,63}$/);
const Example = z.string().trim().min(1).max(200);

export const MAX_REGEX_QUANTIFIERS = 2;
export const MAX_REGEX_GROUPS = 2;
export const MAX_REGEX_BRANCHES = 6;
export const MAX_REGEX_REPEAT = 10;
/** A pattern is tried on at most this many characters of a title. */
export const MAX_MATCHED_CHARS = 120;

/** The quantifier that starts at `index`, if there is one: its end, and whether its bounds are within the limit. */
function readQuantifier(pattern: string, index: number): { end: number; inLimit: boolean; ordered: boolean } | null {
  const char = pattern[index];
  if (char === "?" || char === "*" || char === "+") return { end: index + 1, inLimit: true, ordered: true };
  if (char !== "{") return null;
  const close = pattern.indexOf("}", index);
  if (close < 0) return null;
  const body = pattern.slice(index + 1, close);
  // Anything the engine would read as a repeat count is a quantifier here too; only an open end or a large count is over the limit.
  if (!/^[0-9]+(,[0-9]*)?$/.test(body)) return null;
  const parts = body.split(",");
  const ordered = parts.length < 2 || parts[1] === "" || Number(parts[0]) <= Number(parts[1]);
  return { end: close + 1, inLimit: parts.every((part) => part !== "" && part.length <= 4 && Number(part) <= MAX_REGEX_REPEAT), ordered };
}

/**
 * Checks a pattern against a small grammar and never compiles it, so a dangerous pattern is judged as text and never
 * reaches a regular-expression engine. The grammar:
 * - atoms: literals, `.`, `^`, `$`, the escapes \b \B \d \D \w \W \s \S \n \r \t and escaped punctuation, and
 *   character classes;
 * - a quantifier (`?`, `*`, `+`, `{n}`, `{n,m}` with n and m at most 10) applies to one atom and never to a group;
 * - a group `( )` or `(?: )` is only for alternation: it holds branches of plain atoms with no quantifier and no group;
 * - at most 2 quantifiers, 2 groups and 6 branches in a group or at the top level, and 200 characters;
 * - no back-reference, lookaround, named group, lazy or possessive quantifier, open-ended `{n,}`.
 * Why the worst case is polynomial with a small degree: with no repeated group, every quantifier ranges over one
 * character position, so q quantifiers (q at most 2) give at most n^q backtracking paths; alternation inside a group
 * adds a factor of at most 6 per group, so at most 36 in all. For a title cut to 120 characters that is about
 * 36 x 120^2 / 2 (about 260 thousand) steps at the very worst, a few milliseconds to tens of milliseconds, and the usual pattern is far below it. `null` when the pattern
 * is acceptable, else a message that does not repeat the pattern.
 */
export function regexProblem(pattern: string): string | null {
  if (pattern.length > MAX_REGEX_LENGTH) return `A pattern is longer than ${MAX_REGEX_LENGTH} characters.`;
  const invalid = "A pattern is not in the allowed regular-expression grammar.";
  let inGroup = false;
  let groups = 0;
  let quantifiers = 0;
  let branches = 1;
  let canQuantify = false;
  let index = 0;
  while (index < pattern.length) {
    const char = pattern[index]!;
    if (char === "\\") {
      const next = pattern[index + 1];
      if (next === undefined) return invalid;
      if (/[0-9]/.test(next)) return "A pattern may not use a back-reference.";
      if (/[A-Za-z]/.test(next) && !"bBdDwWsSnrt".includes(next)) return invalid;
      index += 2;
      canQuantify = !"bB".includes(next);
    } else if (char === "[") {
      let cursor = index + 1;
      if (pattern[cursor] === "^") cursor += 1;
      let low: number | null = null;
      while (cursor < pattern.length && pattern[cursor] !== "]") {
        const unit = pattern[cursor]!;
        if (unit === "\\") {
          if (cursor + 1 >= pattern.length) return invalid;
          cursor += 2;
          low = null;
        } else if (unit === "-" && low !== null && cursor + 1 < pattern.length && pattern[cursor + 1] !== "]") {
          const high = pattern[cursor + 1]!;
          if (high !== "\\" && high.charCodeAt(0) < low) return "A character range must run from the lower character to the higher.";
          cursor += high === "\\" ? 1 : 2;
          low = null;
        } else {
          low = unit.charCodeAt(0);
          cursor += 1;
        }
      }
      if (cursor >= pattern.length) return invalid;
      index = cursor + 1;
      canQuantify = true;
    } else if (char === "(") {
      if (inGroup) return "A pattern may not nest groups.";
      if (pattern[index + 1] === "?") {
        if (pattern[index + 2] !== ":") return "A pattern may not use a lookaround or a named group.";
        index += 3;
      } else {
        index += 1;
      }
      groups += 1;
      if (groups > MAX_REGEX_GROUPS) return `A pattern may hold at most ${MAX_REGEX_GROUPS} groups.`;
      inGroup = true;
      branches = 1;
      canQuantify = false;
    } else if (char === ")") {
      if (!inGroup) return invalid;
      inGroup = false;
      branches = 1;
      index += 1;
      if (readQuantifier(pattern, index) !== null) return "A pattern may not repeat a group.";
      canQuantify = false;
    } else if (char === "|") {
      branches += 1;
      if (branches > MAX_REGEX_BRANCHES) return `A pattern may hold at most ${MAX_REGEX_BRANCHES} alternatives in a group.`;
      index += 1;
      canQuantify = false;
    } else if (char === "?" || char === "*" || char === "+" || (char === "{" && readQuantifier(pattern, index) !== null)) {
      const quantifier = readQuantifier(pattern, index)!;
      if (inGroup) return "A pattern may not repeat anything inside a group.";
      if (!canQuantify) return invalid;
      if (!quantifier.ordered) return "A repeat range must run from the smaller number to the larger.";
      if (!quantifier.inLimit) return `A repeat count may not exceed ${MAX_REGEX_REPEAT}.`;
      quantifiers += 1;
      if (quantifiers > MAX_REGEX_QUANTIFIERS) return `A pattern may hold at most ${MAX_REGEX_QUANTIFIERS} repeats.`;
      index = quantifier.end;
      if (pattern[index] === "?" || pattern[index] === "+") return invalid;
      canQuantify = false;
    } else if (char === "^" || char === "$") {
      index += 1;
      canQuantify = false;
    } else {
      index += 1;
      canQuantify = true;
    }
  }
  if (inGroup) return invalid;
  if (branches > MAX_REGEX_BRANCHES) return `A pattern may hold at most ${MAX_REGEX_BRANCHES} alternatives in a group.`;
  return null;
}

/** Lower case, letters and digits only, one space between words: how phrases and titles are compared. */
export function normalizeWords(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/**
 * The part of a title that says the role: the text before the first comma, bar, bracket, " - " or " at ". Provisional:
 * the gate's own extraction replaces it when the gate reads this section (plan step 5), and a parity test then decides.
 */
export function mainRoleOf(title: string): string {
  const cut = title.search(/[,|(\[]| - | – | at /i);
  return (cut < 0 ? title : title.slice(0, cut)).trim();
}

/** Compiles a pattern that passed `regexProblem`. Null when the engine still refuses it; never throws, never prints. */
export function compilePattern(pattern: string): RegExp | null {
  try {
    return new RegExp(pattern, "i");
  } catch {
    return null;
  }
}

function matches(match: TitleMatch, text: string, neverPhrases: readonly string[], hasUnless: boolean): boolean {
  if (match.kind === "NEVER_LIST") {
    // A single word rejects only with an `unless` qualifier on the rule; without one it stays list-only.
    const usable = neverPhrases.filter((phrase) => hasUnless || !isSingleWordPhrase(phrase));
    return matches({ kind: "PHRASES", any: usable }, text, [], false);
  }
  if (match.kind === "REGEX") return compilePattern(match.pattern)?.test(text.slice(0, MAX_MATCHED_CHARS)) ?? false;
  const padded = ` ${normalizeWords(text)} `;
  return match.any.some((phrase) => {
    const words = normalizeWords(phrase);
    return words !== "" && padded.includes(` ${words} `);
  });
}

export interface TitleRuleShape {
  scope: z.infer<typeof TitleScope>;
  match: TitleMatch;
  /** A qualifier that keeps the job: when it holds on the same text as the match, the rule does not reject. */
  unless?: z.infer<typeof QualifierMatch> | undefined;
  /** Evidence needed beyond the title, any one of which is enough. Without it the rule never rejects. */
  requires?: z.infer<typeof RequiresList> | undefined;
}

/**
 * True when the rule rejects the title: its match holds, its `unless` does not, and, if the rule has `requires`, the
 * caller says the evidence is quoted. `evidence` is either a boolean (true: some required evidence is quoted) or the
 * list of evidence kinds the caller found, in which case any ONE found kind that the rule lists is enough and a found
 * kind the rule does not list counts for nothing. Default: no evidence, no rejection. The caller that reads a job
 * finds the evidence (employer list, posting sentence); this function never does. Assumes valid patterns.
 */
export function titleRuleRejects(
  rule: TitleRuleShape,
  title: string,
  evidence: boolean | readonly RequiresEvidenceItem[] = false,
  /** `roles.never_title_phrases`: read only by a NEVER_LIST match. Without it such a rule rejects nothing. */
  neverPhrases: readonly string[] = [],
): boolean {
  if (rule.requires !== undefined && !requiresMet(rule.requires, evidence)) return false;
  const text = rule.scope === "TITLE_MAIN_ROLE" ? mainRoleOf(title) : title;
  if (!matches(rule.match, text, neverPhrases, rule.unless !== undefined)) return false;
  return !(rule.unless && matches(rule.unless, text, [], false));
}

const sameEvidence = (a: RequiresEvidenceItem, b: RequiresEvidenceItem): boolean =>
  a.kind === "EMPLOYER_IN_LIST" ? b.kind === "EMPLOYER_IN_LIST" && a.list === b.list : b.kind === "POSTING_SENTENCE" && a.concept === b.concept;

function requiresMet(requires: readonly RequiresEvidenceItem[], evidence: boolean | readonly RequiresEvidenceItem[]): boolean {
  if (typeof evidence === "boolean") return evidence;
  return requires.some((wanted) => evidence.some((found) => sameEvidence(wanted, found)));
}

function matchProblems(match: TitleMatch, path: (string | number)[], context: z.RefinementCtx): boolean {
  let valid = true;
  if (match.kind === "NEVER_LIST") return true;
  if (match.kind === "REGEX") {
    const problem = regexProblem(match.pattern) ?? (compilePattern(match.pattern) === null ? "A pattern could not be compiled." : null);
    if (problem) {
      context.addIssue({ code: "custom", path: [...path, "pattern"], message: problem });
      valid = false;
    }
    return valid;
  }
  if (match.any.length > MAX_PHRASES_PER_MATCH) {
    context.addIssue({ code: "custom", path: [...path, "any"], message: `A match holds at most ${MAX_PHRASES_PER_MATCH} phrases.` });
  }
  for (const [index, phrase] of match.any.entries()) {
    if (phrase.length > MAX_PHRASE_LENGTH || normalizeWords(phrase) === "") {
      context.addIssue({ code: "custom", path: [...path, "any", index], message: `A phrase needs letters or digits and at most ${MAX_PHRASE_LENGTH} characters.` });
      valid = false;
    }
  }
  return valid;
}

/** The title-rules section, checked against the reject-rule catalogue. */
export function buildTitleRulesSchema(catalogue: RejectRuleCatalogue) {
  const reasonCodes = new Set(catalogue.reason_codes.map((reason) => reason.code));
  const templateIds = new Set(catalogue.templates.map((template) => template.id));
  const Rule = z.object({
    id: Id,
    effect: z.literal("HARD_REJECT"),
    reason_code: z.string(),
    scope: TitleScope,
    match: Match,
    /** A qualifier (phrases or a pattern) that keeps the job: an AI or ML role word, say. Judged on the same text as `match`. */
    unless: QualifierMatch.optional(),
    /**
     * Evidence the rule needs beyond the title, as a closed list (any one is enough): the employer is in a named
     * employer list of `sectors`, or the posting states a named concept in a quotable sentence. Without it the rule
     * does not reject and the job ranks lower. Absent means the title alone decides.
     */
    requires: RequiresList.optional(),
    note: z.string().trim().min(1).max(300).optional(),
    /** The catalogue template this rule started from, if any. Informational. */
    template: Id.optional(),
    examples: z.object({ reject: z.array(Example).min(1).max(20), keep: z.array(Example).min(1).max(20) }).strict(),
  }).strict().superRefine((rule, context) => {
    if (!reasonCodes.has(rule.reason_code)) {
      context.addIssue({ code: "custom", path: ["reason_code"], message: "The reason code is not in the reject-rule catalogue." });
    }
    if (rule.template !== undefined && !templateIds.has(rule.template)) {
      context.addIssue({ code: "custom", path: ["template"], message: "The template is not in the reject-rule catalogue." });
    }
    const matchOk = matchProblems(rule.match, ["match"], context);
    const unlessOk = rule.unless ? matchProblems(rule.unless, ["unless"], context) : true;
    if (!matchOk || !unlessOk) return;
    // A NEVER_LIST rule has no phrases of its own: its examples are judged against roles.never_title_phrases in `neverListRuleProblems`.
    if (rule.match.kind === "NEVER_LIST") return;
    // A reject example is judged as if the evidence were found (an example is a title, it carries no employer); a keep
    // example must be kept even then, so an `unless` word in a title always keeps it.
    for (const [index, title] of rule.examples.reject.entries()) {
      if (!titleRuleRejects(rule, title, true)) {
        context.addIssue({ code: "custom", path: ["examples", "reject", index], message: "This example should be rejected by the rule and is not." });
      }
    }
    for (const [index, title] of rule.examples.keep.entries()) {
      if (titleRuleRejects(rule, title, true)) {
        context.addIssue({ code: "custom", path: ["examples", "keep", index], message: "This example should be kept and the rule rejects it." });
      }
    }
  });
  return z.array(Rule).max(MAX_TITLE_RULES).superRefine((rules, context) => {
    const seen = new Set<string>();
    for (const [index, rule] of rules.entries()) {
      if (seen.has(rule.id)) context.addIssue({ code: "custom", path: [index, "id"], message: "A rule id is used twice." });
      seen.add(rule.id);
    }
  });
}
export type TitleRules = z.infer<ReturnType<typeof buildTitleRulesSchema>>;
export type TitleRule = TitleRules[number];

/**
 * Problems of the NEVER_LIST rules, which need `roles.never_title_phrases` and so cannot be seen by the section schema.
 * Paths are `[ruleIndex, ...]` relative to the title-rules section. Messages name an index, never a phrase or title.
 * - the list is empty (the rule could never reject);
 * - a single-word phrase and no `unless`: the rule would reject on a broad word (it stays list-only, so it is refused);
 * - each reject example must be rejected and each keep example kept, judged as if any required evidence were found.
 */
export function neverListRuleProblems(rules: readonly TitleRule[], neverPhrases: readonly string[]): { path: (string | number)[]; message: string }[] {
  const problems: { path: (string | number)[]; message: string }[] = [];
  for (const [index, rule] of rules.entries()) {
    if (rule.match.kind !== "NEVER_LIST") continue;
    if (neverPhrases.length === 0) {
      problems.push({ path: [index, "match"], message: "The rule takes its phrases from roles.never_title_phrases, which is empty, so it can never reject." });
      continue;
    }
    const empty = neverPhrases.flatMap((text, phrase) => (normalizeWords(text) === "" ? [phrase] : []));
    for (const phrase of empty) problems.push({ path: [index, "match"], message: `Never-list phrase #${phrase + 1} has no letter or digit.` });
    if (empty.length > 0) continue;
    if (rule.unless === undefined) {
      const broad = neverPhrases.flatMap((text, phrase) => (isSingleWordPhrase(text) ? [phrase] : []));
      for (const phrase of broad) {
        problems.push({ path: [index, "match"], message: `Never-list phrase #${phrase + 1} is a single word, and a single word rejects only when the rule has an unless qualifier.` });
      }
      if (broad.length > 0) continue;
    }
    for (const [exampleIndex, title] of rule.examples.reject.entries()) {
      if (!titleRuleRejects(rule, title, true, neverPhrases)) {
        problems.push({ path: [index, "examples", "reject", exampleIndex], message: "This example should be rejected by the rule and is not." });
      }
    }
    for (const [exampleIndex, title] of rule.examples.keep.entries()) {
      if (titleRuleRejects(rule, title, true, neverPhrases)) {
        problems.push({ path: [index, "examples", "keep", exampleIndex], message: "This example should be kept and the rule rejects it." });
      }
    }
  }
  return problems;
}
