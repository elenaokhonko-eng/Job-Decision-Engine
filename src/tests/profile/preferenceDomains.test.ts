import { describe, expect, it } from 'vitest';

import {
  PREFERENCE_DOMAIN_NAMES,
  PREFERENCE_READING_STAGES,
  STAGE_PREFERENCE_DOMAINS,
  isPreferenceDomain,
  isStaleForStage,
  preferenceDomainValidator,
  requirePreferenceDomainValidator,
  staleDomainsForStage,
  validatedPreferenceDomains,
} from '../../modules/profile/index.js';

describe('the registry of preference domains', () => {
  it('registers every domain name of ADR 0002 decision 1', () => {
    expect([...PREFERENCE_DOMAIN_NAMES].sort()).toEqual([
      'ai_budget', 'lane_intent', 'lists', 'roles', 'schedule', 'sectors', 'sources', 'stage3',
      'stage3_ranking', 'title_rules', 'work_mode', 'work_mode_ranking', 'work_rules',
    ]);
    expect(isPreferenceDomain('stage3_ranking')).toBe(true);
    expect(isPreferenceDomain('not_a_domain')).toBe(false);
  });

  it('has a validator only for the two domains that have stored revisions today', () => {
    expect(validatedPreferenceDomains()).toEqual(['lane_intent', 'stage3']);
    for (const name of PREFERENCE_DOMAIN_NAMES) {
      expect(preferenceDomainValidator(name) !== null).toBe(name === 'stage3' || name === 'lane_intent');
    }
  });

  it('refuses to save a registered domain without a validator, and an unknown name', () => {
    expect(() => requirePreferenceDomainValidator('work_mode')).toThrow(/no validator yet/);
    expect(() => requirePreferenceDomainValidator('not_a_domain')).toThrow(/Unknown preference domain/);
    expect(requirePreferenceDomainValidator('stage3')).toBeDefined();
  });
});

describe('the domains each stage reads', () => {
  it('lists the domains of the four stages', () => {
    expect(STAGE_PREFERENCE_DOMAINS).toEqual({
      gate: ['stage3'],
      router: ['lane_intent'],
      decider: ['lane_intent', 'stage3'],
      ranking: ['stage3', 'stage3_ranking'],
    });
    expect([...PREFERENCE_READING_STAGES].sort()).toEqual(Object.keys(STAGE_PREFERENCE_DOMAINS).sort());
  });

  it('keeps stage3_ranking out of the gate: ranking reads it, the gate never does', () => {
    expect(STAGE_PREFERENCE_DOMAINS.gate).not.toContain('stage3_ranking');
    expect(STAGE_PREFERENCE_DOMAINS.ranking).toContain('stage3');
    expect(STAGE_PREFERENCE_DOMAINS.ranking).toContain('stage3_ranking');
  });

  it('lists only registered domains, and no stage lists lists, ai_budget, sources or schedule', () => {
    const listed = new Set(PREFERENCE_READING_STAGES.flatMap((stage) => STAGE_PREFERENCE_DOMAINS[stage]));
    for (const domain of listed) expect(isPreferenceDomain(domain)).toBe(true);
    for (const domain of ['lists', 'ai_budget', 'sources', 'schedule'] as const) expect(listed.has(domain)).toBe(false);
  });
});

describe('the per-domain stale test', () => {
  it('is not stale when every listed domain pinned the active revision', () => {
    expect(isStaleForStage('decider', { lane_intent: 'r1', stage3: 's1' }, { lane_intent: 'r1', stage3: 's1' })).toBe(false);
  });

  it('is stale when a listed domain pinned another revision than the active one', () => {
    expect(staleDomainsForStage('decider', { lane_intent: 'r1', stage3: 's1' }, { lane_intent: 'r1', stage3: 's2' })).toEqual(['stage3']);
    expect(isStaleForStage('router', { lane_intent: 'r1' }, { lane_intent: 'r2' })).toBe(true);
  });

  it('ignores a domain the stage does not list', () => {
    // The router does not read stage3, so a new stage3 revision leaves a routed result current.
    expect(isStaleForStage('router', { lane_intent: 'r1', stage3: 's1' }, { lane_intent: 'r1', stage3: 's2' })).toBe(false);
    // The gate does not read stage3_ranking, ranking does.
    expect(isStaleForStage('gate', { stage3: 's1' }, { stage3: 's1', stage3_ranking: 'k1' })).toBe(false);
    expect(isStaleForStage('ranking', { stage3: 's1' }, { stage3: 's1', stage3_ranking: 'k1' })).toBe(true);
  });

  it('never goes stale for domains no stage lists', () => {
    const active = { lane_intent: 'r1', stage3: 's1', lists: 'l2', ai_budget: 'b2', sources: 'o2', schedule: 'h2' };
    const pinned = { lane_intent: 'r1', stage3: 's1', lists: 'l1', ai_budget: 'b1', sources: 'o1', schedule: 'h1' };
    for (const stage of PREFERENCE_READING_STAGES) expect(isStaleForStage(stage, pinned, active)).toBe(false);
  });

  it('is not stale for a domain added after the result, until the domain has an active revision', () => {
    // Ranking lists stage3_ranking, which has no revision yet: the result pinned none and none is active.
    expect(isStaleForStage('ranking', { stage3: 's1' }, { stage3: 's1' })).toBe(false);
    expect(isStaleForStage('ranking', { stage3: 's1', stage3_ranking: null }, { stage3: 's1' })).toBe(false);
    // First approved publish of the domain: the result pinned none, one is active now.
    expect(isStaleForStage('ranking', { stage3: 's1' }, { stage3: 's1', stage3_ranking: 'k1' })).toBe(true);
  });

  it('is stale when a pinned revision is no longer active at all', () => {
    expect(isStaleForStage('gate', { stage3: 's1' }, {})).toBe(true);
  });
});
