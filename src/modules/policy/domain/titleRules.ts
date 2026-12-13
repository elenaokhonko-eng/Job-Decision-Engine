/**
 * Title rules: the hard-reject title families of a user config. Each rule names a reason code from the reject-rule
 * catalogue, a match, an optional exception and examples that must behave as written. Compiled and checked at publish;
 * nothing here reads a file, the clock or the environment. Pure.
 *
 * Errors name the rule id and the field, never a phrase, a pattern or an example title.
 */
import { z } from "zod";

import { PhraseMatch, RegexMatch, TitleScope, type RejectRuleCatalogue } from "./catalogues.js";

export const MAX_REGEX_LENGTH = 200;
export const MAX_PHRASES_PER_MATCH = 100;
export const MAX_PHRASE_LENGTH = 80;
export const MAX_TITLE_RULES = 200;

const Match = z.discriminatedUnion("kind", [PhraseMatch, RegexMatch]);
export type TitleMatch = z.infer<typeof Match>;

const Id = z.string().regex(/^[a-z][a-z0-9_]{1,63}$/);
const Example = z.string().trim().min(1).max(200);

const LARGE_REPEAT = 10;
const MAX_UNBOUNDED_REPEATS = 3;

interface GroupState {
  alternation: boolean;
  quantified: boolean;
}

interface Quantifier {
  end: number;
  /** Can repeat more than a few times: `+`, `*`, `{n,}` or `{n,m}` with m above the limit. */
  repeats: boolean;
  /** Has no upper bound. */
  unbounded: boolean;
}

/** The quantifier that starts at `index`, if there is one. */
function readQuantifier(pattern: string, index: number): Quantifier | null {
  const char = pattern[index];
  if (char === "?") return { end: index + 1, repeats: false, unbounded: false };
  if (char === "*" || char === "+") return { end: index + 1, repeats: true, unbounded: true };
  if (char !== "{") return null;
  const close = pattern.indexOf("}", index);
  if (close < 0) return null;
  const parts = pattern.slice(index + 1, close).split(",");
  const valid = parts.length <= 2 && /^[0-9]{1,4}$/.test(parts[0]!) && (parts.length === 1 || parts[1] === "" || /^[0-9]{1,4}$/.test(parts[1]!));
  if (!valid) return null;
  const upper = parts.length === 1 ? Number(parts[0]) : parts[1] === "" ? Infinity : Number(parts[1]);
  return { end: close + 1, repeats: upper > LARGE_REPEAT, unbounded: upper === Infinity };
}

/**
 * Checks a pattern against a small grammar and never compiles it, so a dangerous pattern is judged as text and never
 * reaches a regular-expression engine. Allowed: literals, `.`, `^`, `$`, the escapes \b \B \d \D \w \W \s \S \n \r \t
 * and escaped punctuation, character classes, groups `( )` and `(?: )`, `|`, and the quantifiers `? * +`, `{n}`,
 * `{n,}`, `{n,m}`. Refused: back-references, lookarounds, named groups, lazy quantifiers, a quantifier on nothing, an
 * unbalanced group or class, more than three unbounded repeats, and any `+`, `*`, `{n,}` or `{n,m}` with m above 10
 * applied to a group that holds `|` or another quantifier (the shapes `(a|aa)+`, `(a+)+`, `(a|a)*`). `null` when the
 * pattern is acceptable, else a message that does not repeat the pattern.
 */
export function regexProblem(pattern: string): string | null {
  if (pattern.length > MAX_REGEX_LENGTH) return `A pattern is longer than ${MAX_REGEX_LENGTH} characters.`;
  const invalid = "A pattern is not in the allowed regular-expression grammar.";
  const groups: GroupState[] = [];
  let top: GroupState = { alternation: false, quantified: false };
  let canQuantify = false;
  let unbounded = 0;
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
      while (cursor < pattern.length && pattern[cursor] !== "]") cursor += pattern[cursor] === "\\" ? 2 : 1;
      if (cursor >= pattern.length) return invalid;
      index = cursor + 1;
      canQuantify = true;
    } else if (char === "(") {
      if (pattern[index + 1] === "?") {
        if (pattern[index + 2] !== ":") return "A pattern may not use a lookaround or a named group.";
        index += 3;
      } else {
        index += 1;
      }
      groups.push(top);
      top = { alternation: false, quantified: false };
      canQuantify = false;
    } else if (char === ")") {
      const parent = groups.pop();
      if (parent === undefined) return invalid;
      const inner = top;
      top = parent;
      index += 1;
      const quantifier = readQuantifier(pattern, index);
      if (quantifier?.repeats && (inner.alternation || inner.quantified)) {
        return "A pattern repeats a group that holds an alternative or another repeat, which can run for a very long time.";
      }
      top.alternation ||= inner.alternation;
      top.quantified ||= inner.quantified || quantifier !== null;
      if (quantifier !== null) {
        if (quantifier.unbounded) unbounded += 1;
        index = quantifier.end;
        if (pattern[index] === "?" || pattern[index] === "+") return invalid;
      }
      canQuantify = quantifier === null;
    } else if (char === "|") {
      top.alternation = true;
      index += 1;
      canQuantify = false;
    } else if (char === "?" || char === "*" || char === "+" || (char === "{" && readQuantifier(pattern, index) !== null)) {
      const quantifier = readQuantifier(pattern, index)!;
      if (!canQuantify) return invalid;
      top.quantified = true;
      if (quantifier.unbounded) unbounded += 1;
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
  if (groups.length > 0) return invalid;
  if (unbounded > MAX_UNBOUNDED_REPEATS) return `A pattern may repeat without a limit at most ${MAX_UNBOUNDED_REPEATS} times.`;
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

function matches(match: TitleMatch, text: string): boolean {
  if (match.kind === "REGEX") return new RegExp(match.pattern, "i").test(text);
  const padded = ` ${normalizeWords(text)} `;
  return match.any.some((phrase) => {
    const words = normalizeWords(phrase);
    return words !== "" && padded.includes(` ${words} `);
  });
}

export interface TitleRuleShape {
  scope: z.infer<typeof TitleScope>;
  match: TitleMatch;
  unless?: TitleMatch | undefined;
}

/** True when the rule rejects the title: its match holds and its exception does not. Assumes valid patterns. */
export function titleRuleRejects(rule: TitleRuleShape, title: string): boolean {
  const text = rule.scope === "TITLE_MAIN_ROLE" ? mainRoleOf(title) : title;
  if (!matches(rule.match, text)) return false;
  return !(rule.unless && matches(rule.unless, text));
}

function matchProblems(match: TitleMatch, path: (string | number)[], context: z.RefinementCtx): boolean {
  let valid = true;
  if (match.kind === "REGEX") {
    const problem = regexProblem(match.pattern);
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
    unless: Match.optional(),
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
    for (const [index, title] of rule.examples.reject.entries()) {
      if (!titleRuleRejects(rule, title)) {
        context.addIssue({ code: "custom", path: ["examples", "reject", index], message: "This example should be rejected by the rule and is not." });
      }
    }
    for (const [index, title] of rule.examples.keep.entries()) {
      if (titleRuleRejects(rule, title)) {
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
