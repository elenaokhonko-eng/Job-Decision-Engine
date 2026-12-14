/**
 * The ranking sections of a user config: `roles`, `sectors` and `lists`. They are the three parts of the ranking design
 * (`ranking_design_v1`, rankingDesign.ts) split apart, with the same fields and the same refinements; `roles` checks
 * its role kinds against the role-kind catalogue instead of the fixed list. No preference has a default: a missing
 * section is the caller's error. Pure; the catalogue is an argument.
 */
import { z } from "zod";

import { CatalogueMetaSchema } from "../../policy/index.js";
import { listFields, refineLists, refineRoleTypes, refineSectors, RoleTypeSchema, sectorFields } from "./rankingDesign.js";

const Name = z.string().trim().min(1);

/** The role kinds the engine can tell apart from a title, each with the words the owner sees. */
export const RoleKindCatalogueSchema = z.object({
  _meta: CatalogueMetaSchema,
  role_kinds: z.array(z.object({ id: z.string().regex(/^[A-Z][A-Z0-9_]*$/), label: Name, description: Name }).strict()).min(1),
}).strict().superRefine((catalogue, context) => {
  const seen = new Set<string>();
  for (const [index, kind] of catalogue.role_kinds.entries()) {
    if (seen.has(kind.id)) context.addIssue({ code: "custom", path: ["role_kinds", index, "id"], message: "A role kind is listed twice." });
    seen.add(kind.id);
  }
});
export type RoleKindCatalogue = z.infer<typeof RoleKindCatalogueSchema>;

/** The roles section. Role kinds must come from the catalogue and each one must belong to exactly one role type. */
export function buildRolesSchema(catalogue: RoleKindCatalogue) {
  const kindIds = catalogue.role_kinds.map((kind) => kind.id);
  const known = new Set(kindIds);
  return z.object({
    /** An unknown role never leaves the pool, so it cannot be NEVER. */
    unknown_role_status: z.enum(["TARGET", "NEUTRAL", "TRANSITION"]),
    role_types: z.array(RoleTypeSchema.extend({ kinds: z.array(z.string()).min(1) })).min(1),
    /** Title words or phrases that put a role out of every list. A title_rules rule with match kind NEVER_LIST reads this same list (ADR 0002 decision 11). */
    never_title_phrases: z.array(Name.max(80)).max(100).superRefine((phrases, context) => {
      for (const [index, phrase] of phrases.entries()) {
        if (!/[\p{L}\p{N}]/u.test(phrase)) {
          context.addIssue({ code: "custom", path: [index], message: `Never-list phrase #${index + 1} has no letter or digit.` });
        }
      }
    }),
    management_without_hands_on: z.enum(["NEVER", "KEEP"]),
    stakeholder_heavy_min_mentions: z.number().int().positive(),
  }).strict().superRefine((roles, context) => {
    for (const [typeIndex, type] of roles.role_types.entries()) {
      for (const [kindIndex, kind] of type.kinds.entries()) {
        if (!known.has(kind)) {
          context.addIssue({ code: "custom", path: ["role_types", typeIndex, "kinds", kindIndex], message: "Not a role kind in the role-kind catalogue." });
        }
      }
    }
    refineRoleTypes(roles.role_types, kindIds, (message) => context.addIssue({ code: "custom", path: ["role_types"], message }));
  });
}
export type RolesSection = z.infer<ReturnType<typeof buildRolesSchema>>;

export const SectorsSchema = z.object(sectorFields).strict().superRefine((sectors, context) => {
  refineSectors(sectors, (message) => context.addIssue({ code: "custom", message }));
});
export type SectorsSection = z.infer<typeof SectorsSchema>;

/**
 * How old a posting may be and still appear in the top lists (ADR 0002 decision 12). It has NO default and no
 * `.default()`: the user sets it (the wizard has a screen for it), so a `lists` section without it is invalid. Age
 * counts from the later of posting and repost date; a posting without a date counts from the day it was first seen
 * (fixed engine rule, not a field). Past the limit a job moves to the older-postings group and returns on a repost.
 * It never rejects. It sits in `lists`, which no stage reads for currentness, so changing it re-gates nothing.
 */
export const ListAgeLimitDays = z.number().int().positive();

export const ListsSchema = z.object({ ...listFields, list_age_limit_days: ListAgeLimitDays }).strict().superRefine((lists, context) => {
  refineLists(lists, (message) => context.addIssue({ code: "custom", message }));
});
export type ListsSection = z.infer<typeof ListsSchema>;
