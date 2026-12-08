import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { GATE_VERSION } from "../../contracts/version.js";
import { isLocalPostgresConnectionString } from "../../db/pgSsl.js";
import { runPipelineStageTaskWorker, seedRecoverablePipelineTasks } from "../../tasks/stageTaskWorker.js";
import { insertCompletePostingEvidence } from "../fixtures/completePostingEvidence.js";
import { openPipelineStack, type PipelineStack, type StackJob } from "../fixtures/pipelineStackFixture.js";

// Real PostgreSQL, real worker. Synthetic jobs only.
const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "";
const skipReal = !databaseUrl || !isLocalPostgresConnectionString(databaseUrl);
if (process.env.REQUIRE_POSTGRES_INTEGRATION === "true" && skipReal) {
  throw new Error("CI must run the gate refresh superseded-version test against its PostgreSQL service.");
}

let stack: PipelineStack | undefined;
const s = (): PipelineStack => { if (!stack) throw new Error("not initialised"); return stack; };

/** The job's first version is gated under an older gate version, so the version seed creates a refresh task for it. */
async function jobWithRefreshTask(key: string): Promise<{ job: StackJob; taskId: string }> {
  const job = await s().seedRoutableJob(key);
  await s().db.query(
    `UPDATE canonical_jobs SET description_quality_status = 'COMPLETE', processing_state = 'MATCHED', processing_status = 'MATCHED'
      WHERE id = $1`,
    [job.canonicalJobId],
  );
  await s().db.query(
    `INSERT INTO gate_decisions (workspace_id, canonical_job_id, job_version_id, gate_version, decision)
     VALUES ($1, $2, $3, 'gate-2000-01.1', 'PASS')`,
    [s().ctx.workspaceId, job.canonicalJobId, job.jobVersionId],
  );
  await seedRecoverablePipelineTasks(s().db, {
    context: s().ctx, taskTypes: ["APPLY_HARD_GATES"], includeTestFixtures: true, jobVersionIds: [job.jobVersionId],
  });
  const { rows } = await s().db.query<{ id: string; payload: Record<string, unknown> }>(
    `SELECT id, payload FROM pipeline_tasks WHERE task_type = 'APPLY_HARD_GATES' AND payload->>'job_version_id' = $1`,
    [job.jobVersionId],
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]!.payload.version_refresh).toBe(true);
  return { job, taskId: rows[0]!.id };
}

/** A later import normalises a new version of the same job; it is gated under the running gate version. */
async function supersedeWithGatedVersion(job: StackJob, key: string): Promise<string> {
  const { workspaceId } = s().ctx;
  const description = `About the role: zebra telemetry platform engineer (${key}, revised posting). Responsibilities: operate services.`;
  const version = await s().db.query<{ id: string }>(
    `INSERT INTO job_versions (workspace_id, canonical_job_id, version_number, content_hash, description_text)
     VALUES ($1, $2, 2, $3, $4) RETURNING id`,
    [workspaceId, job.canonicalJobId, `${job.contentHash}-v2`, description],
  );
  const newVersionId = version.rows[0]!.id;
  await s().db.query(`UPDATE canonical_jobs SET latest_job_version_id = $1 WHERE workspace_id = $2 AND id = $3`,
    [newVersionId, workspaceId, job.canonicalJobId]);
  await insertCompletePostingEvidence(s().db, {
    workspaceId, jobVersionId: newVersionId, companyName: "Synthetic Zebra Stack Fixture",
    title: "Zebra Telemetry Platform Engineer", sourceUrl: `https://example.test/zebra-refresh-${key}-v2`, description,
  });
  await s().db.query(
    `INSERT INTO gate_decisions (workspace_id, canonical_job_id, job_version_id, gate_version, decision)
     VALUES ($1, $2, $3, $4, 'PASS')`,
    [workspaceId, job.canonicalJobId, newVersionId, GATE_VERSION],
  );
  return newVersionId;
}

async function runGateWorker(job: StackJob): Promise<void> {
  await runPipelineStageTaskWorker(s().db, {
    context: s().ctx, seed: false, includeTestFixtures: true, reconcileStalePending: false, heartbeatSeconds: 0,
    minTimeToStartTaskMs: 0, maxTasks: 10, taskTypes: ["APPLY_HARD_GATES"], jobVersionIds: [job.jobVersionId],
  });
}

async function taskRow(taskId: string) {
  const { rows } = await s().db.query<{ status: string; last_error: string | null; repair_action: string | null }>(
    `SELECT status, last_error, repair_action FROM pipeline_tasks WHERE id = $1`, [taskId]);
  return rows[0]!;
}

async function gateRows(job: StackJob): Promise<string[]> {
  const { rows } = await s().db.query<{ id: string }>(
    `SELECT id::text AS id FROM gate_decisions WHERE canonical_job_id = $1 ORDER BY id`, [job.canonicalJobId]);
  return rows.map((row) => row.id);
}

describe.skipIf(skipReal)("a gate version refresh for a superseded job version (PostgreSQL)", { timeout: 120_000 }, () => {
  beforeAll(async () => { stack = await openPipelineStack(databaseUrl, "gate_refresh_superseded"); }, 180_000);
  afterAll(async () => { await stack?.close(); });

  // Before the fix this exact task failed with "Forced task ... has a non-forced TaskIntentV2 mode." (forcedTaskReroute.ts),
  // retried to the attempt limit, became DEAD_LETTER and set the job to PROCESSING_ERROR.
  it("completes as a recorded no-op instead of failing with the non-forced-mode error and dead-lettering", async () => {
    const { job, taskId } = await jobWithRefreshTask("superseded");
    const newVersionId = await supersedeWithGatedVersion(job, "superseded");
    const gatesBefore = await gateRows(job);
    const tasksBefore = (await s().db.query(`SELECT 1 FROM pipeline_tasks WHERE task_type = 'APPLY_HARD_GATES'`)).rowCount;

    await runGateWorker(job);

    expect(await taskRow(taskId)).toEqual({
      status: "COMPLETED", last_error: null, repair_action: "SUPERSEDED_BY_NEWER_JOB_VERSION",
    });
    const dead = await s().db.query(`SELECT 1 FROM pipeline_tasks WHERE status = 'DEAD_LETTER' AND payload->>'canonical_job_id' = $1`,
      [job.canonicalJobId]);
    expect(dead.rows).toHaveLength(0);
    const state = (await s().db.query<{ state: string; latest: string; reason: string | null }>(
      `SELECT processing_state AS state, latest_job_version_id::text AS latest, rejection_reason AS reason FROM canonical_jobs WHERE id = $1`,
      [job.canonicalJobId])).rows[0]!;
    expect(state.state).toBe("MATCHED");
    expect(state.reason ?? "").not.toContain("ENGINE_ERROR");
    expect(state.latest).toBe(newVersionId);
    // No stored gate decision is removed or added, and no successor task is created for the newer version.
    expect(await gateRows(job)).toEqual(gatesBefore);
    expect((await s().db.query(`SELECT 1 FROM pipeline_tasks WHERE task_type = 'APPLY_HARD_GATES'`)).rowCount).toBe(tasksBefore);
  });

  it("the version seed does not queue the superseded version again and leaves the newer, current version alone", async () => {
    const { job } = await jobWithRefreshTask("no-reseed");
    await supersedeWithGatedVersion(job, "no-reseed");
    await runGateWorker(job);
    const before = (await s().db.query(`SELECT 1 FROM pipeline_tasks WHERE task_type = 'APPLY_HARD_GATES'`)).rowCount;
    await seedRecoverablePipelineTasks(s().db, {
      context: s().ctx, taskTypes: ["APPLY_HARD_GATES"], includeTestFixtures: true, jobVersionIds: [job.jobVersionId],
    });
    expect((await s().db.query(`SELECT 1 FROM pipeline_tasks WHERE task_type = 'APPLY_HARD_GATES'`)).rowCount).toBe(before);
  });
});
