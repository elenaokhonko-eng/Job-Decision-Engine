import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { isLocalPostgresConnectionString } from "../../db/pgSsl.js";
import { DETERMINISTIC_EXTRACTOR_VERSION } from "../../requirements/deterministicExtractors.js";
import { enqueuePipelineTask } from "../../tasks/pipelineTasks.js";
import {
  defaultPipelineStageWorkerDependencies,
  runPipelineStageTaskWorker,
} from "../../tasks/stageTaskWorker.js";
import { openPipelineStack, type PipelineStack, type StackJob } from "../fixtures/pipelineStackFixture.js";

// Real PostgreSQL and the real worker; synthetic jobs only. A requirement extraction counts as done only at the CURRENT
// deterministic extractor version, and matching refuses a requirement set an older version made: it does not match and it
// queues one forced re-extraction for the stale set. The UNMATCHED job the matcher parked is extracted too (a later re-match
// reads its set); HARD_REJECTED, MANUALLY_REMOVED and POLICY_NO_MATCH jobs stay designed no-ops.
const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "";
const skipReal = !databaseUrl || !isLocalPostgresConnectionString(databaseUrl);
if (process.env.REQUIRE_POSTGRES_INTEGRATION === "true" && skipReal) {
  throw new Error("CI must run the extraction current-version tests against its PostgreSQL service.");
}

let stack: PipelineStack | undefined;
const s = (): PipelineStack => { if (!stack) throw new Error("not initialised"); return stack; };

const OLD_VERSION = { extractorVersion: "deterministic-fixture-v1" };
type Deps = typeof defaultPipelineStageWorkerDependencies;

const drain = (taskTypes: string[], jobVersionId: string, dependencies: Deps = defaultPipelineStageWorkerDependencies) =>
  runPipelineStageTaskWorker(s().db, {
    context: s().ctx, seed: false, jobVersionIds: [jobVersionId], includeTestFixtures: true, reconcileStalePending: false,
    heartbeatSeconds: 0, minTimeToStartTaskMs: 0, maxTasks: 20, taskTypes: taskTypes as never,
  }, dependencies);

async function setState(job: StackJob, state: string, disposition: string | null = null): Promise<void> {
  await s().db.query(
    `UPDATE canonical_jobs SET processing_state = $3, processing_status = $3, routing_disposition = $4
      WHERE workspace_id = $1 AND id = $2`,
    [s().ctx.workspaceId, job.canonicalJobId, state, disposition],
  );
}

async function enqueue(taskType: string, job: StackJob, key: string, extra: Record<string, unknown> = {}): Promise<void> {
  await enqueuePipelineTask({
    taskType, taskKey: `${taskType}:${job.jobVersionId}:${key}`, maxAttempts: 3,
    payload: { canonical_job_id: job.canonicalJobId, job_version_id: job.jobVersionId, ...extra },
  } as never, s().db, { context: s().ctx });
}

async function extractTasks(job: StackJob) {
  const { rows } = await s().db.query<{ task_key: string; status: string; payload: Record<string, unknown> }>(
    `SELECT task_key, status, payload FROM pipeline_tasks
      WHERE workspace_id = $1 AND task_type = 'EXTRACT_DETERMINISTIC_REQUIREMENTS' AND payload->>'job_version_id' = $2
      ORDER BY created_at`,
    [s().ctx.workspaceId, job.jobVersionId],
  );
  return rows;
}

async function activeVersion(job: StackJob): Promise<string | null> {
  const { rows } = await s().db.query<{ v: string }>(
    `SELECT ri.deterministic_extractor_version AS v FROM job_versions jv
       JOIN requirement_sets rs ON rs.id = jv.active_requirement_set_id
       JOIN requirement_set_identities ri ON ri.id = rs.requirement_identity_id
      WHERE jv.workspace_id = $1 AND jv.id = $2`,
    [s().ctx.workspaceId, job.jobVersionId],
  );
  return rows[0]?.v ?? null;
}

async function currentVersionRuns(job: StackJob): Promise<number> {
  const { rows } = await s().db.query<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM requirement_extraction_runs rer
       JOIN requirement_sets rs ON rs.id = rer.requirement_set_id
       JOIN requirement_set_identities ri ON ri.id = rs.requirement_identity_id
      WHERE rer.workspace_id = $1 AND rer.job_version_id = $2 AND rer.run_type = 'DETERMINISTIC' AND rer.status = 'COMPLETED'
        AND ri.deterministic_extractor_version = $3`,
    [s().ctx.workspaceId, job.jobVersionId, DETERMINISTIC_EXTRACTOR_VERSION],
  );
  return rows[0]!.n;
}

function countingDeps(): { deps: Deps; calls: { extract: number; match: number } } {
  const calls = { extract: 0, match: 0 };
  const deps = {
    ...defaultPipelineStageWorkerDependencies,
    runRequirementsExtraction: async () => { calls.extract += 1; return { errors: 0 }; },
    runDeterministicMatcher: async () => { calls.match += 1; return { errors: 0, blockedOnRequirementEmbeddings: [] }; },
  } as unknown as Deps;
  return { deps, calls };
}

describe.skipIf(skipReal)("extraction completes only at the current rule version (PostgreSQL)", () => {
  beforeAll(async () => { stack = await openPipelineStack(databaseUrl, "extract_current"); }, 180_000);
  afterAll(async () => { await stack?.close(); });

  it("an extraction task whose extractor leaves only an older-version run does not complete", async () => {
    const job = await s().seedRoutableJob("old-run-only", undefined, OLD_VERSION);
    await setState(job, "NEEDS_VERIFICATION");
    await enqueue("EXTRACT_DETERMINISTIC_REQUIREMENTS", job, "plain");
    const { deps } = countingDeps();
    const summary = await drain(["EXTRACT_DETERMINISTIC_REQUIREMENTS"], job.jobVersionId, deps);
    expect(summary.completed).toBe(0);
    expect((await extractTasks(job))[0]?.status).not.toBe("COMPLETED");
    expect(await currentVersionRuns(job)).toBe(0);
  });

  it("a reprocess task replaces an older-version set: a current-version run and a new active set", async () => {
    const job = await s().seedRoutableJob("reprocess", undefined, OLD_VERSION);
    await setState(job, "NEEDS_VERIFICATION");
    expect(await activeVersion(job)).not.toBe(DETERMINISTIC_EXTRACTOR_VERSION);
    await enqueue("EXTRACT_DETERMINISTIC_REQUIREMENTS", job, "forced", { reprocess: true });
    const summary = await drain(["EXTRACT_DETERMINISTIC_REQUIREMENTS"], job.jobVersionId);
    expect(summary.failed + summary.blocked + summary.deadLettered).toBe(0);
    expect((await extractTasks(job))[0]?.status).toBe("COMPLETED");
    expect(await activeVersion(job)).toBe(DETERMINISTIC_EXTRACTOR_VERSION);
    expect(await currentVersionRuns(job)).toBe(1);
    const active = await s().db.query<{ id: string | null }>(
      `SELECT active_requirement_set_id AS id FROM job_versions WHERE workspace_id = $1 AND id = $2`,
      [s().ctx.workspaceId, job.jobVersionId]);
    expect(active.rows[0]?.id).not.toBe(job.requirementSetId);
  });

  it("matching on an older-version set refuses, queues exactly one re-extraction, and repeats idempotently", async () => {
    const job = await s().seedRoutableJob("match-stale", undefined, OLD_VERSION);
    await setState(job, "LANE_ROUTED", "ROUTED");
    // A completed repair task of the same extractor version (the earlier no-op) must not suppress the re-extraction.
    await enqueue("EXTRACT_DETERMINISTIC_REQUIREMENTS", job, "earlier-repair", { repair_existing_state: true });
    await s().db.query(
      `UPDATE pipeline_tasks SET status = 'COMPLETED', completed_at = NOW() WHERE workspace_id = $1 AND task_type = 'EXTRACT_DETERMINISTIC_REQUIREMENTS' AND payload->>'job_version_id' = $2`,
      [s().ctx.workspaceId, job.jobVersionId]);
    await enqueue("MATCH_PROFILE_EVIDENCE", job, "m1");
    const { deps, calls } = countingDeps();
    await drain(["MATCH_PROFILE_EVIDENCE"], job.jobVersionId, deps);
    expect(calls.match).toBe(0);
    const queued = (await extractTasks(job)).filter((task) => task.status !== "COMPLETED");
    expect(queued).toHaveLength(1);
    expect(queued[0]!.payload.reprocess).toBe(true);
    expect(queued[0]!.payload.stale_requirement_set_id).toBe(job.requirementSetId);

    // A repeat of the match attempt queues nothing more.
    await s().db.query(
      `UPDATE pipeline_tasks SET status = 'PENDING', blocked_on = NULL, available_at = NOW() WHERE workspace_id = $1 AND task_type = 'MATCH_PROFILE_EVIDENCE' AND payload->>'job_version_id' = $2`,
      [s().ctx.workspaceId, job.jobVersionId]);
    await drain(["MATCH_PROFILE_EVIDENCE"], job.jobVersionId, deps);
    expect(calls.match).toBe(0);
    expect(await extractTasks(job)).toHaveLength(2);

    // The queued re-extraction (real extractor) makes a current-version set; the match then runs.
    await drain(["EXTRACT_DETERMINISTIC_REQUIREMENTS"], job.jobVersionId);
    expect(await activeVersion(job)).toBe(DETERMINISTIC_EXTRACTOR_VERSION);
    expect(await currentVersionRuns(job)).toBe(1);
  });

  it("matching on a current-version set proceeds and queues no extraction", async () => {
    const job = await s().seedRoutableJob("match-current");
    await setState(job, "LANE_ROUTED", "ROUTED");
    await s().db.query(
      `UPDATE requirement_set_identities SET deterministic_extractor_version = $3
        WHERE workspace_id = $1 AND canonical_job_id = $2`,
      [s().ctx.workspaceId, job.canonicalJobId, DETERMINISTIC_EXTRACTOR_VERSION]);
    await enqueue("MATCH_PROFILE_EVIDENCE", job, "m1");
    const { deps, calls } = countingDeps();
    await drain(["MATCH_PROFILE_EVIDENCE"], job.jobVersionId, deps);
    expect(calls.match).toBeGreaterThanOrEqual(1);
    expect(await extractTasks(job)).toHaveLength(0);
  });

  it("HARD_REJECTED and MANUALLY_REMOVED jobs keep the designed no-op: no extraction, task completes", async () => {
    for (const state of ["HARD_REJECTED", "MANUALLY_REMOVED"]) {
      const job = await s().seedRoutableJob(`noop-${state.toLowerCase()}`, undefined, OLD_VERSION);
      await setState(job, state);
      await enqueue("EXTRACT_DETERMINISTIC_REQUIREMENTS", job, "plain");
      const { deps, calls } = countingDeps();
      const summary = await drain(["EXTRACT_DETERMINISTIC_REQUIREMENTS"], job.jobVersionId, deps);
      expect(calls.extract).toBe(0);
      expect(summary.completed).toBe(1);
      expect((await extractTasks(job))[0]?.status).toBe("COMPLETED");
    }
  });

  it("an UNMATCHED job the matcher parked is extracted (a later re-match reads the set); a POLICY_NO_MATCH job is a no-op", async () => {
    const parked = await s().seedRoutableJob("unmatched-routed", undefined, OLD_VERSION);
    await setState(parked, "UNMATCHED", "ROUTED");
    await enqueue("EXTRACT_DETERMINISTIC_REQUIREMENTS", parked, "plain");
    await drain(["EXTRACT_DETERMINISTIC_REQUIREMENTS"], parked.jobVersionId);
    expect((await extractTasks(parked))[0]?.status).toBe("COMPLETED");
    expect(await activeVersion(parked)).toBe(DETERMINISTIC_EXTRACTOR_VERSION);
    expect(await currentVersionRuns(parked)).toBe(1);
    const state = await s().db.query<{ s: string }>(
      `SELECT processing_state AS s FROM canonical_jobs WHERE workspace_id = $1 AND id = $2`, [s().ctx.workspaceId, parked.canonicalJobId]);
    expect(state.rows[0]?.s).toBe("UNMATCHED");

    const policy = await s().seedRoutableJob("unmatched-policy", undefined, OLD_VERSION);
    await setState(policy, "UNMATCHED", "POLICY_NO_MATCH");
    await enqueue("EXTRACT_DETERMINISTIC_REQUIREMENTS", policy, "plain");
    const { deps, calls } = countingDeps();
    await drain(["EXTRACT_DETERMINISTIC_REQUIREMENTS"], policy.jobVersionId, deps);
    expect(calls.extract).toBe(0);
    expect((await extractTasks(policy))[0]?.status).toBe("COMPLETED");
  });
});
