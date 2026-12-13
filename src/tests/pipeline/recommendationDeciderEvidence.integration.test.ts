/**
 * Recommendation Decider: the ranking evidence columns exist only alongside a score (real PostgreSQL, decider v8).
 * Own fixture job, so the stored results here never leak into the other decider tests.
 */
import { DECIDER_VERSION } from "../../pipeline/deciderVersion.js";
import { ROLE_SHAPE_POLICY_VERSION } from "../../pipeline/roleShape.js";
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import pg from "pg";
import { runMigrations } from "../../db/migrate.js";
import { isLocalPostgresConnectionString, pgConnectionConfig } from "../../db/pgSsl.js";
import { COMPLETE_TEST_POSTING_DESCRIPTION, insertCompletePostingEvidence } from "../fixtures/completePostingEvidence.js";

const DB_URL = process.env.DATABASE_URL || "";
const isCI = isLocalPostgresConnectionString(DB_URL);
const skipReal = !DB_URL || !isCI;

let pool: pg.Pool;
let client: pg.PoolClient;
let schemaName = "";

async function q(sql: string, params?: any[]): Promise<pg.QueryResult> {
  return client.query(sql, params);
}

describe.skipIf(skipReal)("Recommendation Decider: ranking evidence columns exist only alongside a score (decider v8)", () => {
  const JOB_ID = "91000000-0000-0000-0000-0000000000e8";
  const VERSION_ID = "92000000-0000-0000-0000-0000000000e8";

  const seed = async () => {
    await q(
      `INSERT INTO canonical_jobs (
         id, company_name, normalized_title, canonical_url,
         processing_state, processing_status, gate_decision
       )
       VALUES ($1, 'EvidenceTestCo', 'Legacy Gate Decision', 'https://example.test/decider-evidence',
               'LANE_ROUTED', 'LANE_ROUTED', 'FAIL')
       ON CONFLICT (id)
       DO UPDATE SET processing_state = 'LANE_ROUTED', processing_status = 'LANE_ROUTED', gate_decision = 'FAIL'`,
      [JOB_ID]
    );

    await q(
      `INSERT INTO job_versions (id, canonical_job_id, content_hash, description_text, observed_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (id) DO NOTHING`,
      [VERSION_ID, JOB_ID, `recommendation-decider-evidence-${JOB_ID}`, COMPLETE_TEST_POSTING_DESCRIPTION]
    );

    await q(`DELETE FROM raw_job_observations WHERE job_version_id = $1`, [VERSION_ID]);
    const workspace = await q(`SELECT workspace_id::text AS workspace_id FROM canonical_jobs WHERE id = $1`, [JOB_ID]);
    await insertCompletePostingEvidence(client, {
      workspaceId: workspace.rows[0].workspace_id,
      jobVersionId: VERSION_ID,
      companyName: "EvidenceTestCo",
      title: "Legacy Gate Decision",
      sourceUrl: "https://example.test/decider-evidence",
      description: COMPLETE_TEST_POSTING_DESCRIPTION,
    });

    await q(`UPDATE canonical_jobs SET latest_job_version_id = $1, updated_at = NOW() WHERE id = $2`, [
      VERSION_ID,
      JOB_ID,
    ]);
  };

  beforeAll(async () => {
    pool = new pg.Pool(pgConnectionConfig(DB_URL));

    client = await pool.connect();
    schemaName = `rec_decider_${Date.now()}_${Math.floor(Math.random() * 100000)}`;

    await client.query(`CREATE SCHEMA IF NOT EXISTS ${schemaName}`);
    await client.query(`SET search_path TO ${schemaName}, public`);
    await runMigrations(client);
    await seed();
  });

  beforeEach(async () => {
    await seed();
  });

  afterAll(async () => {
    await client.query("RESET search_path").catch(() => undefined);
    if (schemaName) {
      await client.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`).catch(() => undefined);
    }
    client.release();
    await pool.end();
  });


  // Earlier tests leave stored results on the shared fixture job: start these from nothing stored.
  beforeEach(async () => {
    await q(
      `UPDATE canonical_jobs
          SET processing_state = 'LANE_ROUTED', gate_decision = 'FAIL', latest_deterministic_decision_id = NULL,
              recommendation_eligibility = NULL, recommendation_outcome = NULL, recommendation_decided_at = NULL,
              recommendation_requirement_score = NULL, recommendation_coverage_score = NULL, recommendation_evidence_completeness = NULL,
              recommendation_score_policy = NULL, recommendation_degree_asked_for = NULL,
              recommendation_role_signals = '[]'::jsonb, recommendation_evidence_confidence = NULL,
              latest_match_run_id = NULL, deterministic_match_score = NULL, deterministic_match_coverage = NULL
        WHERE id = $1`,
      [JOB_ID],
    );
  });
  const latestTrace = async () => {
    const res = await q(
      `SELECT decision_json FROM deterministic_decisions WHERE canonical_job_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
      [JOB_ID],
    );
    return (typeof res.rows[0].decision_json === "string" ? JSON.parse(res.rows[0].decision_json) : res.rows[0].decision_json) as any;
  };
  const storedEvidence = async () => (await q(
    `SELECT recommendation_outcome, recommendation_eligibility, recommendation_requirement_score, recommendation_score_policy,
            recommendation_degree_asked_for, recommendation_role_signals, recommendation_evidence_confidence
       FROM canonical_jobs WHERE id = $1`,
    [JOB_ID],
  )).rows[0];
  const integrity = async () => {
    const { reportRankingIntegrity } = await import("../../pipeline/rankingIntegrity.js");
    const workspace = await q(`SELECT workspace_id::text AS workspace_id FROM canonical_jobs WHERE id = $1`, [JOB_ID]);
    return reportRankingIntegrity(client, workspace.rows[0].workspace_id);
  };
  const expectNoEvidenceWithoutScore = async () => {
    const row = await storedEvidence();
    expect(row.recommendation_requirement_score).toBeNull();
    expect(row.recommendation_score_policy).toBeNull();
    expect(row.recommendation_degree_asked_for).toBeNull();
    expect(row.recommendation_role_signals).toEqual([]);
    expect(row.recommendation_evidence_confidence).toBeNull();
    expect((await integrity()).evidenceWithoutScore).toBe(0);
    return row;
  };

  it("a NEEDS_VERIFICATION job without a current match stores no policy, degree, signals or confidence; the trace keeps them", async () => {
    const { runRecommendationDecider } = await import("../../pipeline/recommendationDecider.js");
    await q(`UPDATE canonical_jobs SET gate_decision = 'NEEDS_VERIFICATION', normalized_title = 'Forward Deployed Engineer' WHERE id = $1`, [JOB_ID]);
    expect((await runRecommendationDecider(client)).errors).toBe(0);
    const row = await expectNoEvidenceWithoutScore();
    expect(row.recommendation_outcome).not.toBeNull();
    const trace = await latestTrace();
    expect(trace.trace.evidence_confidence).toMatchObject({ level: "NORMAL" });
    expect(trace.trace.role_downrank.signals.map((signal: { code: string }) => signal.code)).toContain("CUSTOMER_FACING_DELIVERY");
  });

  it("a HARD_REJECT job decides SKIP and stays clean, also after the gate cleared the columns (the production round trip)", async () => {
    const { runRecommendationDecider } = await import("../../pipeline/recommendationDecider.js");
    // What the writer of decider v7 left behind, then what the gate does on a HARD_REJECT: it clears the columns and the outcome.
    await q(
      `UPDATE canonical_jobs
          SET gate_decision = 'HARD_REJECT', normalized_title = 'Forward Deployed Engineer',
              recommendation_score_policy = 'old|policy', recommendation_degree_asked_for = 'old quote',
              recommendation_role_signals = '[{"code":"OLD"}]'::jsonb, recommendation_evidence_confidence = 'NORMAL'
        WHERE id = $1`,
      [JOB_ID],
    );
    expect((await integrity()).evidenceWithoutScore).toBe(1);
    await q(
      `UPDATE canonical_jobs
          SET latest_deterministic_decision_id = NULL, recommendation_eligibility = NULL, recommendation_outcome = NULL,
              recommendation_decided_at = NULL, recommendation_score_policy = NULL, recommendation_degree_asked_for = NULL,
              recommendation_role_signals = '[]'::jsonb, recommendation_evidence_confidence = NULL
        WHERE id = $1`,
      [JOB_ID],
    );
    expect((await runRecommendationDecider(client)).errors).toBe(0);
    const row = await expectNoEvidenceWithoutScore();
    expect(row).toMatchObject({ recommendation_outcome: "SKIP", recommendation_eligibility: "INELIGIBLE" });
    expect((await latestTrace()).trace.evidence_confidence).toMatchObject({ level: "NORMAL" });
  });

  const DIRTY = `recommendation_score_policy = 'old|policy', recommendation_degree_asked_for = 'old quote',
                 recommendation_role_signals = '[{"code":"OLD"}]'::jsonb, recommendation_evidence_confidence = 'NORMAL'`;
  const latestDeciderVersion = async () =>
    (await q(`SELECT decider_version FROM deterministic_decisions WHERE canonical_job_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`, [JOB_ID])).rows[0].decider_version;

  // The decider-version reassessment of a terminal job (stageTaskWorker DECIDE handler) runs with preserveStoredOutcome.
  it.each([
    ["HARD_REJECTED", "HARD_REJECT"],
    ["UNMATCHED", "PASS"],
  ])("a %s job with a stored outcome and stale evidence but no score is cleared by the reassessment, outcome unchanged", async (state, gate) => {
    const { runRecommendationDecider } = await import("../../pipeline/recommendationDecider.js");
    await q(`UPDATE canonical_jobs SET processing_state = $2, gate_decision = $3 WHERE id = $1`, [JOB_ID, state, gate]);
    expect((await runRecommendationDecider(client)).errors).toBe(0);
    const before = await storedEvidence();
    expect(before.recommendation_outcome).not.toBeNull();
    await q(`UPDATE canonical_jobs SET ${DIRTY} WHERE id = $1`, [JOB_ID]);
    expect((await integrity()).evidenceWithoutScore).toBe(1);

    const summary = await runRecommendationDecider(client, { jobVersionIds: [VERSION_ID], limit: 1, preserveStoredOutcome: true });
    expect(summary).toMatchObject({ errors: 0, outcomeConflicts: 0 });
    const after = await expectNoEvidenceWithoutScore();
    expect(after.recommendation_outcome).toBe(before.recommendation_outcome);
    expect(after.recommendation_eligibility).toBe(before.recommendation_eligibility);
    expect(await latestDeciderVersion()).toBe(DECIDER_VERSION);
  });

  it("a reassessment of a terminal job WITH a stored score keeps its four evidence columns", async () => {
    const { runRecommendationDecider } = await import("../../pipeline/recommendationDecider.js");
    await q(`UPDATE canonical_jobs SET processing_state = 'HARD_REJECTED', gate_decision = 'HARD_REJECT' WHERE id = $1`, [JOB_ID]);
    expect((await runRecommendationDecider(client)).errors).toBe(0);
    await q(`UPDATE canonical_jobs SET recommendation_requirement_score = 0.8, ${DIRTY} WHERE id = $1`, [JOB_ID]);
    const summary = await runRecommendationDecider(client, { jobVersionIds: [VERSION_ID], limit: 1, preserveStoredOutcome: true });
    expect(summary).toMatchObject({ errors: 0, outcomeConflicts: 0 });
    const row = await storedEvidence();
    expect(Number(row.recommendation_requirement_score)).toBeCloseTo(0.8, 3);
    expect(row).toMatchObject({
      recommendation_score_policy: "old|policy",
      recommendation_degree_asked_for: "old quote",
      recommendation_evidence_confidence: "NORMAL",
    });
    expect(row.recommendation_role_signals).toEqual([{ code: "OLD" }]);
  });

  it("a stored coverage alone does not carry the evidence columns: no score leaves them empty", async () => {
    const { runRecommendationDecider } = await import("../../pipeline/recommendationDecider.js");
    await q(
      `UPDATE canonical_jobs SET gate_decision = 'NEEDS_VERIFICATION', recommendation_coverage_score = 0.5, ${DIRTY} WHERE id = $1`,
      [JOB_ID],
    );
    expect((await runRecommendationDecider(client)).errors).toBe(0);
    await expectNoEvidenceWithoutScore();
  });

  it("a fresh score beside a stored coverage that is not recomputed gets the fresh score policy, not the stored one", async () => {
    const { runRecommendationDecider } = await import("../../pipeline/recommendationDecider.js");
    const workspace = await q(`SELECT workspace_id FROM canonical_jobs WHERE id = $1`, [JOB_ID]);
    const workspaceId = workspace.rows[0].workspace_id;
    const profile = await q(
      `INSERT INTO candidate_profiles (workspace_id, profile_key, display_name) VALUES ($1, 'cov_fixture', 'Cov Fixture') RETURNING id`,
      [workspaceId],
    );
    const profileVersion = await q(
      `INSERT INTO profile_versions (workspace_id, candidate_profile_id, version_number, schema_version, source_hash, status)
       VALUES ($1, $2, 1, '2.3.0', $3, 'ACTIVE') RETURNING id`,
      [workspaceId, profile.rows[0].id, "f".repeat(64)],
    );
    const identity = await q(
      `INSERT INTO requirement_set_identities (workspace_id, canonical_job_id, identity_hash, job_content_hash, deterministic_extractor_version, quoted_extractor_version, quoted_prompt_hash, normalizer_hash)
       VALUES ($1, $2, 'cov-identity', 'h', 'v', 'v', 'p', 'n') RETURNING id`,
      [workspaceId, JOB_ID],
    );
    const set = await q(
      `INSERT INTO requirement_sets (workspace_id, requirement_identity_id, canonical_job_id, job_version_id, revision_number, source_type)
       VALUES ($1, $2, $3, $4, 1, 'EXTRACTED') RETURNING id`,
      [workspaceId, identity.rows[0].id, JOB_ID, VERSION_ID],
    );
    await q(`UPDATE job_versions SET active_requirement_set_id = $2 WHERE id = $1`, [VERSION_ID, set.rows[0].id]);
    const hash = await q(`SELECT content_hash FROM job_versions WHERE id = $1`, [VERSION_ID]);
    const run = await q(
      `INSERT INTO match_runs (workspace_id, canonical_job_id, job_version_id, profile_version_id, requirement_set_id, job_content_hash, context_fingerprint,
                               status, requirement_count, matched_count, coverage_score, overall_match_score)
       VALUES ($1, $2, $3, $4, $5, $6, 'cov-fp', 'COMPLETED', 8, 8, 100, 80) RETURNING id`,
      [workspaceId, JOB_ID, VERSION_ID, profileVersion.rows[0].id, set.rows[0].id, hash.rows[0].content_hash],
    );
    await q(
      `UPDATE canonical_jobs SET latest_match_run_id = $2, deterministic_match_score = 80, deterministic_match_coverage = NULL,
              recommendation_coverage_score = 0.5, recommendation_score_policy = NULL,
              profile_match_status = 'POSITIVE_MATCH', gate_decision = 'PASS', normalized_title = 'Data Scientist',
              workplace_type = 'REMOTE', workability_facts = '{"employment_type":"PERMANENT"}'::jsonb WHERE id = $1`,
      [JOB_ID, run.rows[0].id],
    );
    expect((await runRecommendationDecider(client)).errors).toBe(0);
    const row = await storedEvidence();
    expect(row.recommendation_requirement_score).not.toBeNull();
    expect(row.recommendation_score_policy).toMatch(new RegExp(`\\|${ROLE_SHAPE_POLICY_VERSION}$`));
    expect(row.recommendation_evidence_confidence).not.toBeNull();
  });
});
