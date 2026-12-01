import { createHash, randomUUID } from "node:crypto";
import express from "express";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createApiV2Router } from "../../api/v2/router.js";
import { verifyArchiveApplyActivation } from "../../../scripts/archive_jobs.js";
import { buildJobSourceEvidence } from "../../ingestion/jobSourceEvidence.js";
import { runNormalization } from "../../pipeline/normalize.js";
import {
  runJobArchive,
  createArchiveHold,
  listArchivedJobsWithOperationalStatus,
  restoreArchivedJob,
  archiveJobsAsPostingNotConfirmable,
  archiveEligibleSnippetOnlyJobs,
  findSnippetOnlyArchiveCandidates,
  splitSnippetOnlyCandidates,
} from "../../services/jobArchive.js";
import { validatePersistedDocumentCurrentness } from "../../documents/provenanceCurrentness.js";
import { pgConnectionConfig, isLocalPostgresConnectionString } from "../../db/pgSsl.js";
import { runMigrations } from "../../db/migrate.js";
import { claimPipelineTasks } from "../../tasks/pipelineTasks.js";
import { reconcileStalePendingPipelineTasks } from "../../tasks/pipelineTaskCurrentness.js";
import { resolveWorkspaceContext, type WorkspaceContext } from "../../workspace/context.js";
import { subtractCalendarMonths } from "../../services/jobArchivePolicy.js";
import { readFileSync } from "node:fs";
import path from "node:path";

const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "";
const skipReal = !databaseUrl || !isLocalPostgresConnectionString(databaseUrl);
const runStartedAt = new Date("2026-10-27T19:15:00.000Z");
const oldPublicationDate = "2026-06-01T00:00:00.000Z";
const oldFirstObservation = "2026-06-02T00:00:00.000Z";
const longDescription = "A hands-on role building and maintaining production systems. ".repeat(8);

interface JobFixture {
  readonly workspaceId: string;
  readonly canonicalJobId: string;
  readonly jobVersionId: string;
  readonly title: string;
}

interface CreateJobOptions {
  readonly title?: string;
  readonly sourcePublishedAt?: string | null;
  readonly repostedAt?: string | null;
  readonly firstSeenAt?: string;
  readonly sourcePostingIdentityHash?: string | null;
  readonly normalizedEvidence?: unknown;
  readonly observationAt?: string | null;
}

let pool: pg.Pool;

async function createWorkspace(label: string): Promise<WorkspaceContext> {
  const workspaceKey = `archive-${label}-${randomUUID()}`;
  const inserted = await pool.query<{ id: string }>(
    `INSERT INTO workspaces (workspace_key, display_name)
     VALUES ($1, $2) RETURNING id::text`,
    [workspaceKey, `Archive ${label}`],
  );
  const workspaceId = inserted.rows[0]?.id;
  if (!workspaceId) throw new Error("Test workspace was not created.");
  const localUser = await pool.query<{ id: string }>(
    `SELECT id::text FROM workspace_users WHERE user_key = 'local_user' LIMIT 1`,
  );
  const userId = localUser.rows[0]?.id;
  if (!userId) throw new Error("Default workspace user is missing from the PostgreSQL fixture.");
  await pool.query(
    `INSERT INTO workspace_memberships (workspace_id, user_id, role, status)
     VALUES ($1, $2, 'OWNER', 'ACTIVE')
     ON CONFLICT (workspace_id, user_id) DO NOTHING`,
    [workspaceId, userId],
  );
  return resolveWorkspaceContext(pool, { workspaceKey, userKey: "local_user" });
}

async function createJobFixture(
  context: WorkspaceContext,
  options: CreateJobOptions = {},
): Promise<JobFixture> {
  const canonicalJobId = randomUUID();
  const jobVersionId = randomUUID();
  const title = options.title ?? `Archive test role ${canonicalJobId.slice(0, 8)}`;
  const company = `Archive Test ${canonicalJobId.slice(0, 8)}`;
  const sourceUrl = `https://jobs.example.test/${canonicalJobId}`;
  const postingIdentity = options.sourcePostingIdentityHash ?? null;
  await pool.query(
    `INSERT INTO canonical_jobs (
       id, workspace_id, company_name, normalized_title, canonical_url, location,
       workplace_type, employment_type, processing_state, processing_status,
       primary_lane, is_test_fixture
     ) VALUES ($1, $2, $3, $4, $5, 'Singapore', 'REMOTE', 'FULL_TIME',
               'RAW_STAGED', 'RAW_STAGED', 'CORE_AI_DATA', FALSE)`,
    [canonicalJobId, context.workspaceId, company, title.toLowerCase(), sourceUrl],
  );
  await pool.query(
    `INSERT INTO job_versions (
       id, workspace_id, canonical_job_id, content_hash, description_text, observed_at,
       source_published_at, reposted_at, source_posting_identity_hash,
       first_seen_at, last_seen_at, freshness_basis, freshness_confidence
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10, $11, $12)`,
    [
      jobVersionId,
      context.workspaceId,
      canonicalJobId,
      `content-${canonicalJobId}`,
      longDescription,
      options.firstSeenAt ?? oldFirstObservation,
      options.sourcePublishedAt ?? null,
      options.repostedAt ?? null,
      postingIdentity,
      options.firstSeenAt ?? oldFirstObservation,
      options.repostedAt ? "REPOSTED_AT" : options.sourcePublishedAt ? "POSTED_AT" : null,
      options.repostedAt || options.sourcePublishedAt ? 100 : null,
    ],
  );
  await pool.query(
    `UPDATE canonical_jobs SET latest_job_version_id = $1 WHERE workspace_id = $2 AND id = $3`,
    [jobVersionId, context.workspaceId, canonicalJobId],
  );
  if (options.observationAt !== null) {
    await pool.query(
      `INSERT INTO raw_job_observations (
         id, workspace_id, source_name, source_external_id, source_url, retrieved_at,
         company_name, title, description_raw, raw_payload, raw_payload_hash,
         processing_status, normalized_evidence, evidence_schema_version, job_version_id
       ) VALUES ($1, $2, 'GREENHOUSE', $3, $4, $5, $6, $7, $8, '{}'::jsonb,
                 $9, 'PROCESSED', $10::jsonb, $11, $12)`,
      [
        randomUUID(), context.workspaceId, `posting-${canonicalJobId}`, sourceUrl,
        options.observationAt ?? options.firstSeenAt ?? oldFirstObservation,
        company, title, longDescription, `raw-${canonicalJobId}`,
        options.normalizedEvidence === undefined ? null : JSON.stringify(options.normalizedEvidence),
        // The version the evidence builder actually emitted (v2 for a verified posting retrieval).
        options.normalizedEvidence === undefined ? null
          : (options.normalizedEvidence as { schema_version: string }).schema_version,
        jobVersionId,
      ],
    );
  }
  return { workspaceId: context.workspaceId, canonicalJobId, jobVersionId, title };
}

function supportedDate(value: string, basis: "PUBLISHED_AT" | "GENUINE_REPOST_AT") {
  return {
    status: "SUPPORTED",
    value,
    basis,
    raw_value: value,
    timestamp_unit: "ISO_STRING",
    evidence: [{ quote_text: `${basis}: ${value}` }],
  };
}

function rawHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function sourceEvidence(
  payload: Record<string, unknown>,
  sourceExternalId: string,
  retrievedAt: string,
  descriptionText: string,
) {
  const hash = rawHash(payload);
  return buildJobSourceEvidence({
    sourceName: "GREENHOUSE",
    sourcePluginKey: "greenhouse",
    sourcePluginRevisionId: null,
    sourceExternalId,
    sourceUrl: `https://jobs.example.test/${sourceExternalId}`,
    canonicalApplyUrl: `https://jobs.example.test/${sourceExternalId}`,
    retrievedAt,
    rawPayloadHash: hash,
    rawPayload: payload,
    companyName: "Repost Test Company",
    title: "Platform Engineer",
    locationRaw: "Singapore",
    workplaceTypeRaw: "REMOTE",
    employmentTypeRaw: "FULL_TIME",
    compensationRaw: "UNKNOWN",
    descriptionText,
  });
}

async function insertObservation(
  context: WorkspaceContext,
  input: {
    readonly sourceExternalId: string;
    readonly sourceUrl: string;
    readonly retrievedAt: string;
    readonly description: string;
    readonly payload: Record<string, unknown>;
    readonly normalizedEvidence: unknown;
  },
): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO raw_job_observations (
       id, workspace_id, source_name, source_external_id, source_url, retrieved_at,
       company_name, title, description_raw, raw_payload, raw_payload_hash,
       processing_status, normalized_evidence, evidence_schema_version
     ) VALUES ($1, $2, 'GREENHOUSE', $3, $4, $5, 'Repost Test Company',
               'Platform Engineer', $6, $7::jsonb, $8, 'PENDING', $9::jsonb,
               $9::jsonb->>'schema_version')`,
    [
      id, context.workspaceId, input.sourceExternalId, input.sourceUrl, input.retrievedAt,
      input.description, JSON.stringify(input.payload), rawHash(input.payload),
      JSON.stringify(input.normalizedEvidence),
    ],
  );
  return id;
}

async function readArchiveState(job: JobFixture): Promise<{ archived_at: Date | null; age_basis: string | null }> {
  const result = await pool.query<{ archived_at: Date | null; age_basis: string | null }>(
    `SELECT archived_at, archive_age_basis AS age_basis
     FROM canonical_jobs WHERE workspace_id = $1 AND id = $2`,
    [job.workspaceId, job.canonicalJobId],
  );
  const row = result.rows[0];
  if (!row) throw new Error(`Archive fixture job ${job.canonicalJobId} was not found.`);
  return row;
}

interface HardRejectOptions {
  readonly decidedAt?: Date;
  readonly codes?: readonly string[];
  /** false: legacy job with no gate_decisions row. */
  readonly gateRow?: boolean;
  readonly processingState?: string;
  readonly gateDecision?: string;
}

/** Records a deterministic hard-gate outcome the way src/pipeline/hardGate.ts persists it. */
async function markGateOutcome(job: JobFixture, options: HardRejectOptions = {}): Promise<string | null> {
  const codes = options.codes ?? ["ONSITE_ONLY"];
  const processingState = options.processingState ?? "HARD_REJECTED";
  const gateDecision = options.gateDecision ?? "HARD_REJECT";
  await pool.query(
    `UPDATE canonical_jobs
     SET processing_state = $3, processing_status = $3, gate_decision = $4,
         rejection_reason = $5
     WHERE workspace_id = $1 AND id = $2`,
    [job.workspaceId, job.canonicalJobId, processingState, gateDecision,
      codes.length > 0 ? codes.join(", ") : null],
  );
  if (options.gateRow === false) return null;
  const inserted = await pool.query<{ id: string }>(
    `INSERT INTO gate_decisions (
       workspace_id, canonical_job_id, job_version_id, decision, rejection_codes, created_at
     ) VALUES ($1, $2, $3, $4, $5::jsonb, $6) RETURNING id::text`,
    [job.workspaceId, job.canonicalJobId, job.jobVersionId, gateDecision,
      JSON.stringify(codes), options.decidedAt ?? new Date(runStartedAt.getTime() - 2 * 60 * 60 * 1000)],
  );
  return inserted.rows[0]?.id ?? null;
}

async function addSourceObservation(job: JobFixture, sourceName: string): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO raw_job_observations (
       id, workspace_id, source_name, source_external_id, source_url, retrieved_at,
       company_name, title, description_raw, raw_payload, raw_payload_hash,
       processing_status, job_version_id
     ) VALUES ($1, $2, $3, $4, $5, $6, 'Saved Co', $7, $8, '{}'::jsonb, $9, 'PROCESSED', $10)`,
    [id, job.workspaceId, sourceName, `${sourceName}-${job.canonicalJobId}`,
      `https://saved.example.test/${job.canonicalJobId}`, new Date(runStartedAt.getTime() - 60 * 60 * 1000),
      job.title, longDescription, `raw-${sourceName}-${job.canonicalJobId}`, job.jobVersionId],
  );
  return id;
}

async function readFullArchiveState(job: JobFixture): Promise<{
  archived_at: Date | null;
  archive_reason: string | null;
  archive_age_basis: string | null;
  archive_reference_at: Date | null;
  archive_run_id: string | null;
}> {
  const result = await pool.query(
    `SELECT archived_at, archive_reason, archive_age_basis, archive_reference_at, archive_run_id::text
     FROM canonical_jobs WHERE workspace_id = $1 AND id = $2`,
    [job.workspaceId, job.canonicalJobId],
  );
  const row = result.rows[0];
  if (!row) throw new Error(`Archive fixture job ${job.canonicalJobId} was not found.`);
  return row;
}

async function rejectedUnmatchedCount(context: WorkspaceContext): Promise<number> {
  const result = await pool.query<{ rejected_unmatched_count: number | null }>(
    `SELECT rejected_unmatched_count FROM v_application_workspace_summary_scoped
     WHERE workspace_id = $1 AND user_id = $2`,
    [context.workspaceId, context.userId],
  );
  return Number(result.rows[0]?.rejected_unmatched_count ?? 0);
}

async function inRejectedAudit(job: JobFixture): Promise<boolean> {
  const result = await pool.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM v_rejected_jobs_audit_scoped WHERE workspace_id = $1 AND id = $2`,
    [job.workspaceId, job.canonicalJobId],
  );
  return (result.rows[0]?.count ?? 0) > 0;
}

describe.skipIf(skipReal)("daily job archiving PostgreSQL integration", () => {
  beforeAll(async () => {
    pool = new pg.Pool(pgConnectionConfig(databaseUrl));
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("uses a strict three-calendar-month cutoff, preserves unknown age, scopes workspaces, and is idempotent", async () => {
    const context = await createWorkspace("age-policy");
    const otherContext = await createWorkspace("workspace-isolation");
    const cutoffAt = subtractCalendarMonths(runStartedAt, 3);
    const olderThanCutoff = await createJobFixture(context, {
      sourcePublishedAt: new Date(cutoffAt.getTime() - 1).toISOString(),
      firstSeenAt: "2026-04-01T00:00:00.000Z",
    });
    const exactlyAtCutoff = await createJobFixture(context, {
      sourcePublishedAt: cutoffAt.toISOString(),
      firstSeenAt: "2026-04-01T00:00:00.000Z",
    });
    const observedAgeUnknownPublication = await createJobFixture(context, {
      sourcePublishedAt: null,
      firstSeenAt: new Date(cutoffAt.getTime() - 1).toISOString(),
      observationAt: new Date(cutoffAt.getTime() - 1).toISOString(),
    });
    const futureDate = await createJobFixture(context, {
      sourcePublishedAt: new Date(runStartedAt.getTime() + 24 * 60 * 60 * 1000).toISOString(),
      firstSeenAt: "2026-04-01T00:00:00.000Z",
    });
    const otherWorkspaceJob = await createJobFixture(otherContext, {
      sourcePublishedAt: "2026-01-01T00:00:00.000Z",
      firstSeenAt: "2026-01-01T00:00:00.000Z",
    });
    await pool.query(
      `INSERT INTO evaluation_queue (
         workspace_id, canonical_job_id, job_version_id, lane, status
       ) VALUES ($1, $2, $3, 'CORE_AI_DATA', 'PENDING')`,
      [context.workspaceId, olderThanCutoff.canonicalJobId, olderThanCutoff.jobVersionId],
    );

    const dryRun = await runJobArchive(pool, {
      mode: "DRY_RUN",
      workspaceId: context.workspaceId,
      runStartedAt,
      maxArchives: 10,
    });
    expect(dryRun.run_status).toBe("DRY_RUN");
    expect(dryRun.scanned_count).toBe(4);
    expect(dryRun.eligible_count).toBe(2);
    expect(dryRun.invalid_date_count).toBe(1);
    expect(dryRun.observed_age_publication_unknown_count).toBe(1);
    expect(dryRun.candidates.map((candidate) => candidate.canonical_job_id)).toEqual(
      expect.arrayContaining([olderThanCutoff.canonicalJobId, observedAgeUnknownPublication.canonicalJobId]),
    );
    expect(dryRun.candidates.some((candidate) => candidate.canonical_job_id === exactlyAtCutoff.canonicalJobId)).toBe(false);
    expect(dryRun.candidates.some((candidate) => candidate.canonical_job_id === futureDate.canonicalJobId)).toBe(false);
    const persistedDryRun = await pool.query<{ report_summary: { candidates?: unknown[] } }>(
      `SELECT report_summary FROM job_archive_runs WHERE id = $1`,
      [dryRun.run_id],
    );
    expect(persistedDryRun.rows[0]?.report_summary.candidates).toHaveLength(2);
    expect((await readArchiveState(olderThanCutoff)).archived_at).toBeNull();

    const applied = await runJobArchive(pool, {
      mode: "APPLY",
      workspaceId: context.workspaceId,
      runStartedAt,
      maxArchives: 10,
    });
    expect(applied.run_status).toBe("SUCCEEDED");
    expect(applied.archived_count).toBe(2);
    expect((await readArchiveState(olderThanCutoff)).age_basis).toBe("AUTHORITATIVE_PUBLICATION_DATE");
    expect((await readArchiveState(observedAgeUnknownPublication)).age_basis).toBe("OBSERVED_AGE_PUBLICATION_UNKNOWN");
    const skippedEvaluation = await pool.query<{ status: string; skipped_at: Date | null; skip_reason_code: string | null }>(
      `SELECT status, skipped_at, skip_reason_code
       FROM evaluation_queue WHERE canonical_job_id = $1`,
      [olderThanCutoff.canonicalJobId],
    );
    expect(skippedEvaluation.rows[0]).toMatchObject({
      status: "SKIPPED_ARCHIVED",
      skip_reason_code: "JOB_ARCHIVED",
    });
    expect(skippedEvaluation.rows[0]?.skipped_at).toBeInstanceOf(Date);
    expect((await readArchiveState(exactlyAtCutoff)).archived_at).toBeNull();
    expect((await readArchiveState(futureDate)).archived_at).toBeNull();
    expect((await readArchiveState(otherWorkspaceJob)).archived_at).toBeNull();

    const duplicateRun = await runJobArchive(pool, {
      mode: "APPLY",
      workspaceId: context.workspaceId,
      runStartedAt,
      maxArchives: 10,
    });
    expect(duplicateRun.run_status).toBe("SUCCEEDED");
    expect(duplicateRun.archived_count).toBe(0);
    const events = await pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM job_archive_events
       WHERE workspace_id = $1 AND canonical_job_id = ANY($2::uuid[]) AND action = 'ARCHIVED'`,
      [context.workspaceId, [olderThanCutoff.canonicalJobId, observedAgeUnknownPublication.canonicalJobId]],
    );
    expect(events.rows[0]?.count).toBe(2);
    const status = await pool.query<{ last_success_at: Date | null }>(
      `SELECT last_success_at FROM v_job_archive_operational_status`,
    );
    expect(status.rows[0]?.last_success_at).toBeInstanceOf(Date);
  });

  it("protects active applications, document tasks, running leases, and the pilot hold", async () => {
    const context = await createWorkspace("protection");
    const applicationJob = await createJobFixture(context, { sourcePublishedAt: oldPublicationDate });
    const documentJob = await createJobFixture(context, { sourcePublishedAt: oldPublicationDate });
    const runningLeaseJob = await createJobFixture(context, { sourcePublishedAt: oldPublicationDate });
    const pilotJob = await createJobFixture(context, { sourcePublishedAt: oldPublicationDate });
    const eligibleJob = await createJobFixture(context, { sourcePublishedAt: oldPublicationDate });

    await pool.query(
      `INSERT INTO application_records (workspace_id, user_id, canonical_job_id, job_version_id, status)
       VALUES ($1, $2, $3, $4, 'APPLIED')`,
      [context.workspaceId, context.userId, applicationJob.canonicalJobId, applicationJob.jobVersionId],
    );
    await pool.query(
      `INSERT INTO pipeline_tasks (
         workspace_id, task_type, task_key, payload, context_fingerprint, status
       ) VALUES ($1, 'GENERATE_CV', $2, $3::jsonb, 'archive-test-document', 'PENDING')`,
      [context.workspaceId, `archive-doc-${randomUUID()}`, JSON.stringify({ canonical_job_id: documentJob.canonicalJobId, job_version_id: documentJob.jobVersionId })],
    );
    await pool.query(
      `INSERT INTO pipeline_tasks (
         workspace_id, task_type, task_key, payload, context_fingerprint, status,
         lease_id, lease_expires_at
       ) VALUES ($1, 'APPLY_HARD_GATES', $2, $3::jsonb, 'archive-test-lease', 'RUNNING', $4, $5)`,
      [context.workspaceId, `archive-lease-${randomUUID()}`, JSON.stringify({ canonical_job_id: runningLeaseJob.canonicalJobId, job_version_id: runningLeaseJob.jobVersionId }), randomUUID(), new Date(runStartedAt.getTime() + 60 * 60 * 1000)],
    );
    const expiredRunningTaskRes = await pool.query<{ id: string }>(
      `INSERT INTO pipeline_tasks (
         workspace_id, task_type, task_key, payload, context_fingerprint, status,
         lease_id, lease_expires_at, attempt_count
       ) VALUES ($1, 'APPLY_HARD_GATES', $2, $3::jsonb, 'archive-expired-lease', 'RUNNING', $4, $5, 1)
       RETURNING id::text`,
      [
        context.workspaceId,
        `archive-expired-lease-${randomUUID()}`,
        JSON.stringify({ canonical_job_id: eligibleJob.canonicalJobId, job_version_id: eligibleJob.jobVersionId }),
        randomUUID(),
        new Date(runStartedAt.getTime() - 60 * 1000),
      ],
    );
    const expiredRunningTaskId = expiredRunningTaskRes.rows[0]?.id;
    if (!expiredRunningTaskId) throw new Error("Expired running task fixture was not inserted.");
    await pool.query(
      `INSERT INTO pipeline_task_attempts (
         workspace_id, task_id, attempt_number, status, started_at
       ) VALUES ($1, $2::uuid, 1, 'STARTED', $3::timestamptz)`,
      [context.workspaceId, expiredRunningTaskId, new Date(runStartedAt.getTime() - 120 * 1000)],
    );

    const activationEnv: NodeJS.ProcessEnv = {
      WORKFLOW_KILL_SWITCH: "false",
      JOB_ARCHIVING_ENABLED: "true",
      JOB_ARCHIVING_PILOT_COMPLETE: "true",
      JOB_ARCHIVE_PILOT_CANONICAL_JOB_ID: pilotJob.canonicalJobId,
    };
    await expect(
      verifyArchiveApplyActivation(pool, {
        runStartedAt,
        workspaceId: context.workspaceId,
        env: activationEnv,
      }),
    ).rejects.toThrow(/Initial APPLY activation requires an active AGENT2_PILOT archive hold/i);

    // The hold's created_at is the database clock, so its expiry must follow today, not only the fixed run time.
    const holdExpiresAt = new Date(Math.max(runStartedAt.getTime(), Date.now()) + 7 * 24 * 60 * 60 * 1000);
    const client = await pool.connect();
    try {
      await createArchiveHold(client, {
        workspaceId: context.workspaceId,
        canonicalJobId: pilotJob.canonicalJobId,
        holdReason: "Preserve the selected live-job application pilot.",
        holdType: "AGENT2_PILOT",
        createdBy: `user:${context.userId}`,
        expiresAt: holdExpiresAt,
      });
    } finally {
      client.release();
    }

    const initialActivation = await verifyArchiveApplyActivation(pool, {
      runStartedAt,
      workspaceId: context.workspaceId,
      env: activationEnv,
    });
    expect(initialActivation).toEqual({ activationState: "INITIAL_ACTIVATION_VERIFIED" });

    const report = await runJobArchive(pool, {
      mode: "APPLY",
      workspaceId: context.workspaceId,
      runStartedAt,
      maxArchives: 10,
    });
    expect(report.protected_count).toBe(4);
    expect(report.eligible_count).toBe(1);
    expect(report.archived_count).toBe(1);
    expect((await readArchiveState(eligibleJob)).archived_at).not.toBeNull();
    for (const protectedJob of [applicationJob, documentJob, runningLeaseJob, pilotJob]) {
      expect((await readArchiveState(protectedJob)).archived_at).toBeNull();
    }

    const cleanedTask = await pool.query<{
      status: string;
      repair_action: string | null;
      lease_id: string | null;
      lease_expires_at: Date | null;
      completed_at: Date | null;
    }>(
      `SELECT status, repair_action, lease_id::text, lease_expires_at, completed_at
       FROM pipeline_tasks WHERE workspace_id = $1 AND id = $2::uuid`,
      [context.workspaceId, expiredRunningTaskId],
    );
    expect(cleanedTask.rows[0]?.status).toBe("COMPLETED");
    expect(cleanedTask.rows[0]?.repair_action).toBe("SKIPPED_ARCHIVED_JOB");
    expect(cleanedTask.rows[0]?.lease_id).toBeNull();
    expect(cleanedTask.rows[0]?.lease_expires_at).toBeNull();
    expect(cleanedTask.rows[0]?.completed_at).toBeInstanceOf(Date);

    const cleanedAttempt = await pool.query<{ status: string; finished_at: Date | null }>(
      `SELECT status, finished_at
       FROM pipeline_task_attempts WHERE workspace_id = $1 AND task_id = $2::uuid AND attempt_number = 1`,
      [context.workspaceId, expiredRunningTaskId],
    );
    expect(cleanedAttempt.rows[0]?.status).toBe("COMPLETED");
    expect(cleanedAttempt.rows[0]?.finished_at).toBeInstanceOf(Date);

    const afterPilotHoldExpired = new Date(holdExpiresAt.getTime() + 24 * 60 * 60 * 1000);
    const ongoingActivation = await verifyArchiveApplyActivation(pool, {
      runStartedAt: afterPilotHoldExpired,
      workspaceId: context.workspaceId,
      env: activationEnv,
    });
    expect(ongoingActivation).toEqual({ activationState: "ONGOING_DAILY_OPERATION" });
    const ongoingWithoutPilotEnv = await verifyArchiveApplyActivation(pool, {
      runStartedAt: afterPilotHoldExpired,
      workspaceId: context.workspaceId,
      env: {
        WORKFLOW_KILL_SWITCH: "false",
        JOB_ARCHIVING_ENABLED: "true",
        JOB_ARCHIVING_PILOT_COMPLETE: "true",
      },
    });
    expect(ongoingWithoutPilotEnv).toEqual({ activationState: "ONGOING_DAILY_OPERATION" });
  });

  it("skips archived worker and handoff requests, preserves application history, and restores for reassessment", async () => {
    const context = await createWorkspace("restore-guards");
    const job = await createJobFixture(context, { sourcePublishedAt: oldPublicationDate });
    await pool.query(
      `UPDATE canonical_jobs SET recommendation_outcome = 'REVIEW'
       WHERE workspace_id = $1 AND id = $2`,
      [context.workspaceId, job.canonicalJobId],
    );
    await pool.query(
      `INSERT INTO application_records (workspace_id, user_id, canonical_job_id, job_version_id, status)
       VALUES ($1, $2, $3, $4, 'CLOSED')`,
      [context.workspaceId, context.userId, job.canonicalJobId, job.jobVersionId],
    );
    const archived = await runJobArchive(pool, {
      mode: "APPLY",
      workspaceId: context.workspaceId,
      runStartedAt,
      maxArchives: 10,
    });
    expect(archived.archived_count).toBe(1);

    const enqueueResult = await (async () => {
      const client = await pool.connect();
      try {
        const { enqueuePipelineTask } = await import("../../tasks/pipelineTasks.js");
        return await enqueuePipelineTask({
          taskType: "EXTRACT_DETERMINISTIC_REQUIREMENTS",
          taskKey: `archived-seed-${randomUUID()}`,
          payload: { canonical_job_id: job.canonicalJobId, job_version_id: job.jobVersionId },
        }, client, { context });
      } finally {
        client.release();
      }
    })();
    expect(enqueueResult.skippedReason).toBe("JOB_ARCHIVED");

    await pool.query(
      `INSERT INTO pipeline_tasks (
         workspace_id, task_type, task_key, payload, context_fingerprint, status
       ) VALUES ($1, 'EXTRACT_DETERMINISTIC_REQUIREMENTS', $2, $3::jsonb, 'archived-stale-task', 'PENDING')`,
      [context.workspaceId, `archived-pending-${randomUUID()}`, JSON.stringify({ canonical_job_id: job.canonicalJobId, job_version_id: job.jobVersionId })],
    );
    const claimed = await claimPipelineTasks({
      taskType: "EXTRACT_DETERMINISTIC_REQUIREMENTS",
      limit: 10,
      jobVersionIds: [job.jobVersionId],
    }, pool, { context });
    expect(claimed).toHaveLength(0);

    const client = await pool.connect();
    try {
      const reconciliation = await reconcileStalePendingPipelineTasks(client, context, {
        apply: true,
        taskTypes: ["EXTRACT_DETERMINISTIC_REQUIREMENTS"],
        limit: 10,
      });
      expect(reconciliation.decisions.some((decision) => decision.classification === "PROVEN_ARCHIVED")).toBe(true);
    } finally {
      client.release();
    }
    const skippedTask = await pool.query<{ status: string; last_error: string | null; repair_action: string | null }>(
      `SELECT status, last_error, repair_action FROM pipeline_tasks
       WHERE workspace_id = $1 AND task_key LIKE 'archived-pending-%'`,
      [context.workspaceId],
    );
    expect(skippedTask.rows[0]?.status).toBe("COMPLETED");
    expect(skippedTask.rows[0]?.last_error).toBeNull();
    expect(skippedTask.rows[0]?.repair_action).toContain("SKIPPED_ARCHIVED_JOB");

    const documentCurrentness = await validatePersistedDocumentCurrentness(pool, context.workspaceId, {
      canonicalJobId: job.canonicalJobId,
      jobVersionId: job.jobVersionId,
      matchRunId: null,
      profileVersionId: null,
      deterministicDecisionId: null,
      contextFingerprint: null,
    });
    expect(documentCurrentness).toEqual({ current: false, reason: "JOB_ARCHIVED" });
    const activeApplications = await pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM v_application_tracker
       WHERE workspace_id = $1 AND user_id = $2 AND canonical_job_id = $3`,
      [context.workspaceId, context.userId, job.canonicalJobId],
    );
    expect(activeApplications.rows[0]?.count).toBe(1);
    const applyNow = await pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM v_apply_now_jobs_scoped
       WHERE workspace_id = $1 AND canonical_job_id = $2`,
      [context.workspaceId, job.canonicalJobId],
    );
    expect(applyNow.rows[0]?.count).toBe(0);

    const app = express();
    app.use("/api/v2", createApiV2Router({ pool, resolveContext: async () => context }));
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test API did not bind a TCP port.");
    try {
      const token = (process.env.JDEC_API_TOKEN || process.env.API_TOKEN || "").trim();
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "X-Workspace-Key": context.workspaceKey,
        "X-User-Key": context.userKey,
      };
      if (token) headers.Authorization = `Bearer ${token}`;
      const archiveList = await fetch(`http://127.0.0.1:${address.port}/api/v2/archive?limit=10`, { headers });
      expect(archiveList.status).toBe(200);
      const archiveListPayload = await archiveList.json();
      expect(archiveListPayload.jobs).toEqual(expect.arrayContaining([
        expect.objectContaining({
          canonical_job_id: job.canonicalJobId,
          archive_age_basis: "AUTHORITATIVE_PUBLICATION_DATE",
          application_status: "CLOSED",
        }),
      ]));
      const handoff = await fetch(`http://127.0.0.1:${address.port}/api/v2/applications`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          canonical_job_id: job.canonicalJobId,
          job_version_id: job.jobVersionId,
          status: "INTENT",
        }),
      });
      expect(handoff.status).toBe(409);
      expect((await handoff.json()).reason).toBe("JOB_ARCHIVED");

      const restore = await fetch(`http://127.0.0.1:${address.port}/api/v2/archive/${job.canonicalJobId}/restore`, {
        method: "POST",
        headers,
        body: JSON.stringify({ reason: "Run a fresh availability and readiness review." }),
      });
      expect(restore.status).toBe(200);
      expect((await restore.json()).result.restored).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }

    const restoredState = await readArchiveState(job);
    expect(restoredState.archived_at).toBeNull();
    const refreshed = await pool.query<{
      latest_deterministic_decision_id: string | null;
      recommendation_outcome: string | null;
    }>(
      `SELECT latest_deterministic_decision_id::text, recommendation_outcome
       FROM canonical_jobs WHERE workspace_id = $1 AND id = $2`,
      [context.workspaceId, job.canonicalJobId],
    );
    expect(refreshed.rows[0]?.latest_deterministic_decision_id).toBeNull();
    // A restore never clears or replaces a result: the job has the outcome it had (the other restore paths and the
    // decision that follows are covered in rerunKeepsResults.integration.test.ts).
    expect(refreshed.rows[0]?.recommendation_outcome).toBe("REVIEW");
    const restoreTask = await pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM pipeline_tasks
       WHERE workspace_id = $1 AND task_type = 'APPLY_HARD_GATES'
         AND payload->>'canonical_job_id' = $2`,
      [context.workspaceId, job.canonicalJobId],
    );
    expect(restoreTask.rows[0]?.count).toBe(1);
    const postRestoreArchive = await runJobArchive(pool, {
      mode: "APPLY",
      workspaceId: context.workspaceId,
      runStartedAt: new Date(),
      maxArchives: 10,
    });
    expect(postRestoreArchive.protected_count).toBe(1);
    expect((await readArchiveState(job)).archived_at).toBeNull();
  });

  it("keeps repeated old ingestion archived and reactivates an evidenced genuine repost", async () => {
    const context = await createWorkspace("repost-normalization");
    const sourceExternalId = `repost-${randomUUID()}`;
    const sourceUrl = `https://jobs.example.test/${sourceExternalId}`;
    const firstPayload = { posted_at: oldPublicationDate, updated_at: "2026-10-20T00:00:00.000Z" };
    const firstDescription = longDescription;
    const firstEvidence = sourceEvidence(firstPayload, sourceExternalId, oldFirstObservation, firstDescription);
    const firstObservationId = await insertObservation(context, {
      sourceExternalId,
      sourceUrl,
      retrievedAt: oldFirstObservation,
      description: firstDescription,
      payload: firstPayload,
      normalizedEvidence: firstEvidence,
    });
    const firstNormalization = await runNormalization(pool, {
      context,
      observationIds: [firstObservationId],
      limit: 1,
    });
    expect(firstNormalization.totalProcessed).toBe(1);
    const canonicalJobId = firstNormalization.details[0]?.canonicalJobId;
    const jobVersionId = firstNormalization.details[0]?.versionId;
    if (!canonicalJobId || !jobVersionId) throw new Error("Initial normalization did not create canonical lineage.");
    const job: JobFixture = { workspaceId: context.workspaceId, canonicalJobId, jobVersionId, title: "Platform Engineer" };

    const archiveRun = await runJobArchive(pool, {
      mode: "APPLY",
      workspaceId: context.workspaceId,
      runStartedAt,
      maxArchives: 10,
    });
    expect(archiveRun.archived_count).toBe(1);

    const repeatPayload = { posted_at: oldPublicationDate, updated_at: "2026-10-25T00:00:00.000Z" };
    const repeatDescription = `${longDescription} Updated responsibilities, no new posting date.`;
    const repeatEvidence = sourceEvidence(repeatPayload, sourceExternalId, new Date().toISOString(), repeatDescription);
    const repeatedObservationId = await insertObservation(context, {
      sourceExternalId,
      sourceUrl,
      retrievedAt: new Date().toISOString(),
      description: repeatDescription,
      payload: repeatPayload,
      normalizedEvidence: repeatEvidence,
    });
    await pool.query("DROP INDEX IF EXISTS uq_job_versions_workspace_canonical_posting_identity");
    const repeatedNormalization = await runNormalization(pool, {
      context,
      observationIds: [repeatedObservationId],
      limit: 1,
    });
    expect(repeatedNormalization.totalProcessed).toBe(1);
    expect((await readArchiveState(job)).archived_at).not.toBeNull();
    const updatedJobVersionId = repeatedNormalization.details[0]?.versionId;
    if (!updatedJobVersionId) throw new Error("Updated-description observation did not create a version.");

    const repostDate = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const repostPayload = { posted_at: oldPublicationDate, reposted_at: repostDate };
    const repostEvidence = sourceEvidence(repostPayload, sourceExternalId, new Date().toISOString(), repeatDescription);
    const repostObservationId = await insertObservation(context, {
      sourceExternalId,
      sourceUrl,
      retrievedAt: new Date().toISOString(),
      description: repeatDescription,
      payload: repostPayload,
      normalizedEvidence: repostEvidence,
    });
    const repostNormalization = await runNormalization(pool, {
      context,
      observationIds: [repostObservationId],
      limit: 1,
    });
    expect(repostNormalization.totalProcessed).toBe(1);
    expect((await readArchiveState(job)).archived_at).toBeNull();
    const events = await pool.query<{ action: string; reason: string }>(
      `SELECT action, reason FROM job_archive_events
       WHERE workspace_id = $1 AND canonical_job_id = $2
       ORDER BY event_at DESC, id DESC LIMIT 1`,
      [context.workspaceId, job.canonicalJobId],
    );
    expect(events.rows[0]).toMatchObject({
      action: "REPOST_REACTIVATED",
      reason: "GENUINE_REPOST_DATE_EXCEEDS_ARCHIVE_REFERENCE",
    });
    const version = await pool.query<{ reposted_at: Date | null; freshness_basis: string | null }>(
      `SELECT reposted_at, freshness_basis FROM job_versions WHERE workspace_id = $1 AND id = $2`,
      [context.workspaceId, updatedJobVersionId],
    );
    expect(version.rows[0]?.freshness_basis).toBe("REPOSTED_AT");
    expect(version.rows[0]?.reposted_at).toBeInstanceOf(Date);
  });

  it("migration 111 widens the archive basis constraints without accepting unknown bases", async () => {
    const constraints = await pool.query<{ conname: string; definition: string }>(
      `SELECT conname, pg_get_constraintdef(oid) AS definition
       FROM pg_constraint
       WHERE conname IN ('canonical_jobs_archive_metadata_check', 'job_archive_events_age_basis_check')
       ORDER BY conname`,
    );
    expect(constraints.rows.map((row) => row.conname)).toEqual([
      "canonical_jobs_archive_metadata_check",
      "job_archive_events_age_basis_check",
    ]);
    for (const row of constraints.rows) {
      expect(row.definition).toContain("HARD_REJECTED_DECISION");
      expect(row.definition).toContain("OBSERVED_AGE_PUBLICATION_UNKNOWN");
    }
    const context = await createWorkspace("basis-constraint");
    const job = await createJobFixture(context, { sourcePublishedAt: oldPublicationDate });
    const run = await pool.query<{ id: string }>(
      // A completed, failed dry run: it must not become the operational status's last success.
      `INSERT INTO job_archive_runs (run_started_at, cutoff_at, mode, status, completed_at)
       VALUES ($1, $2, 'DRY_RUN', 'FAILED', $1) RETURNING id::text`,
      [runStartedAt, subtractCalendarMonths(runStartedAt, 3)],
    );
    await expect(pool.query(
      `UPDATE canonical_jobs
       SET archived_at = NOW(), archive_reason = 'X', archive_age_basis = 'NOT_A_BASIS',
           archive_reference_at = NOW(), archive_run_id = $3
       WHERE workspace_id = $1 AND id = $2`,
      [job.workspaceId, job.canonicalJobId, run.rows[0]?.id],
    )).rejects.toThrow(/canonical_jobs_archive_metadata_check/);
  });

  it("archives hard-rejected jobs the day they are rejected, excluding saved sources and protected jobs, then restores", async () => {
    const context = await createWorkspace("hard-rejected");
    const recent = new Date(runStartedAt.getTime() - 5 * 24 * 60 * 60 * 1000).toISOString();
    const decidedAt = new Date(runStartedAt.getTime() - 3 * 60 * 60 * 1000);

    const eligible = await createJobFixture(context, { sourcePublishedAt: recent, firstSeenAt: recent });
    const eligibleGateId = await markGateOutcome(eligible, { decidedAt, codes: ["ONSITE_ONLY", "TRAVEL_OVER_LIMIT"] });
    const linkedInSaved = await createJobFixture(context, { sourcePublishedAt: recent, firstSeenAt: recent });
    await markGateOutcome(linkedInSaved);
    await addSourceObservation(linkedInSaved, "LINKEDIN_SAVED");
    const mcfSaved = await createJobFixture(context, { sourcePublishedAt: recent, firstSeenAt: recent });
    await markGateOutcome(mcfSaved);
    await addSourceObservation(mcfSaved, "MCF_SAVED");
    const held = await createJobFixture(context, { sourcePublishedAt: recent, firstSeenAt: recent });
    await markGateOutcome(held);
    const applied = await createJobFixture(context, { sourcePublishedAt: recent, firstSeenAt: recent });
    await markGateOutcome(applied);
    await pool.query(
      `INSERT INTO application_records (workspace_id, user_id, canonical_job_id, job_version_id, status)
       VALUES ($1, $2, $3, $4, 'APPLIED')`,
      [context.workspaceId, context.userId, applied.canonicalJobId, applied.jobVersionId],
    );
    const needsVerification = await createJobFixture(context, { sourcePublishedAt: recent, firstSeenAt: recent });
    await markGateOutcome(needsVerification, { processingState: "NEEDS_VERIFICATION", gateDecision: "NEEDS_VERIFICATION", codes: ["WORK_MODE_UNKNOWN"] });
    const passed = await createJobFixture(context, { sourcePublishedAt: recent, firstSeenAt: recent });
    await markGateOutcome(passed, { processingState: "PREQUALIFIED", gateDecision: "PASS", codes: [] });
    const noCodes = await createJobFixture(context, { sourcePublishedAt: recent, firstSeenAt: recent });
    await markGateOutcome(noCodes, { codes: [] });
    const legacyNoGateRow = await createJobFixture(context, { sourcePublishedAt: recent, firstSeenAt: recent });
    await markGateOutcome(legacyNoGateRow, { gateRow: false, codes: ["SALARY_BELOW_FLOOR"] });
    // Qualifies under both rules: the hard-rejected rule runs first and gives the specific reason.
    const oldAndRejected = await createJobFixture(context, { sourcePublishedAt: oldPublicationDate });
    await markGateOutcome(oldAndRejected);
    // Only the age rule applies.
    const oldOnly = await createJobFixture(context, { sourcePublishedAt: oldPublicationDate });

    const holdClient = await pool.connect();
    try {
      await createArchiveHold(holdClient, {
        workspaceId: context.workspaceId,
        canonicalJobId: held.canonicalJobId,
        holdReason: "Keep this rejected role visible for a manual check.",
        holdType: "USER_PRESERVE",
        createdBy: `user:${context.userId}`,
        expiresAt: new Date(Math.max(runStartedAt.getTime(), Date.now()) + 7 * 24 * 60 * 60 * 1000),
      });
    } finally {
      holdClient.release();
    }
    const pendingTask = await pool.query<{ id: string }>(
      `INSERT INTO pipeline_tasks (workspace_id, task_type, task_key, payload, context_fingerprint, status)
       VALUES ($1, 'ROUTE_LANES', $2, $3::jsonb, 'hard-rejected-archive-test', 'PENDING') RETURNING id::text`,
      [context.workspaceId, `hard-rejected-${randomUUID()}`,
        JSON.stringify({ canonical_job_id: eligible.canonicalJobId, job_version_id: eligible.jobVersionId })],
    );

    expect(await inRejectedAudit(eligible)).toBe(true);
    const rejectedBefore = await rejectedUnmatchedCount(context);

    const dryRun = await runJobArchive(pool, {
      mode: "DRY_RUN", rule: "hard-rejected", workspaceId: context.workspaceId, runStartedAt, maxArchives: 10,
    });
    expect(dryRun.rule).toBe("hard-rejected");
    expect(dryRun.scanned_count).toBe(0);
    expect(dryRun.hard_rejected).toMatchObject({
      enabled: true,
      // eligible, linkedInSaved, mcfSaved, held, applied, noCodes, legacyNoGateRow, oldAndRejected
      scanned_count: 8,
      eligible_count: 3,
      archived_count: 0,
      protected_count: 2,
      excluded_saved_source_count: 2,
      missing_reason_codes_count: 1,
      unverifiable_decision_count: 0,
      reference_fallback_count: 1,
      failed_count: 0,
      candidate_count: 3,
    });
    expect(dryRun.hard_rejected.candidates.map((candidate) => candidate.canonical_job_id).sort()).toEqual(
      [eligible.canonicalJobId, legacyNoGateRow.canonicalJobId, oldAndRejected.canonicalJobId].sort(),
    );
    expect((await readFullArchiveState(eligible)).archived_at).toBeNull();

    // A deferred cap is reported, not silently dropped.
    const capped = await runJobArchive(pool, {
      mode: "DRY_RUN", rule: "hard-rejected", workspaceId: context.workspaceId, runStartedAt, maxArchives: 1,
    });
    expect(capped.hard_rejected).toMatchObject({ eligible_count: 3, candidate_count: 1, deferred_count: 2 });

    const applied1 = await runJobArchive(pool, {
      mode: "APPLY", rule: "all", workspaceId: context.workspaceId, runStartedAt, maxArchives: 10,
    });
    expect(applied1.run_status).toBe("SUCCEEDED");
    expect(applied1.hard_rejected.archived_count).toBe(3);
    // The age rule scanned only what the hard-rejected rule left active and archived oldOnly.
    expect(applied1.archived_count).toBe(1);
    expect(applied1.candidates.map((candidate) => candidate.canonical_job_id)).toEqual([oldOnly.canonicalJobId]);

    const eligibleState = await readFullArchiveState(eligible);
    expect(eligibleState).toMatchObject({
      archive_reason: "HARD_REJECTED_PERMANENT",
      archive_age_basis: "HARD_REJECTED_DECISION",
      archive_run_id: applied1.run_id,
    });
    expect(eligibleState.archived_at?.toISOString()).toBe(runStartedAt.toISOString());
    expect(eligibleState.archive_reference_at?.toISOString()).toBe(decidedAt.toISOString());
    expect((await readFullArchiveState(oldAndRejected)).archive_reason).toBe("HARD_REJECTED_PERMANENT");
    expect((await readFullArchiveState(oldOnly)).archive_reason).toBe("JOB_OLDER_THAN_THREE_CALENDAR_MONTHS");
    for (const kept of [linkedInSaved, mcfSaved, held, applied, needsVerification, passed, noCodes]) {
      expect((await readFullArchiveState(kept)).archived_at).toBeNull();
    }

    const events = await pool.query<{ canonical_job_id: string; reason: string; age_basis: string; reference_at: Date; details: Record<string, unknown> }>(
      `SELECT canonical_job_id::text, reason, age_basis, reference_at, details
       FROM job_archive_events
       WHERE workspace_id = $1 AND action = 'ARCHIVED' AND reason = 'HARD_REJECTED_PERMANENT'`,
      [context.workspaceId],
    );
    expect(events.rows).toHaveLength(3);
    const eligibleEvent = events.rows.find((row) => row.canonical_job_id === eligible.canonicalJobId);
    expect(eligibleEvent?.age_basis).toBe("HARD_REJECTED_DECISION");
    expect(eligibleEvent?.details).toMatchObject({
      reference_source: "GATE_DECISION",
      gate_decision_id: eligibleGateId,
      rejection_codes: ["ONSITE_ONLY", "TRAVEL_OVER_LIMIT"],
    });
    expect(events.rows.find((row) => row.canonical_job_id === legacyNoGateRow.canonicalJobId)?.details)
      .toMatchObject({ reference_source: "CANONICAL_UPDATED_AT_FALLBACK", gate_decision_id: null });

    const task = await pool.query<{ status: string; repair_action: string | null }>(
      `SELECT status, repair_action FROM pipeline_tasks WHERE workspace_id = $1 AND id = $2::uuid`,
      [context.workspaceId, pendingTask.rows[0]?.id],
    );
    expect(task.rows[0]).toEqual({ status: "COMPLETED", repair_action: "SKIPPED_ARCHIVED_JOB" });

    // Read models: the archived rejections leave the Rejected list and count and appear in the Archive.
    expect(await inRejectedAudit(eligible)).toBe(false);
    expect(await inRejectedAudit(linkedInSaved)).toBe(true);
    expect(await rejectedUnmatchedCount(context)).toBe(rejectedBefore - 3);
    const archiveList = await listArchivedJobsWithOperationalStatus(pool, {
      workspaceId: context.workspaceId, userId: context.userId, limit: 20, offset: 0,
    });
    expect(archiveList.totalCount).toBe(4);
    expect(archiveList.jobs).toEqual(expect.arrayContaining([
      expect.objectContaining({
        canonical_job_id: eligible.canonicalJobId,
        archive_reason: "HARD_REJECTED_PERMANENT",
        archive_age_basis: "HARD_REJECTED_DECISION",
        processing_state: "HARD_REJECTED",
      }),
    ]));

    const persistedRun = await pool.query<{ report_summary: { rule?: string; hard_rejected?: { archived_count?: number } } }>(
      `SELECT report_summary FROM job_archive_runs WHERE id = $1`,
      [applied1.run_id],
    );
    expect(persistedRun.rows[0]?.report_summary.rule).toBe("all");
    expect(persistedRun.rows[0]?.report_summary.hard_rejected?.archived_count).toBe(3);

    const rerun = await runJobArchive(pool, {
      mode: "APPLY", rule: "hard-rejected", workspaceId: context.workspaceId, runStartedAt, maxArchives: 10,
    });
    expect(rerun.hard_rejected.archived_count).toBe(0);
    expect(rerun.hard_rejected.scanned_count).toBe(5);

    // Restore works for the new reason and queues a forced gate re-run.
    const restoreClient = await pool.connect();
    try {
      await restoreClient.query("BEGIN");
      const restored = await restoreArchivedJob(restoreClient, {
        workspaceId: context.workspaceId,
        canonicalJobId: eligible.canonicalJobId,
        actor: `user:${context.userId}`,
        reason: "Employer confirmed remote work.",
        context,
      });
      await restoreClient.query("COMMIT");
      expect(restored).toMatchObject({ restored: true, reasonCode: "RESTORED" });
      expect(restored.reassessmentTaskId).not.toBeNull();
      expect(restored.hold?.hold_type).toBe("RESTORE_REASSESSMENT");
    } finally {
      restoreClient.release();
    }
    expect(await readFullArchiveState(eligible)).toMatchObject({
      archived_at: null, archive_reason: null, archive_age_basis: null, archive_reference_at: null, archive_run_id: null,
    });
    const restoreEvent = await pool.query<{ details: Record<string, unknown> }>(
      `SELECT details FROM job_archive_events
       WHERE workspace_id = $1 AND canonical_job_id = $2 AND action = 'RESTORED'`,
      [context.workspaceId, eligible.canonicalJobId],
    );
    expect(restoreEvent.rows[0]?.details).toMatchObject({
      previous_archive_reason: "HARD_REJECTED_PERMANENT",
      previous_age_basis: "HARD_REJECTED_DECISION",
    });
    expect(await inRejectedAudit(eligible)).toBe(true);
    // The reassessment hold keeps the restored job active while the gate re-runs.
    const afterRestore = await runJobArchive(pool, {
      mode: "APPLY", rule: "hard-rejected", workspaceId: context.workspaceId, runStartedAt: new Date(), maxArchives: 10,
    });
    expect(afterRestore.hard_rejected.archived_count).toBe(0);
    expect((await readFullArchiveState(eligible)).archived_at).toBeNull();
  });

  it("restores a HARD_REJECTED_PERMANENT archive when the owner re-saves the job, but not for other sources", async () => {
    const context = await createWorkspace("hard-rejected-resave");
    const sourceExternalId = `resave-${randomUUID()}`;
    const sourceUrl = `https://jobs.example.test/${sourceExternalId}`;
    const recent = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    const firstPayload = { posted_at: recent };
    const firstObservationId = await insertObservation(context, {
      sourceExternalId,
      sourceUrl,
      retrievedAt: recent,
      description: longDescription,
      payload: firstPayload,
      normalizedEvidence: sourceEvidence(firstPayload, sourceExternalId, recent, longDescription),
    });
    const first = await runNormalization(pool, { context, observationIds: [firstObservationId], limit: 1 });
    const canonicalJobId = first.details[0]?.canonicalJobId;
    const jobVersionId = first.details[0]?.versionId;
    if (!canonicalJobId || !jobVersionId) throw new Error("Initial normalization did not create canonical lineage.");
    const job: JobFixture = { workspaceId: context.workspaceId, canonicalJobId, jobVersionId, title: "Platform Engineer" };
    await markGateOutcome(job, { decidedAt: new Date(Date.now() - 60 * 60 * 1000) });

    const archived = await runJobArchive(pool, {
      mode: "APPLY", rule: "hard-rejected", workspaceId: context.workspaceId, runStartedAt: new Date(), maxArchives: 10,
    });
    expect(archived.hard_rejected.archived_count).toBe(1);
    expect((await readFullArchiveState(job)).archive_reason).toBe("HARD_REJECTED_PERMANENT");

    const insertSourceObservation = async (sourceName: string, suffix: string): Promise<string> => {
      const id = randomUUID();
      await pool.query(
        `INSERT INTO raw_job_observations (
           id, workspace_id, source_name, source_external_id, source_url, retrieved_at,
           company_name, title, description_raw, raw_payload, raw_payload_hash, processing_status
         ) VALUES ($1, $2, $3, $4, $5, NOW(), 'Repost Test Company', 'Platform Engineer', $6,
                   '{}'::jsonb, $7, 'PENDING')`,
        [id, context.workspaceId, sourceName, `${sourceName}-${suffix}`, sourceUrl, longDescription,
          `raw-${sourceName}-${suffix}`],
      );
      return id;
    };

    // Ingestion re-seeing the job from a non-saved source keeps it archived.
    const reseenId = await insertSourceObservation("LINKEDIN", randomUUID());
    const reseen = await runNormalization(pool, { context, observationIds: [reseenId], limit: 1 });
    expect(reseen.totalErrors).toBe(0);
    expect(reseen.details[0]?.canonicalJobId).toBe(canonicalJobId);
    expect((await readFullArchiveState(job)).archived_at).not.toBeNull();

    // The owner saving it on LinkedIn restores it for re-evaluation.
    const savedId = await insertSourceObservation("LINKEDIN_SAVED", randomUUID());
    const saved = await runNormalization(pool, { context, observationIds: [savedId], limit: 1 });
    expect(saved.totalErrors).toBe(0);
    expect(saved.details[0]?.canonicalJobId).toBe(canonicalJobId);
    expect((await readFullArchiveState(job)).archived_at).toBeNull();
    const restoreEvent = await pool.query<{ actor: string; reason: string; details: Record<string, unknown> }>(
      `SELECT actor, reason, details FROM job_archive_events
       WHERE workspace_id = $1 AND canonical_job_id = $2 AND action = 'RESTORED'`,
      [context.workspaceId, canonicalJobId],
    );
    expect(restoreEvent.rows).toHaveLength(1);
    expect(restoreEvent.rows[0]).toMatchObject({
      actor: "system:source-normalizer",
      reason: "OWNER_SAVED_SOURCE_OBSERVATION",
      details: {
        restore_trigger: "OWNER_SAVED_SOURCE_OBSERVATION",
        source_name: "LINKEDIN_SAVED",
        observation_id: savedId,
        previous_archive_reason: "HARD_REJECTED_PERMANENT",
      },
    });
    const gateTask = await pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM pipeline_tasks
       WHERE workspace_id = $1 AND task_type = 'APPLY_HARD_GATES'
         AND payload->>'canonical_job_id' = $2 AND status = 'PENDING'`,
      [context.workspaceId, canonicalJobId],
    );
    expect(gateTask.rows[0]?.count).toBe(1);

    // Now that it is the owner's saved job, the hard-rejected rule never archives it again,
    // even after the restore hold expires.
    await pool.query(
      `UPDATE job_archive_holds SET released_at = NOW(), released_by = 'test', release_reason = 'test'
       WHERE workspace_id = $1 AND canonical_job_id = $2 AND released_at IS NULL`,
      [context.workspaceId, canonicalJobId],
    );
    await markGateOutcome(job, { decidedAt: new Date() });
    const later = await runJobArchive(pool, {
      mode: "APPLY", rule: "hard-rejected", workspaceId: context.workspaceId, runStartedAt: new Date(), maxArchives: 10,
    });
    expect(later.hard_rejected).toMatchObject({ archived_count: 0, excluded_saved_source_count: 1 });

    // A job archived for age stays archived when the owner saves it (only HARD_REJECTED_PERMANENT
    // archives are restored by a re-save).
    const ageJob = await createJobFixture(context, { sourcePublishedAt: oldPublicationDate });
    const ageRun = await runJobArchive(pool, {
      mode: "APPLY", rule: "age", workspaceId: context.workspaceId, runStartedAt, maxArchives: 10,
    });
    expect(ageRun.hard_rejected.enabled).toBe(false);
    expect((await readFullArchiveState(ageJob)).archive_reason).toBe("JOB_OLDER_THAN_THREE_CALENDAR_MONTHS");
    const restoreClient = await pool.connect();
    try {
      const { restoreHardRejectedArchiveForOwnerSavedObservation } = await import("../../services/jobArchive.js");
      await restoreClient.query("BEGIN");
      const result = await restoreHardRejectedArchiveForOwnerSavedObservation(restoreClient, {
        workspaceId: context.workspaceId,
        canonicalJobId: ageJob.canonicalJobId,
        observationId: null,
        sourceName: "MCF_SAVED",
        context,
      });
      await restoreClient.query("COMMIT");
      expect(result).toBeNull();
    } finally {
      restoreClient.release();
    }
    expect((await readFullArchiveState(ageJob)).archived_at).not.toBeNull();
  });

  it("archives a posting whose real link was never stored under its own reason, not as closed, and restores it", async () => {
    const context = await createWorkspace("not-confirmable");
    const job = await createJobFixture(context);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const archived = await archiveJobsAsPostingNotConfirmable(client, {
        workspaceId: context.workspaceId,
        canonicalJobIds: [job.canonicalJobId],
        actor: "script:test",
        details: { restore_point: "test" },
      });
      await client.query("COMMIT");
      expect(archived).toEqual([job.canonicalJobId]);

      const row = await pool.query(
        `SELECT archived_at, archive_reason, archive_age_basis, processing_state FROM canonical_jobs WHERE id = $1`,
        [job.canonicalJobId],
      );
      expect(row.rows[0]).toMatchObject({ archive_reason: "POSTING_NOT_CONFIRMABLE", archive_age_basis: "POSTING_LINK_UNVERIFIABLE" });
      expect(row.rows[0].archived_at).not.toBeNull();
      // Unknown stays unknown: the job is archived, never marked closed.
      expect(String(row.rows[0].processing_state)).not.toMatch(/CLOSED/);
      const events = await pool.query(`SELECT action, age_basis FROM job_archive_events WHERE canonical_job_id = $1`, [job.canonicalJobId]);
      expect(events.rows).toEqual([{ action: "ARCHIVED", age_basis: "POSTING_LINK_UNVERIFIABLE" }]);

      await client.query("BEGIN");
      const restored = await restoreArchivedJob(client, {
        workspaceId: context.workspaceId,
        canonicalJobId: job.canonicalJobId,
        actor: `user:${context.userId}`,
        reason: "Real posting found.",
        context,
      });
      await client.query("COMMIT");
      expect(restored).toMatchObject({ restored: true, reasonCode: "RESTORED" });
      expect((await readFullArchiveState(job)).archived_at).toBeNull();
    } finally {
      client.release();
    }
  });

  describe("snippet-only alert jobs that were never fetched", () => {
    const snippet = "Senior data engineer. Singapore. Apply now.";

    async function createAlertSnippetJob(
      context: WorkspaceContext,
      options: { readonly lastSeen?: string; readonly fetchTask?: boolean; readonly extraSource?: string; readonly complete?: boolean; readonly sourceUrl?: string; readonly applyUrl?: string; readonly jobUrl?: string } = {},
    ): Promise<{ job: JobFixture; observationId: string }> {
      const job = await createJobFixture(context, { observationAt: null });
      await pool.query(
        `UPDATE job_versions SET description_text = $2 WHERE id = $1`,
        [job.jobVersionId, options.complete ? longDescription : snippet],
      );
      await pool.query(
        `UPDATE canonical_jobs SET description_quality_status = $2, gate_decision = 'PASS' WHERE id = $1`,
        [job.canonicalJobId, options.complete ? "COMPLETE" : "INCOMPLETE"],
      );
      if (options.jobUrl) await pool.query(`UPDATE canonical_jobs SET canonical_url = $2 WHERE id = $1`, [job.canonicalJobId, options.jobUrl]);
      const observationId = randomUUID();
      await pool.query(
        `INSERT INTO raw_job_observations (
           id, workspace_id, source_name, source_external_id, source_url, retrieved_at,
           company_name, title, description_raw, raw_payload, raw_payload_hash, processing_status, job_version_id,
           canonical_apply_url
         ) VALUES ($1, $2, 'GMAIL_ALERT', $3, $4, $5, 'Alert Co', $6, $7, '{}'::jsonb, $8, 'PROCESSED', $9, $10)`,
        [
          observationId, job.workspaceId, `alert-${job.canonicalJobId}`, options.sourceUrl ?? `https://alerts.example.test/jobs/${job.canonicalJobId}`,
          options.lastSeen ?? "2026-10-01T00:00:00.000Z", job.title, snippet, `raw-alert-${job.canonicalJobId}`, job.jobVersionId, options.applyUrl ?? null,
        ],
      );
      if (options.extraSource) await addSourceObservation(job, options.extraSource);
      if (options.fetchTask) {
        await pool.query(
          `INSERT INTO pipeline_tasks (workspace_id, task_type, task_key, payload, status)
           VALUES ($1, 'FETCH_JOB_CONTENT', $2, $3::jsonb, 'COMPLETED')`,
          [job.workspaceId, `FETCH_JOB_CONTENT:${observationId}:posting_fetch_v1:test`, JSON.stringify({ observation_id: observationId })],
        );
      }
      return { job, observationId };
    }

    async function candidateIds(context: WorkspaceContext, minAgeDays = 7): Promise<Map<string, boolean>> {
      const client = await pool.connect();
      try {
        const rows = await findSnippetOnlyArchiveCandidates(client, { workspaceId: context.workspaceId, minAgeDays });
        return new Map(rows.map((row) => [row.canonicalJobId, row.protected]));
      } finally {
        client.release();
      }
    }

    it("never archives a LinkedIn snippet job, by any of its links, in the dry-run choice or in the write", async () => {
      const context = await createWorkspace("snippet-linkedin");
      const linkedInLink = "https://www.linkedin.com/jobs/view/4900000301";
      const linkedIn = [
        await createAlertSnippetJob(context, { sourceUrl: linkedInLink }),
        // Only the job's own link is on LinkedIn, then only the observation's apply link.
        await createAlertSnippetJob(context, { jobUrl: linkedInLink }),
        await createAlertSnippetJob(context, { applyUrl: linkedInLink }),
      ].map((entry) => entry.job.canonicalJobId);
      const other = (await createAlertSnippetJob(context)).job.canonicalJobId;
      const client = await pool.connect();
      try {
        const rows = await findSnippetOnlyArchiveCandidates(client, { workspaceId: context.workspaceId, minAgeDays: 7 });
        const split = splitSnippetOnlyCandidates(rows);
        expect(split.eligible.map((row) => row.canonicalJobId)).toEqual([other]);
        expect(split.linkedInJobs.map((row) => row.canonicalJobId).sort()).toEqual([...linkedIn].sort());
        expect(split.protectedJobs).toEqual([]);

        await client.query("BEGIN");
        const written = await archiveEligibleSnippetOnlyJobs(client, {
          workspaceId: context.workspaceId, minAgeDays: 7, actor: "test:snippet-linkedin", restorePoint: "test",
        });
        await client.query("COMMIT");
        expect(written).toEqual({ selected: 1, archivedJobIds: [other] });
        const archived = await pool.query<{ id: string }>(
          `SELECT id::text AS id FROM canonical_jobs WHERE workspace_id = $1 AND archived_at IS NOT NULL`, [context.workspaceId]);
        expect(archived.rows.map((row) => row.id)).toEqual([other]);
      } finally {
        client.release();
      }
    });

    it("the script takes its dry-run choice and its write from these two functions only", () => {
      const source = readFileSync(path.resolve(process.cwd(), "scripts/archive_snippet_only_jobs.ts"), "utf8");
      expect(source).toContain("splitSnippetOnlyCandidates(candidates)");
      expect(source).toContain("await archiveEligibleSnippetOnlyJobs(");
      expect(source).not.toContain("archiveJobsAsPostingNotConfirmable");
      expect(source).not.toMatch(/candidates\.filter/);
    });

    it("selects only old, unfetched, alert-only snippets; archives them reversibly; leaves everything else", async () => {
      const context = await createWorkspace("snippet-only");
      const snippetOnly = await createAlertSnippetJob(context);
      const fetched = await createAlertSnippetJob(context, { fetchTask: true });
      const fullText = await createAlertSnippetJob(context, { complete: true });
      const saved = await createAlertSnippetJob(context, { extraSource: "LINKEDIN_SAVED" });
      const recent = await createAlertSnippetJob(context, { lastSeen: new Date().toISOString() });
      const removed = await createAlertSnippetJob(context);
      await pool.query(
        `UPDATE canonical_jobs SET processing_state = 'MANUALLY_REMOVED', processing_status = 'MANUALLY_REMOVED' WHERE id = $1`,
        [removed.job.canonicalJobId],
      );

      const found = await candidateIds(context);
      expect([...found.keys()]).toEqual([snippetOnly.job.canonicalJobId]);
      expect(found.get(snippetOnly.job.canonicalJobId)).toBe(false);
      for (const kept of [fetched, fullText, saved, recent, removed]) expect(found.has(kept.job.canonicalJobId)).toBe(false);

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const archived = await archiveJobsAsPostingNotConfirmable(client, {
          workspaceId: context.workspaceId,
          canonicalJobIds: [...found.keys()],
          actor: "script:test",
          details: { rule: "snippet-only-never-fetched" },
        });
        await client.query("COMMIT");
        expect(archived).toEqual([snippetOnly.job.canonicalJobId]);
        const state = await readFullArchiveState(snippetOnly.job);
        expect(state.archived_at).not.toBeNull();
        expect(state.archive_reason).toBe("POSTING_NOT_CONFIRMABLE");
        // Nothing else was touched, and nothing was deleted.
        for (const kept of [fetched, fullText, saved, recent, removed]) {
          expect((await readFullArchiveState(kept.job)).archived_at).toBeNull();
        }
        expect(Number((await pool.query(`SELECT COUNT(*)::int AS n FROM canonical_jobs WHERE workspace_id = $1`, [context.workspaceId])).rows[0].n)).toBe(6);
        // A second pass finds nothing left.
        expect((await candidateIds(context)).size).toBe(0);

        await client.query("BEGIN");
        const restored = await restoreArchivedJob(client, {
          workspaceId: context.workspaceId,
          canonicalJobId: snippetOnly.job.canonicalJobId,
          actor: `user:${context.userId}`,
          reason: "Real posting found.",
          context,
        });
        await client.query("COMMIT");
        expect(restored).toMatchObject({ restored: true });
        expect((await readFullArchiveState(snippetOnly.job)).archived_at).toBeNull();
      } finally {
        client.release();
      }
    });

    it("flags a job with an active application as protected so the caller skips it", async () => {
      const context = await createWorkspace("snippet-protected");
      const { job } = await createAlertSnippetJob(context);
      await pool.query(
        `INSERT INTO application_records (workspace_id, user_id, canonical_job_id, job_version_id, status)
         VALUES ($1, $2, $3, $4, 'APPLIED')`,
        [context.workspaceId, context.userId, job.canonicalJobId, job.jobVersionId],
      );
      const found = await candidateIds(context);
      expect(found.get(job.canonicalJobId)).toBe(true);
    });
  });
});
