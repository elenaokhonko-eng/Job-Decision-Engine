/**
 * The work-rules section of a user config: on-call and shift work, the composition of the work and the employment
 * terms. Names follow the sections of the owner's work-preferences file that the gate already reads. A field with no
 * reader today stays in the schema so stored values keep parsing; nothing here says it has an effect. Pure.
 */
import { z } from "zod";

const Percent = z.number().min(0).max(100);

export const WorkRulesSchema = z.object({
  operations: z.object({
    regular_on_call_allowed: z.boolean(),
    shift_work_allowed: z.boolean(),
  }).strict().optional(),
  work_composition: z.object({
    minimum_building_research_pct: Percent.optional(),
    preferred_building_research_pct_min: Percent.optional(),
    /** The gate's own code reads `preferred_interaction_pct`; the converter decides which name survives. */
    preferred_interaction_pct_max: Percent.optional(),
    external_client_primary_allowed: z.boolean().optional(),
    people_management_primary_allowed: z.boolean().optional(),
  }).strict().optional(),
  employment: z.object({
    full_time_preferred: z.boolean().optional(),
    contract_allowed: z.boolean().optional(),
  }).strict().optional(),
}).strict();
export type WorkRulesSection = z.infer<typeof WorkRulesSchema>;
