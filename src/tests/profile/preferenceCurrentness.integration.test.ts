import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { runMigrations } from '../../db/migrate.js';
import { isLocalPostgresConnectionString, pgConnectionConfig } from '../../db/pgSsl.js';
import {
  STAGE3_SCHEMA_VERSION,
  STAGE_PREFERENCE_DOMAINS,
  isStaleForStage,
  readActivePreferenceRevisions,
  readContextRevisions,
  resolveWorkspacePreferenceContext,
  saveWorkspacePreferenceRevision,
  type PreferenceReadingStage,
} from '../../modules/profile/index.js';
import { buildPipelineTaskContextFingerprint } from '../../pipeline/artifactContext.js';
import { readCurrentLaneContext, reconcileStalePendingPipelineTasks } from '../../tasks/pipelineTaskCurrentness.js';
import { resolveWorkspaceContext, type WorkspaceContext } from '../../workspace/context.js';

// Synthetic preferences, jobs and tasks only.
const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || '';
const skipReal = !databaseUrl || !isLocalPostgresConnectionString(databaseUrl);
if (process.env.REQUIRE_POSTGRES_INTEGRATION === 'true' && skipReal) {
  throw new Error('CI must run the preference currentness tests against its PostgreSQL service.');
}

const LANE_INTENT = {
  schema_version: '1.0.0',
  lane_weights: { CORE_AI_DATA: 30, LEGAL_REGTECH: 20, UNIVERSITY_AI_RESEARCH: 10, HEALTH_BIO_PHARMA: 20, INVESTMENT_MARKETS_FINTECH: 15, SOCIAL_IMPACT_MULTILATERAL: 5 },
  lane_preferences: {},
  cross_lane_work_style_signals: { positive: [], negative: [] },
};
const STAGE3 = {
  schema_version: STAGE3_SCHEMA_VERSION,
  mobility: { travel_max_pct: 10, living_travel_excluded_regions: ['Region A'] },
  employment_structure: {},
  compensation: {},
  freshness: { max_posting_age_days: 30 },
  watchlist: { watchlist_companies: ['Alpha Fixture Labs'] },
};

let pool: pg.Pool | undefined;
let client: pg.PoolClient | undefined;
let schemaName = '';
let context: WorkspaceContext | undefined;
const db = (): pg.PoolClient => { if (!client) throw new Error('not initialised'); return client; };
const ctx = (): WorkspaceContext => { if (!context) throw new Error('not initialised'); return context; };

async function saveAndActivate(domain: 'stage3' | 'lane_intent', value: Record<string, unknown>): Promise<string> {
  const saved = await saveWorkspacePreferenceRevision(db(), ctx(), {
    preferenceDomain: domain,
    schemaVersion: String(value.schema_version),
    preferenceValue: value,
    activate: true,
  });
  return saved.revisionId;
}

/** A job whose current version carries a lane decision made under the given preference context. */
async function routedJob(preferenceContextId: string | null): Promise<{ canonicalJobId: string; jobVersionId: string }> {
  const canonicalJobId = randomUUID();
  const jobVersionId = randomUUID();
  await db().query(
    `INSERT INTO canonical_jobs (id, workspace_id, company_name, normalized_title, canonical_url, processing_state, processing_status)
     VALUES ($1, $2, 'Currentness Fixture Co', 'fixture role', $3, 'LANE_ROUTED', 'LANE_ROUTED')`,
    [canonicalJobId, ctx().workspaceId, `https://example.test/pc/${canonicalJobId}`],
  );
  await db().query(
    `INSERT INTO job_versions (id, workspace_id, canonical_job_id, content_hash, description_text, observed_at)
     VALUES ($1, $2, $3, $4, 'Fixture posting.', NOW())`,
    [jobVersionId, ctx().workspaceId, canonicalJobId, `h-${jobVersionId}`],
  );
  const lanes = await readCurrentLaneContext(db(), ctx());
  const decision = await db().query<{ id: string }>(
    `INSERT INTO lane_decisions (workspace_id, canonical_job_id, job_version_id, decision_hash, model_version, lane_snapshot, decision_json)
     VALUES ($1, $2, $3, $4, 'fixture', $5::jsonb, '{}'::jsonb)
     RETURNING id`,
    [
      ctx().workspaceId, canonicalJobId, jobVersionId, `lane-${jobVersionId}`,
      JSON.stringify({ lanes_version: lanes.lanesVersion, preference_context_id: preferenceContextId }),
    ],
  );
  await db().query(
    `UPDATE canonical_jobs SET latest_job_version_id = $1, latest_lane_decision_id = $2 WHERE workspace_id = $3 AND id = $4`,
    [jobVersionId, decision.rows[0]?.id, ctx().workspaceId, canonicalJobId],
  );
  return { canonicalJobId, jobVersionId };
}

async function pendingRouteTask(job: { canonicalJobId: string; jobVersionId: string }): Promise<void> {
  const payload = { canonical_job_id: job.canonicalJobId, job_version_id: job.jobVersionId };
  await db().query(
    `INSERT INTO pipeline_tasks (
       id, workspace_id, task_type, task_key, payload, context_fingerprint, status, available_at,
       attempt_count, max_attempts, created_at, updated_at
     ) VALUES ($1, $2, 'ROUTE_LANE', $3, $4::jsonb, $5, 'PENDING', NOW() - INTERVAL '1 hour', 0, 8, NOW() - INTERVAL '1 hour', NOW())`,
    [
      randomUUID(), ctx().workspaceId, `ROUTE_LANE:${job.jobVersionId}:lane_router_v1`, JSON.stringify(payload),
      buildPipelineTaskContextFingerprint({ workspaceId: ctx().workspaceId, taskType: 'ROUTE_LANE', taskVersion: 'lane_router_v1', payload }),
    ],
  );
}

/** What the reconciler concludes about the pending ROUTE_LANE task of the job (a dry run, nothing is written). */
async function reconcileRoute(job: { jobVersionId: string }): Promise<{ classification: string; reasonCode: string }> {
  const summary = await reconcileStalePendingPipelineTasks(db(), ctx(), { apply: false, taskTypes: ['ROUTE_LANE'], jobVersionIds: [job.jobVersionId], limit: 10 });
  expect(summary.decisions).toHaveLength(1);
  const decision = summary.decisions[0]!;
  return { classification: decision.classification, reasonCode: decision.reasonCode };
}

describe.skipIf(skipReal)('per-domain currentness against the preference store (PostgreSQL)', () => {
  beforeAll(async () => {
    pool = new pg.Pool(pgConnectionConfig(databaseUrl));
    client = await pool.connect();
    schemaName = `profile_currentness_${randomUUID().replaceAll('-', '')}`;
    await client.query(`CREATE SCHEMA ${schemaName}`);
    await client.query(`SET search_path TO ${schemaName}, public`);
    await runMigrations(client);
    context = await resolveWorkspaceContext(client);
  }, 120_000);

  afterAll(async () => {
    if (client) {
      await client.query('RESET search_path').catch(() => undefined);
      if (schemaName) await client.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`).catch(() => undefined);
      client.release();
    }
    await pool?.end();
  });

  it('keeps ROUTE_LANE results current when a domain the router does not read is activated, and makes them stale when lane_intent changes', async () => {
    await saveAndActivate('lane_intent', LANE_INTENT);
    // The router pins only its own domains.
    const routed = await resolveWorkspacePreferenceContext(db(), ctx(), STAGE_PREFERENCE_DOMAINS.router);
    expect(routed.contextId).not.toBeNull();
    const job = await routedJob(routed.contextId);
    await pendingRouteTask(job);

    const before = await reconcileRoute(job);
    expect(before).toEqual({ classification: 'PROVEN_SATISFIED', reasonCode: 'CURRENT_LANE_ROUTING_ARTIFACT_EXISTS' });

    // Activating stage3 (a domain the router does not read) leaves the route current.
    await saveAndActivate('stage3', STAGE3);
    const lane = await readCurrentLaneContext(db(), ctx());
    expect(lane.preferenceContextKnown).toBe(true);
    expect(lane.preferenceContextId).toBe(routed.contextId);
    const afterOtherDomain = await reconcileRoute(job);
    expect(afterOtherDomain).toEqual({ classification: 'PROVEN_SATISFIED', reasonCode: 'CURRENT_LANE_ROUTING_ARTIFACT_EXISTS' });

    // A new lane_intent revision is a router domain: the stored route is no longer current.
    await saveAndActivate('lane_intent', { ...LANE_INTENT, lane_weights: { ...LANE_INTENT.lane_weights, CORE_AI_DATA: 25, LEGAL_REGTECH: 25 } });
    const afterRouterDomain = await reconcileRoute(job);
    expect(afterRouterDomain.reasonCode).not.toBe('CURRENT_LANE_ROUTING_ARTIFACT_EXISTS');
    expect(afterRouterDomain.classification).not.toBe('PROVEN_SATISFIED');
  });

  it('answers the per-domain stale test from the revisions a stored context pinned', async () => {
    const active = async () => Object.fromEntries(
      Object.entries(await readActivePreferenceRevisions(db(), ctx())).map(([domain, row]) => [domain, row.revisionId]),
    );
    const decider = await resolveWorkspacePreferenceContext(db(), ctx(), STAGE_PREFERENCE_DOMAINS.decider);
    const pinned = await readContextRevisions(db(), ctx(), decider.contextId as string);
    expect(Object.keys(pinned).sort()).toEqual(['lane_intent', 'stage3']);
    const stale = async (stage: PreferenceReadingStage) => isStaleForStage(stage, pinned, await active());
    expect(await stale('decider')).toBe(false);
    expect(await stale('ranking')).toBe(false);

    await saveAndActivate('stage3', { ...STAGE3, watchlist: { watchlist_companies: ['Alpha Fixture Labs', 'Beta Fixture Works'] } });
    expect(await stale('decider')).toBe(true);
    expect(await stale('ranking')).toBe(true);
    expect(await stale('gate')).toBe(true);
    expect(await stale('router')).toBe(false);
  });

  it.each(['gate', 'ranking'] as const)(
    'keeps the %s preference context unchanged when a domain the stage does not read is activated',
    async (stage) => {
      // lane_intent is not in the gate or ranking list; if a list gains it, the context changes and this fails.
      await saveAndActivate('stage3', STAGE3);
      await saveAndActivate('lane_intent', LANE_INTENT);

      const before = await resolveWorkspacePreferenceContext(db(), ctx(), STAGE_PREFERENCE_DOMAINS[stage]);
      expect(before.contextId).not.toBeNull();
      const pinnedBefore = await readContextRevisions(db(), ctx(), before.contextId as string);
      expect(Object.keys(pinnedBefore).sort()).toEqual(['stage3']);

      // A new revision of a domain the stage does not read leaves its context (and so a stored result) current.
      await saveAndActivate('lane_intent', { ...LANE_INTENT, lane_weights: { ...LANE_INTENT.lane_weights, CORE_AI_DATA: 10, LEGAL_REGTECH: 40 } });
      const afterOther = await resolveWorkspacePreferenceContext(db(), ctx(), STAGE_PREFERENCE_DOMAINS[stage]);
      expect(afterOther.contextId).toBe(before.contextId);

      // A new revision of a domain the stage reads does change it.
      await saveAndActivate('stage3', { ...STAGE3, mobility: { travel_max_pct: 20, living_travel_excluded_regions: ['Region A'] } });
      const afterOwn = await resolveWorkspacePreferenceContext(db(), ctx(), STAGE_PREFERENCE_DOMAINS[stage]);
      expect(afterOwn.contextId).not.toBe(before.contextId);
    },
  );

  it('refuses to save a registered domain that has no validator yet', async () => {
    await expect(saveWorkspacePreferenceRevision(db(), ctx(), {
      preferenceDomain: 'work_mode',
      schemaVersion: '1.0.0',
      preferenceValue: { schema_version: '1.0.0' },
      activate: true,
    })).rejects.toThrow(/no validator yet/);
  });
});
