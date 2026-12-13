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

/** A group that holds a quantifier and is itself quantified: the shape of catastrophic backtracking. */
const NESTED_QUANTIFIER = /\((?:[^()\\]|\\.)*(?:[+*]|\{\d+,\d*\})(?:[^()\\]|\\.)*\)(?:[+*]|\{\d+,?\d*\})/;

/** `null` when the pattern is acceptable, else a message that does not repeat the pattern. */
export function regexProblem(pattern: string): string | null {
  if (pattern.length > MAX_REGEX_LENGTH) return `A pattern is longer than ${MAX_REGEX_LENGTH} characters.`;
  if (/\\[1-9]/.test(pattern)) return "A pattern may not use a back-reference.";
  if (NESTED_QUANTIFIER.test(pattern)) return "A pattern repeats a repeated group, which can run for a very long time.";
  try {
    new RegExp(pattern, "i");
  } catch {
    return "A pattern is not a valid regular expression.";
  }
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
