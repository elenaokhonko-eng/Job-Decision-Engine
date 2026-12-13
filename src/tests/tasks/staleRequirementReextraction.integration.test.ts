import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { isLocalPostgresConnectionString } from "../../db/pgSsl.js";
import { DETERMINISTIC_EXTRACTOR_VERSION } from "../../requirements/deterministicExtractors.js";
import { enqueuePipelineTask } from "../../tasks/pipelineTasks.js";
import { guardDryRun } from "../../tasks/blockedTaskClosure.js";
import {
  applyStaleRequirementReextractions,
  queueStaleRequirementReextractions,
  type ReextractResult,
} from "../../tasks/staleRequirementReextraction.js";
import {
  defaultPipelineStageWorkerDependencies,
  runPipelineStageTaskWorker,
} from "../../tasks/stageTaskWorker.js";
import { openPipelineStack, type PipelineStack, type StackJob } from "../fixtures/pipelineStackFixture.js";

// Real PostgreSQL and the real worker; synthetic jobs only. The operator command queues ONE forced re-extraction keyed by the
// stale active set, even when the automatic `:repair` task of the same extractor version is already a COMPLETED no-op.
const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "";
const skipReal = !databaseUrl || !isLocalPostgresConnectionString(databaseUrl);
if (["1", "true"].includes(process.env.REQUIRE_POSTGRES_INTEGRATION ?? "") && skipReal) {
  throw new Error("CI must run the stale re-extraction command tests against its PostgreSQL service.");
}

let stack: PipelineStack | undefined;
const s = (): PipelineStack => { if (!stack) throw new Error("not initialised"); return stack; };

const OLD_VERSION = { extractorVersion: "deterministic-fixture-v1" };

async function setState(job: StackJob, state: string, disposition: string | null = null): Promise<void> {
  await s().db.query(
    `UPDATE canonical_jobs SET processing_state = $3, processing_status = $3, routing_disposition = $4,
            primary_lane = COALESCE(primary_lane, 'CORE_AI_DATA')
      WHERE workspace_id = $1 AND id = $2`,
    [s().ctx.workspaceId, job.canonicalJobId, state, disposition],
  );
}

async function extractTasks(job: StackJob) {
  const { rows } = await s().db.query<{ id: string; task_key: string; status: string; payload: Record<string, unknown> }>(
    `SELECT id::text AS id, task_key, status, payload FROM pipeline_tasks
      WHERE workspace_id = $1 AND task_type = 'EXTRACT_DETERMINISTIC_REQUIREMENTS' AND payload->>'job_version_id' = $2
      ORDER BY created_at`,
    [s().ctx.workspaceId, job.jobVersionId],
  );
  return rows;
}

async function completedEarlierRepair(job: StackJob): Promise<void> {
  await enqueuePipelineTask({
    taskType: "EXTRACT_DETERMINISTIC_REQUIREMENTS",
    taskKey: `EXTRACT_DETERMINISTIC_REQUIREMENTS:${job.jobVersionId}:${DETERMINISTIC_EXTRACTOR_VERSION}:repair`,
    maxAttempts: 3,
    payload: { canonical_job_id: job.canonicalJobId, job_version_id: job.jobVersionId, repair_existing_state: true },
  } as never, s().db, { context: s().ctx });
  await s().db.query(
    `UPDATE pipeline_tasks SET status = 'COMPLETED', completed_at = NOW()
      WHERE workspace_id = $1 AND task_type = 'EXTRACT_DETERMINISTIC_REQUIREMENTS' AND payload->>'job_version_id' = $2`,
    [s().ctx.workspaceId, job.jobVersionId]);
}

async function activeSet(job: StackJob): Promise<{ id: string | null; version: string | null }> {
  const { rows } = await s().db.query<{ id: string | null; v: string | null }>(
    `SELECT jv.active_requirement_set_id::text AS id, ri.deterministic_extractor_version AS v FROM job_versions jv
       LEFT JOIN requirement_sets rs ON rs.id = jv.active_requirement_set_id
       LEFT JOIN requirement_set_identities ri ON ri.id = rs.requirement_identity_id
      WHERE jv.workspace_id = $1 AND jv.id = $2`,
    [s().ctx.workspaceId, job.jobVersionId]);
  return { id: rows[0]?.id ?? null, version: rows[0]?.v ?? null };
}

const run = (...jobs: StackJob[]): Promise<ReextractResult> =>
  queueStaleRequirementReextractions(s().db, s().ctx, jobs.map((job) => job.jobVersionId));

async function counts(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const table of ["pipeline_tasks", "pipeline_task_attempts", "job_versions", "requirement_sets", "requirement_extraction_runs", "canonical_jobs"]) {
    const { rows } = await s().db.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM ${table}`);
    out[table] = rows[0]!.n;
  }
  const hash = await s().db.query<{ h: string }>(
    `SELECT md5(string_agg(processing_state || coalesce(latest_job_version_id::text, ''), ',' ORDER BY id)) AS h FROM canonical_jobs`);
  out.hash = hash.rows[0]!.h as never;
  return out;
}

describe.skipIf(skipReal)("operator re-extraction of stale requirement sets (PostgreSQL)", () => {
  beforeAll(async () => { stack = await openPipelineStack(databaseUrl, "reextract_cmd"); }, 180_000);
  afterAll(async () => { await stack?.close(); });

  it("queues exactly one reextract task for a stale MATCHED complete-content version, even past a COMPLETED :repair task, and is idempotent", async () => {
    const job = await s().seedRoutableJob("queue", undefined, OLD_VERSION);
    await setState(job, "MATCHED", "ROUTED");
    await completedEarlierRepair(job);
    const stale = await activeSet(job);
    expect(stale.version).not.toBe(DETERMINISTIC_EXTRACTOR_VERSION);

    const first = await run(job);
    expect(first.outcomes).toHaveLength(1);
    expect(first.outcomes[0]).toMatchObject({ status: "QUEUED", refusal: null, activeSetId: stale.id });
    expect(first.outcomes[0]!.taskKey).toBe(
      `EXTRACT_DETERMINISTIC_REQUIREMENTS:${job.jobVersionId}:${DETERMINISTIC_EXTRACTOR_VERSION}:reextract-${stale.id}`);
    const open = (await extractTasks(job)).filter((task) => task.status !== "COMPLETED");
    expect(open).toHaveLength(1);
    expect(open[0]!.payload).toMatchObject({ reprocess: true, repair_existing_state: true, stale_requirement_set_id: stale.id });
    expect(await extractTasks(job)).toHaveLength(2);

    const again = await run(job);
    expect(again.outcomes[0]).toMatchObject({ status: "ALREADY_QUEUED", refusal: null });
    expect(await extractTasks(job)).toHaveLength(2);
  });

  it("refuses, reports and queues nothing for each ineligible version", async () => {
    const hard = await s().seedRoutableJob("r-hard", undefined, OLD_VERSION);
    await setState(hard, "HARD_REJECTED");
    const removed = await s().seedRoutableJob("r-removed", undefined, OLD_VERSION);
    await setState(removed, "MANUALLY_REMOVED");
    const policy = await s().seedRoutableJob("r-policy", undefined, OLD_VERSION);
    await setState(policy, "UNMATCHED", "POLICY_NO_MATCH");
    const current = await s().seedRoutableJob("r-current");
    await setState(current, "MATCHED", "ROUTED");
    await s().db.query(
      `UPDATE requirement_set_identities SET deterministic_extractor_version = $3 WHERE workspace_id = $1 AND canonical_job_id = $2`,
      [s().ctx.workspaceId, current.canonicalJobId, DETERMINISTIC_EXTRACTOR_VERSION]);
    const incomplete = await s().seedRoutableJob("r-content", undefined, OLD_VERSION);
    await setState(incomplete, "MATCHED", "ROUTED");
    await s().db.query(`UPDATE job_versions SET description_text = 'short' WHERE workspace_id = $1 AND id = $2`, [s().ctx.workspaceId, incomplete.jobVersionId]);
    const notLatest = await s().seedRoutableJob("r-notlatest", undefined, OLD_VERSION);
    await setState(notLatest, "MATCHED", "ROUTED");
    await s().db.query(`UPDATE canonical_jobs SET latest_job_version_id = NULL WHERE workspace_id = $1 AND id = $2`, [s().ctx.workspaceId, notLatest.canonicalJobId]);
    const openTask = await s().seedRoutableJob("r-open", undefined, OLD_VERSION);
    await setState(openTask, "MATCHED", "ROUTED");
    await enqueuePipelineTask({
      taskType: "EXTRACT_DETERMINISTIC_REQUIREMENTS",
      taskKey: `EXTRACT_DETERMINISTIC_REQUIREMENTS:${openTask.jobVersionId}:${DETERMINISTIC_EXTRACTOR_VERSION}`,
      maxAttempts: 3,
      payload: { canonical_job_id: openTask.canonicalJobId, job_version_id: openTask.jobVersionId },
    } as never, s().db, { context: s().ctx });

    const result = await queueStaleRequirementReextractions(s().db, s().ctx, [
      hard, removed, policy, current, incomplete, notLatest, openTask,
    ].map((job) => job.jobVersionId).concat("00000000-0000-4000-8000-000000000000"));
    expect(result.outcomes.map((outcome) => `${outcome.status}:${outcome.refusal}`)).toEqual([
      "REFUSED:JOB_HARD_REJECTED",
      "REFUSED:JOB_MANUALLY_REMOVED",
      "REFUSED:JOB_POLICY_NO_MATCH",
      "REFUSED:ACTIVE_SET_ALREADY_CURRENT",
      "REFUSED:CONTENT_INCOMPLETE",
      "REFUSED:NOT_LATEST_VERSION",
      "REFUSED:OTHER_OPEN_EXTRACT_TASK",
      "REFUSED:VERSION_NOT_FOUND",
    ]);
    for (const job of [hard, removed, policy, current, incomplete, notLatest]) expect(await extractTasks(job)).toHaveLength(0);
    expect(await extractTasks(openTask)).toHaveLength(1);
  });

  it("a dry run (guarded, rolled back) writes nothing; an apply commits", async () => {
    const job = await s().seedRoutableJob("dry-apply", undefined, OLD_VERSION);
    await setState(job, "MATCHED", "ROUTED");
    await completedEarlierRepair(job);
    const before = await counts();

    await s().db.query("BEGIN");
    let simulated: ReextractResult;
    try {
      simulated = await queueStaleRequirementReextractions(guardDryRun(s().db), s().ctx, [job.jobVersionId]);
    } finally {
      await s().db.query("ROLLBACK");
    }
    expect(simulated.outcomes[0]).toMatchObject({ status: "QUEUED" });
    expect(simulated.zeroChecks.risen).toEqual([]);
    expect(await counts()).toEqual(before);
    expect((await extractTasks(job)).filter((task) => task.status !== "COMPLETED")).toHaveLength(0);

    await s().db.query("BEGIN");
    try {
      const applied = await applyStaleRequirementReextractions(s().db, s().ctx, [job.jobVersionId]);
      expect(applied.outcomes[0]).toMatchObject({ status: "QUEUED" });
      await s().db.query("COMMIT");
    } catch (error) {
      await s().db.query("ROLLBACK");
      throw error;
    }
    const after = await counts();
    expect(after.pipeline_tasks).toBe(before.pipeline_tasks! + 1);
    expect((await extractTasks(job)).filter((task) => task.status !== "COMPLETED")).toHaveLength(1);
  });

  it("the worker runs the queued task: a current-version run, a new active set, and the re-match queued for a MATCHED job", async () => {
    const job = await s().seedRoutableJob("worker", undefined, OLD_VERSION);
    await setState(job, "MATCHED", "ROUTED");
    await completedEarlierRepair(job);
    const stale = await activeSet(job);
    await run(job);

    const summary = await runPipelineStageTaskWorker(s().db, {
      context: s().ctx, seed: false, jobVersionIds: [job.jobVersionId], includeTestFixtures: true, reconcileStalePending: false,
      heartbeatSeconds: 0, minTimeToStartTaskMs: 0, maxTasks: 1, taskTypes: ["EXTRACT_DETERMINISTIC_REQUIREMENTS"] as never,
    }, defaultPipelineStageWorkerDependencies);
    expect(summary.failed + summary.blocked + summary.deadLettered).toBe(0);

    const now = await activeSet(job);
    expect(now.version).toBe(DETERMINISTIC_EXTRACTOR_VERSION);
    expect(now.id).not.toBe(stale.id);
    const runs = await s().db.query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM requirement_extraction_runs rer
         JOIN requirement_sets rs ON rs.id = rer.requirement_set_id
         JOIN requirement_set_identities ri ON ri.id = rs.requirement_identity_id
        WHERE rer.workspace_id = $1 AND rer.job_version_id = $2 AND rer.run_type = 'DETERMINISTIC' AND rer.status = 'COMPLETED'
          AND ri.deterministic_extractor_version = $3`,
      [s().ctx.workspaceId, job.jobVersionId, DETERMINISTIC_EXTRACTOR_VERSION]);
    expect(runs.rows[0]!.n).toBe(1);
    const reextract = (await extractTasks(job)).filter((task) => task.task_key.includes("reextract-"));
    expect(reextract).toHaveLength(1);
    expect(reextract[0]!.status).toBe("COMPLETED");

    const match = await s().db.query<{ status: string }>(
      `SELECT status FROM pipeline_tasks WHERE workspace_id = $1 AND task_type = 'MATCH_PROFILE_EVIDENCE' AND payload->>'job_version_id' = $2`,
      [s().ctx.workspaceId, job.jobVersionId]);
    expect(match.rows).toHaveLength(1);

    // The version is now current: a second run refuses it.
    expect((await run(job)).outcomes[0]).toMatchObject({ status: "REFUSED", refusal: "ACTIVE_SET_ALREADY_CURRENT" });
  });
});
