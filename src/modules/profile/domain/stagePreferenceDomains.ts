/**
 * Per-domain currentness (ADR 0002, decision 2).
 *
 * Each stage that reads preferences declares the domains it reads, as a constant. A stored result is stale when, for
 * any domain in its stage's list, the revision its context pinned differs from the active revision. Domains no stage
 * lists (lists, ai_budget, sources, schedule) never make a result stale.
 *
 * A stage lists a domain only when its code reads it. A reader pull request adds its domain here in the same change.
 */
import type { PreferenceDomain } from './preferenceDomains.js';

export const PREFERENCE_READING_STAGES = ['gate', 'router', 'decider', 'ranking'] as const;
export type PreferenceReadingStage = (typeof PREFERENCE_READING_STAGES)[number];

export const STAGE_PREFERENCE_DOMAINS: Readonly<Record<PreferenceReadingStage, readonly PreferenceDomain[]>> = {
  // The gate reads the hard-gate side of stage3 only. stage3_ranking is read by ranking, never by the gate.
  gate: ['stage3'],
  router: ['lane_intent'],
  decider: ['lane_intent', 'stage3'],
  ranking: ['stage3', 'stage3_ranking'],
};

/** Revision ids by domain. A domain without a revision is absent or null. */
export type RevisionsByDomain = Readonly<Record<string, string | null | undefined>>;

/**
 * Domains of the stage whose pinned revision differs from the active one. A result that pinned no revision for a
 * domain whose first revision was never activated is not stale; once the domain has an active revision, a result that
 * pinned none is stale. A pinned revision with no active revision left is a difference too.
 */
export function staleDomainsForStage(
  stage: PreferenceReadingStage,
  pinned: RevisionsByDomain,
  active: RevisionsByDomain,
): PreferenceDomain[] {
  return STAGE_PREFERENCE_DOMAINS[stage].filter((domain) => (pinned[domain] ?? null) !== (active[domain] ?? null));
}

export function isStaleForStage(stage: PreferenceReadingStage, pinned: RevisionsByDomain, active: RevisionsByDomain): boolean {
  return staleDomainsForStage(stage, pinned, active).length > 0;
}
