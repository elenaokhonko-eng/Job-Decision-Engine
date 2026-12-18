/**
 * The registry of preference domains and their validators (ADR 0002, decision 1).
 *
 * A domain is one independently versioned section of a user's preferences. The store keeps one immutable revision per
 * change of a domain and one active revision per domain. Every name is registered here; a domain with a validator can
 * be saved and activated, a domain without one is a registered name only. Today `stage3` and `lane_intent` have a
 * validator and stored revisions; the others get theirs in the pull request that adds their reader.
 */
import type { z } from 'zod';

import { LaneIntentPreferencesSchema } from './laneIntentContracts.js';
import { Stage3WorkPreferencesSchema } from './stage3Contracts.js';

/** Every preference domain name from ADR 0002, decision 1. */
export const PREFERENCE_DOMAIN_NAMES = [
  'stage3',
  'stage3_ranking',
  'lane_intent',
  'work_mode',
  'work_mode_ranking',
  'work_rules',
  'title_rules',
  'roles',
  'sectors',
  'lists',
  'ai_budget',
  'sources',
  'schedule',
] as const;

export type PreferenceDomain = (typeof PREFERENCE_DOMAIN_NAMES)[number];

/** Validators of the domains that can be saved today. Add a domain here when its schema exists. */
const DOMAIN_VALIDATORS: Readonly<Partial<Record<PreferenceDomain, z.ZodTypeAny>>> = {
  lane_intent: LaneIntentPreferencesSchema,
  stage3: Stage3WorkPreferencesSchema,
};

export function isPreferenceDomain(name: string): name is PreferenceDomain {
  return (PREFERENCE_DOMAIN_NAMES as readonly string[]).includes(name);
}

/** The schema of a domain, or null when the domain is registered but has no validator yet. */
export function preferenceDomainValidator(domain: PreferenceDomain): z.ZodTypeAny | null {
  return DOMAIN_VALIDATORS[domain] ?? null;
}

/** Domains that can be saved and activated today, in a fixed order. */
export function validatedPreferenceDomains(): readonly PreferenceDomain[] {
  return PREFERENCE_DOMAIN_NAMES.filter((name) => DOMAIN_VALIDATORS[name] !== undefined)
    .slice()
    .sort((a, b) => a.localeCompare(b));
}

/** The validator of a domain; refuses a registered domain that has none, and a name that is not registered. */
export function requirePreferenceDomainValidator(domain: string): z.ZodTypeAny {
  if (!isPreferenceDomain(domain)) throw new Error(`Unknown preference domain: ${domain}.`);
  const validator = preferenceDomainValidator(domain);
  if (!validator) throw new Error(`Preference domain ${domain} is registered but has no validator yet; it cannot be saved.`);
  return validator;
}
