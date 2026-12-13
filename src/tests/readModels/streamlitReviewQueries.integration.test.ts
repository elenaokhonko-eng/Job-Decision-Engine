import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import crypto from "node:crypto";
import express from "express";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

import { createApiV2Router } from "../../api/v2/router.js";

import { runMigrations } from "../../db/migrate.js";
import { isLocalPostgresConnectionString, pgConnectionConfig } from "../../db/pgSsl.js";
import { CLOSING_DATE_STREAMLIT_LISTS, LEAD_FREE_MEMBERSHIPS, closingDateJobsInListOrQueue } from "../../tasks/integrityZeroChecks.js";
import { resolveWorkspaceContext, type WorkspaceContext } from "../../workspace/context.js";
import { blockedLinkReason, loadJobBoardHosts } from "../../ingestion/availabilityCheckLinks.js";
import { findRecheckCandidate } from "../../tasks/availabilityRecheck.js";

// Runs the Streamlit Review, Verify-then-apply, Track and Apply Now read-model
// queries against a migrated schema with seeded jobs. Fixtures are synthetic.
const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "";
const skipReal = !databaseUrl || !isLocalPostgresConnectionString(databaseUrl);
const streamlitAppPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../streamlit_app.py");

function streamlitQuery(name: string): string {
  const source = readFileSync(streamlitAppPath, "utf8");
  const pattern = new RegExp(`${name}\\s*=\\s*"""([\\s\\S]*?)"""`);
  const query = pattern.exec(source)?.[1];
  if (!query) throw new Error(`Streamlit read-model query ${name} was not found.`);
  let parameterIndex = 0;
  return query.replace(/%s/g, () => `$${++parameterIndex}`);
}

/** Every field the Streamlit job review panel reads from these queries. */
const REVIEW_PANEL_COLUMNS = [
  "workspace_id", "canonical_job_id", "job_version_id", "title", "company", "canonical_url",
  "source", "primary_lane", "processing_state", "gate_status", "rejection_codes",
  "gate_evidence_quotes", "workability_facts", "recommendation_eligibility",
  "recommendation_outcome", "deterministic_match_score", "deterministic_match_coverage",
  "recommendation_evidence_completeness", "nd_friendly_score", "politics_stress_score",
  "sensory_overload_index", "next_action", "evaluation_summary", "eval_provider",
  "eval_is_fallback", "version_mismatch", "current_artifact_status", "current_artifact_reason",
  "application_readiness", "readiness_status", "readiness_reason_codes",
];

interface SeedOptions {
  readonly title: string;
  readonly gate: "PASS" | "NEEDS_VERIFICATION";
  readonly gateCodes?: readonly string[];
  readonly gateQuotes?: readonly string[];
  readonly eligibility: "ELIGIBLE" | "VERIFY";
  readonly outcome: "REVIEW" | "TRACK";
  readonly readiness: "READY" | "NEEDS_VERIFICATION";
  /** false leaves the job without a current match run (MATCH_STALE). */
  readonly matched?: boolean;
  /** Stored adjusted score and raw score written to canonical_jobs (migration 121), for ordering checks. */
  readonly scores?: { readonly adjusted: number; readonly raw: number };
}

let pool: pg.Pool | undefined;
let client: pg.PoolClient | undefined;
let schemaName = "";
let context: WorkspaceContext | undefined;
let profileVersionId = "";
let policySnapshotId = "";

function db(): pg.PoolClient {
  if (!client) throw new Error("The Streamlit review query test client is not initialized.");
  return client;
}

function workspace(): WorkspaceContext {
  if (!context) throw new Error("The Streamlit review query test workspace is not initialized.");
  return context;
}

async function seedJob(options: SeedOptions): Promise<{ canonicalJobId: string; jobVersionId: string }> {
  const database = db();
  const { workspaceId, userId } = workspace();
  const matched = options.matched ?? true;
  const canonical = await database.query<{ id: string }>(
    `INSERT INTO canonical_jobs (
       workspace_id, company_name, normalized_title, canonical_url,
       location_summary, workplace_type, employment_type, primary_lane,
       processing_state, processing_status, gate_decision,
       recommendation_eligibility, recommendation_outcome
     ) VALUES ($1, 'Review Query Fixture Co', $2, $3, 'Singapore', 'UNKNOWN', 'PERMANENT',
       'CORE_AI_DATA', 'MATCHED', 'MATCHED', $4, $5, $6)
     RETURNING id`,
    [
      workspaceId, options.title, `https://example.test/review-query/${crypto.randomUUID()}`,
      options.gate, options.eligibility, options.outcome,
    ],
  );
  const canonicalJobId = canonical.rows[0]!.id;
  const jobContentHash = `job-content-${crypto.randomUUID()}`;
  const evidenceRevisionHash = "e".repeat(64);
  const jobVersion = await database.query<{ id: string }>(
    `INSERT INTO job_versions (
       workspace_id, canonical_job_id, version_number, content_hash,
       description_text, observed_at, evidence_revision_hash,
       availability_status, availability_evidence, availability_verified_at,
       availability_recheck_at
     ) VALUES ($1, $2, 1, $3, 'Synthetic review-query fixture posting.', NOW(), $4,
       'OPEN', $5::jsonb, '2098-01-01T00:00:00Z', '2099-01-01T00:00:00Z')
     RETURNING id`,
    [
      workspaceId, canonicalJobId, jobContentHash, evidenceRevisionHash,
      JSON.stringify({ status: "OPEN", verification_method: "TEST_FIXTURE", reason_code: "SOURCE_CONFIRMED", evidence: [] }),
    ],
  );
  const jobVersionId = jobVersion.rows[0]!.id;
  await database.query(
    `INSERT INTO gate_decisions (
       workspace_id, canonical_job_id, job_version_id, decision,
       rejection_codes, evidence_quotes, workability_facts
     ) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, '{}'::jsonb)`,
    [
      workspaceId, canonicalJobId, jobVersionId, options.gate,
      JSON.stringify(options.gateCodes ?? []), JSON.stringify(options.gateQuotes ?? []),
    ],
  );
  await database.query(
    `UPDATE canonical_jobs SET latest_job_version_id = $1, description_quality_status = 'COMPLETE'
     WHERE workspace_id = $2 AND id = $3`,
    [jobVersionId, workspaceId, canonicalJobId],
  );
  if (options.scores) {
    await database.query(
      `UPDATE canonical_jobs
          SET recommendation_requirement_score = $1, deterministic_match_score = $2,
              recommendation_score_policy = 'fixture-match|role_shape_v1'
        WHERE workspace_id = $3 AND id = $4`,
      [options.scores.adjusted, options.scores.raw, workspaceId, canonicalJobId],
    );
  }
  if (!matched) return { canonicalJobId, jobVersionId };

  const requirementIdentity = await database.query<{ id: string }>(
    `INSERT INTO requirement_set_identities (
       workspace_id, canonical_job_id, identity_hash, job_content_hash,
       deterministic_extractor_version, quoted_extractor_version,
       quoted_prompt_hash, normalizer_hash, quoted_enabled
     ) VALUES ($1, $2, $3, $4, 'deterministic-test-v1', 'quoted-test-v1',
       'quoted-prompt-test-v1', 'normalizer-test-v1', FALSE)
     RETURNING id`,
    [workspaceId, canonicalJobId, `identity-${crypto.randomUUID()}`, jobContentHash],
  );
  const requirementSet = await database.query<{ id: string }>(
    `INSERT INTO requirement_sets (
       workspace_id, requirement_identity_id, canonical_job_id, job_version_id,
       revision_number, source_type, created_by_user_id
     ) VALUES ($1, $2, $3, $4, 1, 'EXTRACTED', $5)
     RETURNING id`,
    [workspaceId, requirementIdentity.rows[0]!.id, canonicalJobId, jobVersionId, userId],
  );
  const requirementSetId = requirementSet.rows[0]!.id;
  await database.query(
    `UPDATE job_versions SET active_requirement_set_id = $1 WHERE workspace_id = $2 AND id = $3`,
    [requirementSetId, workspaceId, jobVersionId],
  );
  const matchRun = await database.query<{ id: string }>(
    `INSERT INTO match_runs (
       workspace_id, canonical_job_id, job_version_id, profile_version_id,
       requirement_set_id, job_content_hash, context_fingerprint, status,
       requirement_count, matched_count, completed_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'COMPLETED', 1, 1, NOW())
     RETURNING id`,
    [
      workspaceId, canonicalJobId, jobVersionId, profileVersionId, requirementSetId,
      jobContentHash, `match-context-${crypto.randomUUID()}`,
    ],
  );
  const matchRunId = matchRun.rows[0]!.id;
  await database.query(
    `INSERT INTO raw_job_observations (
       workspace_id, source_name, source_external_id, source_url,
       company_name, title, description_raw, raw_payload, raw_payload_hash, job_version_id
     ) VALUES ($1, 'GREENHOUSE', $2, $3, 'Review Query Fixture Co', $4,
       'Synthetic review-query fixture posting.', '{}'::jsonb, $5, $6)`,
    [
      workspaceId, `review-query-${crypto.randomUUID()}`,
      `https://boards.greenhouse.io/example/jobs/${crypto.randomUUID()}`, options.title,
      crypto.randomBytes(32).toString("hex"), jobVersionId,
    ],
  );
  const availabilityReference = await database.query<{ value: string }>(
    `SELECT 'availability_verification_v1:'
      || to_char(availability_verified_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      || ':'
      || to_char(availability_recheck_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS value
     FROM job_versions WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, jobVersionId],
  );
  const readinessFingerprint = crypto.randomBytes(32).toString("hex");
  const expiresAt = "2099-01-01T00:00:00.000Z";
  const unresolved = options.readiness === "NEEDS_VERIFICATION";
  const readiness = {
    schema_version: "application_readiness_v1",
    status: options.readiness,
    reason_codes: unresolved ? ["WORK_MODE_UNVERIFIED"] : [],
    checks: [
      {
        key: "AVAILABILITY", status: "MET", importance: "MUST", reason_code: null,
        rationale: "Fixture availability evidence is current.", evidence_keys: [],
        policy_reference: availabilityReference.rows[0]?.value,
        assessed_at: "2098-01-01T00:00:00.000Z", expires_at: expiresAt,
      },
      ...(unresolved
        ? [{
          key: "WORKABILITY", status: "NEEDS_VERIFICATION", importance: "MUST",
          reason_code: "WORK_MODE_UNVERIFIED", rationale: "Fixture work mode is not stated.",
          evidence_keys: [], policy_reference: null,
          assessed_at: "2098-01-01T00:00:00.000Z", expires_at: expiresAt,
        }]
        : []),
    ],
    canonical_job_id: canonicalJobId,
    job_version_id: jobVersionId,
    profile_version_id: profileVersionId,
    requirement_set_id: requirementSetId,
    match_run_id: matchRunId,
    preference_context_id: null,
    policy_snapshot_id: policySnapshotId,
    policy_version: "fixture-policy-v1",
    qualification_comparator_version: "experience_scope_v2",
    evidence_revision_hash: evidenceRevisionHash,
    readiness_fingerprint: readinessFingerprint,
    evaluated_at: "2098-01-01T00:00:00.000Z",
    expires_at: expiresAt,
  };
  const decision = await database.query<{ id: string }>(
    `INSERT INTO deterministic_decisions (
       workspace_id, canonical_job_id, job_version_id, match_run_id,
       policy_snapshot_id, decision_hash, decision_json,
       recommendation_eligibility, recommendation_outcome, context_fingerprint,
       created_by_user_id, preference_user_id, preference_context_id,
       readiness_json, evidence_revision_hash, readiness_fingerprint
     ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, NULL, NULL, $12::jsonb, $13, $14)
     RETURNING id`,
    [
      workspaceId, canonicalJobId, jobVersionId, matchRunId, policySnapshotId,
      `decision-hash-${crypto.randomUUID()}`,
      JSON.stringify({ trace: { notes: ["Synthetic fixture decision."] } }),
      options.eligibility, options.outcome, `decision-context-${crypto.randomUUID()}`, userId,
      JSON.stringify(readiness), evidenceRevisionHash, readinessFingerprint,
    ],
  );
  await database.query(
    `UPDATE canonical_jobs SET latest_match_run_id = $1, latest_deterministic_decision_id = $2
     WHERE workspace_id = $3 AND id = $4`,
    [matchRunId, decision.rows[0]!.id, workspaceId, canonicalJobId],
  );
  return { canonicalJobId, jobVersionId };
}

/**
 * Gives a seeded, matched job a current AI evaluation and a Stage 3 ranking snapshot with the given overall rank, so
 * v_apply_now_jobs_stage3_scoped exposes a non-null overall_rank_score for it.
 */
async function seedRankingSnapshot(canonicalJobId: string, overallRank: number, topTenReady = false): Promise<void> {
  const database = db();
  const { workspaceId } = workspace();
  const context = await database.query<{
    job_version_id: string; match_run_id: string; decision_id: string; content_hash: string; context_fingerprint: string;
  }>(
    `SELECT job.latest_job_version_id AS job_version_id, job.latest_match_run_id AS match_run_id,
            job.latest_deterministic_decision_id AS decision_id, version.content_hash,
            decision.context_fingerprint
       FROM canonical_jobs job
       JOIN job_versions version ON version.id = job.latest_job_version_id
       JOIN deterministic_decisions decision ON decision.id = job.latest_deterministic_decision_id
      WHERE job.workspace_id = $1 AND job.id = $2`,
    [workspaceId, canonicalJobId],
  );
  const row = context.rows[0]!;
  const evaluation = await database.query<{ id: string }>(
    `INSERT INTO ai_evaluations (
       workspace_id, canonical_job_id, job_version_id, profile_version_id, match_run_id,
       deterministic_decision_id, job_content_hash, context_fingerprint, prompt_id, prompt_version
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'job_evaluation', '1') RETURNING id`,
    [workspaceId, canonicalJobId, row.job_version_id, profileVersionId, row.match_run_id, row.decision_id,
      row.content_hash, row.context_fingerprint],
  );
  await database.query(
    `INSERT INTO job_ranking_snapshots (
       workspace_id, canonical_job_id, job_version_id, profile_version_id, match_run_id,
       deterministic_decision_id, ai_evaluation_id, ranking_policy_version, context_fingerprint,
       overall_rank_score, ranking_confidence,
       requirement_fit_score, requirement_coverage_score, evidence_completeness_score, lane_confidence_score,
       is_top_ten_ready, policy_recheck_required
     ) VALUES ($1, $2, $3, $4, $5, $6, $7,
       (SELECT MAX(policy_version) FROM ranking_policies WHERE workspace_id = $1), $8, $9, 90,
       CASE WHEN $10::boolean THEN 80 END, CASE WHEN $10::boolean THEN 80 END, CASE WHEN $10::boolean THEN 80 END,
       CASE WHEN $10::boolean THEN 80 END, $10::boolean, NOT $10::boolean)`,
    [workspaceId, canonicalJobId, row.job_version_id, profileVersionId, row.match_run_id, row.decision_id,
      evaluation.rows[0]!.id, row.context_fingerprint, overallRank, topTenReady],
  );
}

function rowFor<T extends { canonical_job_id: string }>(rows: readonly T[], canonicalJobId: string): T | undefined {
  return rows.find((row) => row.canonical_job_id === canonicalJobId);
}

describe.skipIf(skipReal)("Streamlit review and verification read-model queries (PostgreSQL)", () => {
  // Defined here, run after the seeding of the first test through its own seed: a passed closing date hides.
  const passedDate = async () => {
    const database = db();
    const { workspaceId } = workspace();
    const job = await seedJob({ title: "closing date fixture", gate: "NEEDS_VERIFICATION", gateCodes: ["GATE_UNKNOWN_WORK_MODE"],
      eligibility: "VERIFY", outcome: "REVIEW", readiness: "NEEDS_VERIFICATION" });
    const listed = async (name: string) =>
      (await database.query<{ canonical_job_id: string }>(streamlitQuery(name), [workspaceId])).rows
        .some((row) => row.canonical_job_id === job.canonicalJobId);
    const hiddenCount = async () =>
      (await database.query<{ awaiting_count: number }>(streamlitQuery("VERIFY_HIDDEN_BY_CLOSING_DATE_COUNT_QUERY"), [workspaceId]))
        .rows[0]!.awaiting_count;
    return { database, workspaceId, job, listed, hiddenCount };
  };

  beforeAll(async () => {
    pool = new pg.Pool(pgConnectionConfig(databaseUrl));
    client = await pool.connect();
    schemaName = `streamlit_review_${crypto.randomUUID().replaceAll("-", "")}`;
    await client.query(`CREATE SCHEMA ${schemaName}`);
    await client.query(`SET search_path TO ${schemaName}, public`);
    await runMigrations(client);
    context = await resolveWorkspaceContext(client);

    const profile = await client.query<{ id: string }>(
      `INSERT INTO candidate_profiles (workspace_id, profile_key, display_name)
       VALUES ($1, $2, 'Review Query Fixture Candidate') RETURNING id`,
      [context.workspaceId, `review-query-${crypto.randomUUID()}`],
    );
    const profileVersion = await client.query<{ id: string }>(
      `INSERT INTO profile_versions (
         workspace_id, candidate_profile_id, version_number, schema_version,
         source_hash, status, effective_at
       ) VALUES ($1, $2, 1, '2.2.0', $3, 'ACTIVE', NOW()) RETURNING id`,
      [context.workspaceId, profile.rows[0]!.id, `profile-${crypto.randomUUID()}`],
    );
    profileVersionId = profileVersion.rows[0]!.id;
    const policyRevisions = await client.query<{ config_key: string; config_revision_id: string }>(
      `SELECT definition.config_key, active.config_revision_id
       FROM config_active_revisions active
       JOIN config_definitions definition ON definition.id = active.config_definition_id
       WHERE definition.workspace_id = $1
         AND definition.config_key IN ('decision_policy', 'evidence_strength')`,
      [context.workspaceId],
    );
    const policySnapshot = await client.query<{ id: string }>(
      `INSERT INTO workspace_policy_snapshots (
         workspace_id, snapshot_hash, decision_policy_config_revision_id,
         evidence_strength_policy_config_revision_id, resolved_snapshot
       ) VALUES ($1, $2, $3, $4, '{}'::jsonb) RETURNING id`,
      [
        context.workspaceId,
        `policy-${crypto.randomUUID()}`,
        policyRevisions.rows.find((row) => row.config_key === "decision_policy")?.config_revision_id ?? null,
        policyRevisions.rows.find((row) => row.config_key === "evidence_strength")?.config_revision_id ?? null,
      ],
    );
    policySnapshotId = policySnapshot.rows[0]!.id;
  });

  afterAll(async () => {
    if (client) {
      await client.query("RESET search_path").catch(() => undefined);
      if (schemaName) await client.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`).catch(() => undefined);
      client.release();
      client = undefined;
    }
    await pool?.end();
    pool = undefined;
  });

  it("returns every REVIEW job with Apply Now membership from the Stage 3 view, and the widened verify/track columns", async () => {
    const database = db();
    const { workspaceId } = workspace();

    const ready = await seedJob({
      title: "Ready Review Fixture", gate: "PASS", eligibility: "ELIGIBLE", outcome: "REVIEW", readiness: "READY",
    });
    const verify = await seedJob({
      title: "Verify Review Fixture",
      gate: "NEEDS_VERIFICATION",
      gateCodes: ["NEEDS_VERIFICATION", "GATE_UNKNOWN_WORK_MODE"],
      gateQuotes: ["Work arrangement to be discussed."],
      eligibility: "VERIFY",
      outcome: "REVIEW",
      readiness: "NEEDS_VERIFICATION",
    });
    const stale = await seedJob({
      title: "Stale Review Fixture", gate: "PASS", eligibility: "ELIGIBLE", outcome: "REVIEW",
      readiness: "READY", matched: false,
    });
    const track = await seedJob({
      title: "Track Fixture", gate: "PASS", eligibility: "VERIFY", outcome: "TRACK", readiness: "NEEDS_VERIFICATION",
    });

    const applyNow = await database.query<{ canonical_job_id: string }>(
      streamlitQuery("APPLY_NOW_JOBS_QUERY"), [workspaceId],
    );
    const applyNowIds = new Set(applyNow.rows.map((row) => row.canonical_job_id));

    const review = await database.query<Record<string, unknown> & { canonical_job_id: string }>(
      streamlitQuery("REVIEW_JOBS_QUERY"), [workspaceId],
    );
    const reviewColumns = review.fields.map((field) => field.name);
    for (const column of [...REVIEW_PANEL_COLUMNS, "in_apply_now", "blocked_task_count"]) {
      expect(reviewColumns).toContain(column);
    }
    expect(review.rows.map((row) => row.canonical_job_id).sort()).toEqual(
      [ready.canonicalJobId, verify.canonicalJobId, stale.canonicalJobId].sort(),
    );
    for (const row of review.rows) {
      expect(row.recommendation_outcome).toBe("REVIEW");
      expect(typeof row.in_apply_now).toBe("boolean");
      // Membership is exactly what the app's Apply Now query returns.
      expect(row.in_apply_now).toBe(applyNowIds.has(row.canonical_job_id));
    }
    expect(rowFor(review.rows, ready.canonicalJobId)?.in_apply_now).toBe(true);
    expect(rowFor(review.rows, ready.canonicalJobId)?.readiness_status).toBe("READY");
    const staleRow = rowFor(review.rows, stale.canonicalJobId);
    expect(staleRow?.current_artifact_status).toBe("MATCH_STALE");
    expect(staleRow?.in_apply_now).toBe(false);
    const verifyReviewRow = rowFor(review.rows, verify.canonicalJobId);
    expect(verifyReviewRow?.in_apply_now).toBe(false);
    expect(verifyReviewRow?.gate_status).toBe("NEEDS_VERIFICATION");
    expect(verifyReviewRow?.rejection_codes).toEqual(["NEEDS_VERIFICATION", "GATE_UNKNOWN_WORK_MODE"]);
    expect(verifyReviewRow?.readiness_reason_codes).toEqual(["WORK_MODE_UNVERIFIED"]);

    const verifyRows = await database.query<Record<string, unknown> & { canonical_job_id: string }>(
      streamlitQuery("VERIFY_THEN_APPLY_JOBS_QUERY"), [workspaceId],
    );
    const verifyColumns = verifyRows.fields.map((field) => field.name);
    for (const column of [...REVIEW_PANEL_COLUMNS, "blocked_task_count"]) {
      expect(verifyColumns).toContain(column);
    }
    expect(verifyRows.rows.map((row) => row.canonical_job_id)).toEqual([verify.canonicalJobId]);
    const verifyRow = verifyRows.rows[0]!;
    expect(verifyRow).toMatchObject({
      processing_state: "MATCHED",
      gate_status: "NEEDS_VERIFICATION",
      gate_evidence_quotes: ["Work arrangement to be discussed."],
      recommendation_eligibility: "VERIFY",
      readiness_status: "NEEDS_VERIFICATION",
      evaluation_summary: null,
    });
    expect(
      (verifyRow.application_readiness as { checks: { key: string }[] }).checks.map((check) => check.key),
    ).toContain("WORKABILITY");

    const trackRows = await database.query<Record<string, unknown> & { canonical_job_id: string }>(
      streamlitQuery("TRACK_JOBS_QUERY"), [workspaceId],
    );
    const trackColumns = trackRows.fields.map((field) => field.name);
    for (const column of [...REVIEW_PANEL_COLUMNS, "deterministic_trace_notes"]) {
      expect(trackColumns).toContain(column);
    }
    expect(trackRows.rows.map((row) => row.canonical_job_id)).toEqual([track.canonicalJobId]);
    expect(trackRows.rows[0]).toMatchObject({
      processing_state: "MATCHED",
      gate_status: "PASS",
      rejection_codes: [],
      recommendation_eligibility: "VERIFY",
      recommendation_outcome: "TRACK",
      readiness_status: "NEEDS_VERIFICATION",
      readiness_reason_codes: ["WORK_MODE_UNVERIFIED"],
    });
  });

  it("hides REVIEW jobs whose posting is not confirmed open, and counts them so nothing disappears silently", async () => {
    const database = db();
    const { workspaceId } = workspace();
    const reviewIds = async () => (await database.query<{ canonical_job_id: string }>(
      streamlitQuery("REVIEW_JOBS_QUERY"), [workspaceId],
    )).rows.map((row) => row.canonical_job_id);
    const awaiting = async () => (await database.query<{ awaiting_count: number }>(
      streamlitQuery("REVIEW_AWAITING_AVAILABILITY_COUNT_QUERY"), [workspaceId],
    )).rows[0]!.awaiting_count;
    const allReview = async () => Number((await database.query<{ n: string }>(
      `SELECT COUNT(*) AS n FROM v_canonical_shortlist_scoped
       WHERE workspace_id = $1 AND recommendation_outcome = 'REVIEW'`, [workspaceId],
    )).rows[0]!.n);

    const awaitingBefore = await awaiting();
    const seed = (title: string) => seedJob({
      title, gate: "PASS", eligibility: "ELIGIBLE", outcome: "REVIEW", readiness: "READY",
    });
    const open = await seed("Availability Open Fixture");
    const windowRanOut = await seed("Availability Window Ran Out Fixture");
    const closed = await seed("Availability Closed Fixture");
    const neverChecked = await seed("Availability Never Checked Fixture");
    await database.query(
      `UPDATE job_versions SET availability_recheck_at = NOW() - INTERVAL '1 hour' WHERE id = $1`,
      [windowRanOut.jobVersionId],
    );
    await database.query(`UPDATE job_versions SET availability_status = 'CLOSED' WHERE id = $1`, [closed.jobVersionId]);
    await database.query(
      `UPDATE job_versions SET availability_status = NULL, availability_verified_at = NULL, availability_recheck_at = NULL WHERE id = $1`,
      [neverChecked.jobVersionId],
    );

    const visible = await reviewIds();
    expect(visible).toContain(open.canonicalJobId);
    for (const hidden of [windowRanOut, closed, neverChecked]) expect(visible).not.toContain(hidden.canonicalJobId);
    expect(await awaiting()).toBe(awaitingBefore + 3);
    // List plus count account for every REVIEW job.
    expect(visible.length + (await awaiting())).toBe(await allReview());
  });
  it("hides TRACK jobs whose posting is not confirmed open, and counts them so nothing disappears silently", async () => {
    const database = db();
    const { workspaceId } = workspace();
    const trackIds = async () => (await database.query<{ canonical_job_id: string }>(
      streamlitQuery("TRACK_JOBS_QUERY"), [workspaceId],
    )).rows.map((row) => row.canonical_job_id);
    const awaiting = async () => (await database.query<{ awaiting_count: number }>(
      streamlitQuery("TRACK_AWAITING_AVAILABILITY_COUNT_QUERY"), [workspaceId],
    )).rows[0]!.awaiting_count;
    const allTrack = async () => Number((await database.query<{ n: string }>(
      `SELECT COUNT(*) AS n FROM v_track_jobs_scoped WHERE workspace_id = $1`, [workspaceId],
    )).rows[0]!.n);

    const awaitingBefore = await awaiting();
    const seed = (title: string) => seedJob({
      title, gate: "PASS", eligibility: "VERIFY", outcome: "TRACK", readiness: "NEEDS_VERIFICATION",
    });
    const open = await seed("Track Availability Open Fixture");
    const windowRanOut = await seed("Track Availability Window Ran Out Fixture");
    const closed = await seed("Track Availability Closed Fixture");
    const neverChecked = await seed("Track Availability Never Checked Fixture");
    await database.query(
      `UPDATE job_versions SET availability_recheck_at = NOW() - INTERVAL '1 hour' WHERE id = $1`,
      [windowRanOut.jobVersionId],
    );
    await database.query(`UPDATE job_versions SET availability_status = 'CLOSED' WHERE id = $1`, [closed.jobVersionId]);
    await database.query(
      `UPDATE job_versions SET availability_status = NULL, availability_verified_at = NULL, availability_recheck_at = NULL WHERE id = $1`,
      [neverChecked.jobVersionId],
    );

    const visible = await trackIds();
    expect(visible).toContain(open.canonicalJobId);
    for (const hidden of [windowRanOut, closed, neverChecked]) expect(visible).not.toContain(hidden.canonicalJobId);
    expect(await awaiting()).toBe(awaitingBefore + 3);
    expect(visible.length + (await awaiting())).toBe(await allTrack());
  });

  it("orders Review, Verify, Track and Apply Now by the stored adjusted score, not the raw score, and exposes the evidence columns", async () => {
    const database = db();
    const { workspaceId } = workspace();
    // In each pair the raw order and the adjusted order are opposite: a sort on the raw score fails this test.
    const pair = async (
      label: string,
      base: Omit<SeedOptions, "title" | "scores">,
    ) => {
      const highRawPenalised = await seedJob({ ...base, title: `${label} High Raw Penalised`, scores: { adjusted: 0.5, raw: 80 } });
      const lowRawClean = await seedJob({ ...base, title: `${label} Low Raw Clean`, scores: { adjusted: 0.7, raw: 60 } });
      return { highRawPenalised: highRawPenalised.canonicalJobId, lowRawClean: lowRawClean.canonicalJobId };
    };
    const orderOf = async (queryName: string, ids: readonly string[]) => (
      await database.query<{ canonical_job_id: string }>(streamlitQuery(queryName), [workspaceId])
    ).rows.map((row) => row.canonical_job_id).filter((id) => ids.includes(id));

    const review = await pair("Ranking Review", { gate: "PASS", eligibility: "ELIGIBLE", outcome: "REVIEW", readiness: "READY" });
    const verify = await pair("Ranking Verify", {
      gate: "NEEDS_VERIFICATION", gateCodes: ["NEEDS_VERIFICATION"], eligibility: "VERIFY", outcome: "REVIEW", readiness: "NEEDS_VERIFICATION",
    });
    const track = await pair("Ranking Track", { gate: "PASS", eligibility: "VERIFY", outcome: "TRACK", readiness: "NEEDS_VERIFICATION" });

    expect(await orderOf("REVIEW_JOBS_QUERY", Object.values(review))).toEqual([review.lowRawClean, review.highRawPenalised]);
    expect(await orderOf("VERIFY_THEN_APPLY_JOBS_QUERY", Object.values(verify))).toEqual([verify.lowRawClean, verify.highRawPenalised]);
    expect(await orderOf("TRACK_JOBS_QUERY", Object.values(track))).toEqual([track.lowRawClean, track.highRawPenalised]);
    // Apply Now orders by the stage 3 rank first and the stored adjusted score next; both review-ready jobs tie on rank here.
    expect(await orderOf("APPLY_NOW_JOBS_QUERY", Object.values(review))).toEqual([review.lowRawClean, review.highRawPenalised]);

    // The evidence columns reach every list from v_job_ranking_scoped.
    await database.query(
      `UPDATE canonical_jobs
          SET recommendation_degree_asked_for = 'A master''s degree is required.',
              recommendation_role_signals = '[{"code":"DEGREE_GAP_FLAGGED","penalty":0.06,"source":"DESCRIPTION","quote":"A master''s degree is required."}]'::jsonb,
              recommendation_evidence_confidence = 'LOW'
        WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, review.highRawPenalised],
    );
    const shortlist = await database.query<Record<string, unknown> & { canonical_job_id: string }>(
      streamlitQuery("SHORTLIST_READ_MODEL_QUERY"), [workspaceId, 5000],
    );
    expect(shortlist.fields.map((field) => field.name)).toEqual(expect.arrayContaining(["ranking_score", "raw_match_score", "degree_asked_for", "role_signals", "evidence_confidence"]));
    expect(Number(rowFor(shortlist.rows, review.highRawPenalised)?.ranking_score)).toBeCloseTo(0.5, 3);
    for (const name of ["REVIEW_JOBS_QUERY", "APPLY_NOW_JOBS_QUERY", "VERIFY_THEN_APPLY_JOBS_QUERY", "TRACK_JOBS_QUERY"]) {
      const result = await database.query<Record<string, unknown> & { canonical_job_id: string }>(streamlitQuery(name), [workspaceId]);
      const columns = result.fields.map((field) => field.name);
      for (const column of ["ranking_score", "raw_match_score", "score_policy", "degree_asked_for", "role_signals", "evidence_confidence"]) {
        expect(columns, `${name} selects ${column}`).toContain(column);
      }
      const row = rowFor(result.rows, review.highRawPenalised);
      if (name === "VERIFY_THEN_APPLY_JOBS_QUERY" || name === "TRACK_JOBS_QUERY") {
        expect(row, `${name} does not list a REVIEW-ready job`).toBeUndefined();
        continue;
      }
      expect(Number(row?.ranking_score)).toBeCloseTo(0.5, 3);
      expect(Number(row?.raw_match_score)).toBe(80);
      expect(row?.degree_asked_for).toBe("A master's degree is required.");
      expect(row?.evidence_confidence).toBe("LOW");
      expect(row?.role_signals).toEqual([expect.objectContaining({ code: "DEGREE_GAP_FLAGGED" })]);
    }
  });

  it("Apply Now orders by the Stage 3 overall rank first and the stored adjusted score next, with differing ranks", async () => {
    const database = db();
    const { workspaceId } = workspace();
    const seed = async (title: string, scores: { adjusted: number; raw: number }, overallRank: number) => {
      const job = await seedJob({
        title, gate: "PASS", eligibility: "ELIGIBLE", outcome: "REVIEW", readiness: "READY", scores,
      });
      await seedRankingSnapshot(job.canonicalJobId, overallRank);
      return job.canonicalJobId;
    };
    const applyNowRows = async () => (await database.query<{ canonical_job_id: string; overall_rank_score: string | null }>(
      streamlitQuery("APPLY_NOW_JOBS_QUERY"), [workspaceId],
    )).rows;

    // Different overall ranks, and the adjusted order is the opposite of the rank order: the documented order is rank first.
    const highRankLowAdjusted = await seed("Rank High Adjusted Low", { adjusted: 0.5, raw: 60 }, 90);
    const lowRankHighAdjusted = await seed("Rank Low Adjusted High", { adjusted: 0.9, raw: 95 }, 60);
    // The same overall rank: the stored adjusted score decides, against the raw order.
    const tiedHighRaw = await seed("Tied Rank High Raw", { adjusted: 0.4, raw: 90 }, 75);
    const tiedLowRaw = await seed("Tied Rank Low Raw", { adjusted: 0.8, raw: 50 }, 75);

    const rows = await applyNowRows();
    const ids = [highRankLowAdjusted, lowRankHighAdjusted, tiedHighRaw, tiedLowRaw];
    const mine = rows.filter((row) => ids.includes(row.canonical_job_id));
    expect(mine.map((row) => Number(row.overall_rank_score))).toEqual([90, 75, 75, 60]); // no hidden tie: ranks really differ
    expect(mine.map((row) => row.canonical_job_id)).toEqual([highRankLowAdjusted, tiedLowRaw, tiedHighRaw, lowRankHighAdjusted]);
  });

  it("a passed closing date leaves Verify then apply, is counted there, and the zero check sees a list that shows it", async () => {
    const { database, workspaceId, job, listed, hiddenCount } = await passedDate();
    expect(await listed("VERIFY_THEN_APPLY_JOBS_QUERY")).toBe(true);
    expect(await hiddenCount()).toBe(0);

    await database.query(`UPDATE job_versions SET source_expires_at = NOW() - INTERVAL '1 hour' WHERE id = $1`, [job.jobVersionId]);
    for (const name of CLOSING_DATE_STREAMLIT_LISTS) expect(await listed(name), name).toBe(false);
    expect(await hiddenCount()).toBe(1);
    expect((await closingDateJobsInListOrQueue(database, workspaceId)).total).toBe(0);

    // A list without the exclusion is caught.
    const source = readFileSync(streamlitAppPath, "utf8").replaceAll("AND hidden.availability_closing_date_passed", "AND FALSE");
    const broken = await closingDateJobsInListOrQueue(database, workspaceId, source);
    expect(broken.sample).toEqual([`VERIFY_THEN_APPLY_JOBS_QUERY:${job.canonicalJobId}`]);
  });

  it("All, the status buckets, the counts and the API keep a passed-date job under its stored outcome and mark it", async () => {
    const database = db();
    const { workspaceId, userId } = workspace();
    const job = await seedJob({ title: "marked fixture", gate: "PASS", eligibility: "ELIGIBLE", outcome: "TRACK", readiness: "READY" });
    const app = express();
    app.use("/api/v2", createApiV2Router({ pool: database as never, resolveContext: async () => workspace() }));
    const server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v2`;
    await database.query(
      `INSERT INTO application_records (workspace_id, user_id, canonical_job_id, job_version_id, status)
       VALUES ($1, $2, $3, $4, 'APPLIED')`,
      [workspaceId, userId, job.canonicalJobId, job.jobVersionId],
    );
    const apiRow = async (route: string, key: string) =>
      ((await (await fetch(`${baseUrl}/${route}`)).json()) as any)[key]
        .find((row: any) => row.canonical_job_id === job.canonicalJobId);
    const shortlistParams = [workspaceId, 5000];
    const listed = async () => (await database.query<any>(streamlitQuery("SHORTLIST_READ_MODEL_QUERY"), shortlistParams)).rows
      .find((row) => row.canonical_job_id === job.canonicalJobId);
    const bucket = async () => (await database.query<{ status_bucket: string }>(
      `SELECT status_bucket FROM v_job_status_buckets_scoped WHERE workspace_id = $1 AND canonical_job_id = $2`,
      [workspaceId, job.canonicalJobId])).rows[0]!.status_bucket;
    const marked = async () => (await database.query<{ canonical_job_id: string }>(
      streamlitQuery("CLOSING_DATE_PASSED_QUERY"), [workspaceId])).rows.some((row) => row.canonical_job_id === job.canonicalJobId);
    // The dashboard's one bucket read: each bucket's count and how many of those jobs are among the passed ids.
    const bucketRows = async () => {
      const passed = (await database.query<{ canonical_job_id: string }>(
        streamlitQuery("CLOSING_DATE_PASSED_QUERY"), [workspaceId])).rows.map((row) => row.canonical_job_id);
      return (await database.query<{ status_bucket: string; job_count: number; passed_count: number }>(
        streamlitQuery("STATUS_BUCKET_COUNTS_QUERY"), [passed, workspaceId])).rows;
    };
    const bucketCounts = async () => Object.fromEntries((await bucketRows())
      .filter((row) => row.passed_count > 0).map((row) => [row.status_bucket, row.passed_count]));
    const totals = async () => Object.fromEntries((await bucketRows()).map((row) => [row.status_bucket, row.job_count]));

    try {
      const before = { bucket: await bucket(), totals: await totals(), counts: await bucketCounts(), row: await listed() };
      expect(await marked()).toBe(false);
      expect(await apiRow("shortlist", "jobs")).toMatchObject({ closing_date_passed: false });

      await database.query(`UPDATE job_versions SET source_expires_at = NOW() - INTERVAL '1 hour' WHERE id = $1`, [job.jobVersionId]);

      expect(await marked()).toBe(true);
      expect((await bucketCounts())[before.bucket]).toBe((before.counts[before.bucket] ?? 0) + 1);
      // Still listed, same bucket, same totals, same stored outcome.
      expect(await bucket()).toBe(before.bucket);
      expect(await totals()).toEqual(before.totals);
      expect(await listed()).toMatchObject({ recommendation_outcome: "TRACK", recommendation_eligibility: "ELIGIBLE" });
      expect(await apiRow("shortlist", "jobs")).toMatchObject({ closing_date_passed: true, recommendation_outcome: "TRACK" });
      expect(await apiRow("applications", "applications")).toMatchObject({ closing_date_passed: true });

      // The rejected list marks it too.
      await database.query(
        `UPDATE canonical_jobs SET processing_state = 'HARD_REJECTED', processing_status = 'HARD_REJECTED',
                gate_decision = 'HARD_REJECT' WHERE id = $1`, [job.canonicalJobId]);
      expect(await apiRow("rejected", "jobs")).toMatchObject({ closing_date_passed: true });
      expect((await bucketCounts()).REJECTED).toBeGreaterThanOrEqual(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  // Last in the file: it adds many jobs, which would slow the list queries of every later test.
  it("counts the lapsed jobs by the link the re-check would read, and a passed closing date apart", async () => {
    const database = db();
    const { workspaceId } = workspace();
    const counts = async () => (await database.query<{ awaiting_count: number; closing_date_count: number }>(
      streamlitQuery("LINKEDIN_LAPSED_HIDDEN_COUNT_QUERY"), [workspaceId],
    )).rows[0]!;
    const before = await counts();

    const linkedIn = "https://www.linkedin.com/jobs/view/4900000401";
    const employer = "https://careers.example.test/jobs/4900000401";
    interface Sighting { readonly url: string | null; readonly applyUrl?: string; readonly source?: string; readonly daysAgo?: number }
    const seed = async (title: string, canonicalUrl: string, sightings: readonly Sighting[], lapsed = true) => {
      const job = await seedJob({ title, gate: "PASS", eligibility: "ELIGIBLE", outcome: "REVIEW", readiness: "READY" });
      await database.query(`UPDATE canonical_jobs SET canonical_url = $2 WHERE id = $1`, [job.canonicalJobId, canonicalUrl]);
      if (lapsed) await database.query(`UPDATE job_versions SET availability_recheck_at = NOW() - INTERVAL '1 hour' WHERE id = $1`, [job.jobVersionId]);
      // Only the sightings of this case: seedJob stored one of its own.
      await database.query(`DELETE FROM raw_job_observations WHERE job_version_id = $1`, [job.jobVersionId]);
      for (const sighting of sightings) {
        const id = crypto.randomUUID();
        await database.query(
          `INSERT INTO raw_job_observations (id, workspace_id, source_name, source_external_id, source_url, canonical_apply_url,
             retrieved_at, company_name, title, description_raw, raw_payload, raw_payload_hash, processing_status, job_version_id)
           VALUES ($1, $2, $3, $4, $5, $6, NOW() - make_interval(days => $7::int), 'Review Query Fixture Co', $8,
             'Synthetic.', '{}'::jsonb, $9, 'PROCESSED', $10)`,
          [id, workspaceId, sighting.source ?? "MANUAL_IMPORT", `link-${id}`, sighting.url, sighting.applyUrl ?? null,
            sighting.daysAgo ?? 1, title, `raw-${id}`, job.jobVersionId],
        );
      }
      return job;
    };

    // The expected answer of each job: whether the link the re-check reads is on LinkedIn.
    const cases = [
      // Shape A: the job's link is an employer page, the observation the re-check reads is on LinkedIn.
      { job: await seed("Shape A Fixture", employer, [{ url: linkedIn }]), linkedIn: true },
      // Shape B: the job's link is on LinkedIn, the observation the re-check reads is an employer page.
      { job: await seed("Shape B Fixture", linkedIn, [{ url: employer }]), linkedIn: false },
      { job: await seed("Alert Card Is Second Fixture", linkedIn, [{ url: linkedIn, source: "GMAIL_ALERT", daysAgo: 0 }, { url: employer, daysAgo: 5 }]), linkedIn: false },
      { job: await seed("Newest Posting Fixture", employer, [{ url: employer, daysAgo: 5 }, { url: "https://lnkd.in/synthetic", daysAgo: 1 }]), linkedIn: true },
      { job: await seed("Apply Link Fixture", employer, [{ url: null, applyUrl: linkedIn }]), linkedIn: true },
      { job: await seed("No Observation Fixture", linkedIn, []), linkedIn: true },
      { job: await seed("Wrapped Link Fixture", employer, [{ url: "https://www.google.com/url?q=https%3A%2F%2Fsg.linkedin.com%2Fjobs%2Fview%2F1" }]), linkedIn: true },
      { job: await seed("Look Alike Fixture", employer, [{ url: "https://notlinkedin.com/jobs/1" }]), linkedIn: false },
      { job: await seed("Look Alike Suffix Fixture", employer, [{ url: "https://linkedin.com.example.test/jobs/1" }]), linkedIn: false },
    ];
    const jobBoardHosts = await loadJobBoardHosts();
    for (const [index, expected] of cases.entries()) {
      const view = await database.query<{ link: string; linkedin_link: boolean }>(
        `SELECT link, linkedin_link FROM v_job_recheck_link WHERE workspace_id = $1 AND canonical_job_id = $2`,
        [workspaceId, expected.job.canonicalJobId],
      );
      expect(view.rows[0]!.linkedin_link, `case ${index}`).toBe(expected.linkedIn);
      expect(blockedLinkReason(view.rows[0]!.link, jobBoardHosts) === "LINKEDIN_LINK", `case ${index}`).toBe(expected.linkedIn);
      // Parity with what the re-check would read (a job with no observation has no candidate).
      const candidate = await findRecheckCandidate(database, workspaceId, expected.job.canonicalJobId);
      if (candidate.skip === null) expect(view.rows[0]!.link, `case ${index}`).toBe(candidate.link);
      else expect(candidate.skip).toBe("NO_OBSERVATION");
    }
    const expectedCount = cases.filter((entry) => entry.linkedIn).length;

    await seed("LinkedIn Open Fixture", linkedIn, [{ url: linkedIn }], false);
    const closed = await seed("LinkedIn Closed Fixture", linkedIn, [{ url: linkedIn }]);
    await database.query(`UPDATE job_versions SET availability_status = 'CLOSED' WHERE id = $1`, [closed.jobVersionId]);
    expect(await counts()).toEqual({ awaiting_count: before.awaiting_count + expectedCount, closing_date_count: before.closing_date_count });

    const dated = await seed("LinkedIn Passed Date Fixture", linkedIn, [{ url: linkedIn }], false);
    await database.query(`UPDATE job_versions SET source_expires_at = NOW() - INTERVAL '1 hour' WHERE id = $1`, [dated.jobVersionId]);
    expect(await counts()).toEqual({ awaiting_count: before.awaiting_count + expectedCount, closing_date_count: before.closing_date_count + 1 });
  }, 60_000);

  // The proof behind the narrowing of the "listed" ranking integrity checks (src/pipeline/rankingIntegrity.ts): a job the owner removed
  // keeps its old outcome (REVIEW) and score, and is in no list, ranking or open queue row.
  it("a manually removed job with outcome REVIEW and a score is in no list or ranking, while it was in them before the removal", async () => {
    const database = db();
    const { workspaceId } = workspace();
    const ready = await seedJob({
      title: "Removal Proof Ready", gate: "PASS", eligibility: "ELIGIBLE", outcome: "REVIEW", readiness: "READY", scores: { adjusted: 0.81, raw: 72 },
    });
    await seedRankingSnapshot(ready.canonicalJobId, 88, true);
    const verify = await seedJob({
      title: "Removal Proof Verify", gate: "NEEDS_VERIFICATION", gateCodes: ["GATE_UNKNOWN_WORK_MODE"], eligibility: "VERIFY",
      outcome: "REVIEW", readiness: "NEEDS_VERIFICATION", scores: { adjusted: 0.7, raw: 66 },
    });
    const track = await seedJob({
      title: "Removal Proof Track", gate: "PASS", eligibility: "VERIFY", outcome: "TRACK", readiness: "NEEDS_VERIFICATION", scores: { adjusted: 0.5, raw: 55 },
    });
    const removedIds = [ready.canonicalJobId, verify.canonicalJobId, track.canonicalJobId];

    const idsOf = async (sql: string, params: unknown[]) =>
      new Set((await database.query<{ canonical_job_id: string }>(sql, params)).rows.map((row) => row.canonical_job_id));
    /** Every list, ranking, queue and bucket the owner can see a job in; the REJECTED and REMOVED buckets are the audit list. */
    const memberships = async (): Promise<Record<string, Set<string>>> => {
      const found: Record<string, Set<string>> = {};
      for (const [label, sql] of Object.entries(LEAD_FREE_MEMBERSHIPS)) found[`zero-check ${label}`] = await idsOf(sql, [workspaceId]);
      for (const name of ["REVIEW_JOBS_QUERY", "APPLY_NOW_JOBS_QUERY", "VERIFY_THEN_APPLY_JOBS_QUERY", "TRACK_JOBS_QUERY", "TOP_TEN_READY_QUERY"]) {
        found[name] = await idsOf(streamlitQuery(name), [workspaceId]);
      }
      found.SHORTLIST_READ_MODEL_QUERY = await idsOf(streamlitQuery("SHORTLIST_READ_MODEL_QUERY"), [workspaceId, 5000]);
      for (const bucket of ["APPLY_NOW", "REVIEW_AWAITING_AI", "REVIEW_EVALUATED_NOT_READY", "TRACK", "NEEDS_VERIFICATION", "PROCESSING", "SKIP", "TECHNICAL_ERROR", "UNMATCHED"]) {
        found[`bucket ${bucket}`] = await idsOf(streamlitQuery("STATUS_BUCKET_JOBS_QUERY"), [workspaceId, bucket, 5000, 0]);
      }
      // The application materializer ranks the rows of v_apply_now_jobs_scoped into Top 10.
      found["materializer input v_apply_now_jobs_scoped"] = await idsOf(`SELECT canonical_job_id FROM v_apply_now_jobs_scoped WHERE workspace_id = $1`, [workspaceId]);
      found["v_top_ten_ready_jobs_scoped"] = await idsOf(`SELECT canonical_job_id FROM v_top_ten_ready_jobs_scoped WHERE workspace_id = $1`, [workspaceId]);
      return found;
    };

    // Control: before the removal the jobs are in the lists, so the absence below is not vacuous.
    const before = await memberships();
    expect(before["REVIEW_JOBS_QUERY"]).toContain(ready.canonicalJobId);
    expect(before["REVIEW_JOBS_QUERY"]).toContain(verify.canonicalJobId);
    expect(before["zero-check shortlist"]).toContain(ready.canonicalJobId);
    expect(before["zero-check apply_now"]).toContain(ready.canonicalJobId);
    expect(before["zero-check top_10"]).toContain(ready.canonicalJobId);
    expect(before["zero-check track"]).toContain(track.canonicalJobId);
    expect(before["APPLY_NOW_JOBS_QUERY"]).toContain(ready.canonicalJobId);
    expect(before["TOP_TEN_READY_QUERY"]).toContain(ready.canonicalJobId);
    expect(before["VERIFY_THEN_APPLY_JOBS_QUERY"]).toContain(verify.canonicalJobId);
    expect(before["TRACK_JOBS_QUERY"]).toContain(track.canonicalJobId);
    expect(before["SHORTLIST_READ_MODEL_QUERY"]).toContain(ready.canonicalJobId);
    expect(before["bucket APPLY_NOW"]).toContain(ready.canonicalJobId);
    expect(before["materializer input v_apply_now_jobs_scoped"]).toContain(ready.canonicalJobId);
    const rankingBefore = (await database.query(`SELECT canonical_job_id FROM v_job_ranking_scoped WHERE workspace_id = $1`, [workspaceId])).rows.map((row) => row.canonical_job_id);
    expect(rankingBefore).toEqual(expect.arrayContaining(removedIds));

    // The owner removes the three jobs (the SQL of POST /api/v2/jobs/:id/remove, src/api/v2/router.ts).
    await database.query(
      `UPDATE canonical_jobs SET processing_state = 'MANUALLY_REMOVED', processing_status = 'MANUALLY_REMOVED',
              rejection_reason = 'Manually removed via /api/v2', updated_at = NOW()
        WHERE workspace_id = $1 AND id = ANY($2::uuid[])`,
      [workspaceId, removedIds],
    );
    // They keep their stored outcome and score: only the state changed.
    const kept = await database.query(
      `SELECT recommendation_outcome, recommendation_requirement_score FROM canonical_jobs WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, ready.canonicalJobId],
    );
    expect(kept.rows[0]).toMatchObject({ recommendation_outcome: "REVIEW" });
    expect(Number(kept.rows[0].recommendation_requirement_score)).toBeCloseTo(0.81, 3);

    const after = await memberships();
    for (const [name, members] of Object.entries(after)) {
      for (const id of removedIds) expect(members.has(id), `${name} holds a manually removed job`).toBe(false);
    }
    // The audit list: the REMOVED bucket carries the job with no outcome, in its removed state.
    const removedBucket = await database.query<{ canonical_job_id: string; recommendation_outcome: string | null; processing_state: string }>(
      streamlitQuery("STATUS_BUCKET_JOBS_QUERY"), [workspaceId, "REMOVED", 5000, 0],
    );
    for (const id of removedIds) {
      const row = removedBucket.rows.find((candidate) => candidate.canonical_job_id === id);
      expect(row, "the REMOVED audit bucket keeps the job").toBeDefined();
      expect(row!.recommendation_outcome).toBeNull();
      expect(row!.processing_state).toBe("MANUALLY_REMOVED");
    }
    // v_job_ranking_scoped still holds the row; no list reads from it as its driving table (static check below), so it is not a list.
    const rankingAfter = (await database.query(`SELECT canonical_job_id FROM v_job_ranking_scoped WHERE workspace_id = $1`, [workspaceId])).rows.map((row) => row.canonical_job_id);
    expect(rankingAfter).toEqual(expect.arrayContaining(removedIds));
  }, 60_000);

  it("every use of v_job_ranking_scoped in the Streamlit app is a LEFT JOIN onto a list the scoped views drive; the Top 10 materializer and the AI enqueue exclude removed jobs", () => {
    const app = readFileSync(streamlitAppPath, "utf8");
    const uses = [...app.matchAll(/v_job_ranking_scoped/g)];
    const joined = [...app.matchAll(/LEFT JOIN v_job_ranking_scoped/g)];
    expect(uses.length).toBeGreaterThan(0);
    expect(joined.length).toBe(uses.length);
    const root = path.resolve(path.dirname(streamlitAppPath));
    const materializer = readFileSync(path.join(root, "src/services/applicationRankingMaterializer.ts"), "utf8");
    expect(materializer).toContain("FROM v_apply_now_jobs_scoped AS shortlist");
    expect(materializer).not.toMatch(/FROM canonical_jobs|FROM v_job_ranking_scoped/);
    // Rows enter evaluation_queue only from states that leave out MANUALLY_REMOVED, and the enqueuer names the exclusion.
    const enqueuer = readFileSync(path.join(root, "src/pipeline/explanationQueueEnqueuer.ts"), "utf8");
    expect(enqueuer).toContain("IN ('LANE_ROUTED', 'MATCHED', 'QUEUED_FOR_AI', 'DEFERRED_BUDGET')");
    expect(enqueuer).toContain("COALESCE(c.processing_state, c.processing_status) <> 'MANUALLY_REMOVED'");
  });
});
