import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { isLocalPostgresConnectionString } from "../../db/pgSsl.js";
import { runPipelineStageTaskWorker } from "../../tasks/stageTaskWorker.js";
import { openAiWorkForSuite } from "../fixtures/aiWorkSwitch.js";
import { openPipelineStack, type PipelineStack, type StackJob } from "../fixtures/pipelineStackFixture.js";

// A route that finishes after the match must not put the job back to LANE_ROUTED, and a job already stranded
// there is re-matched by the next pass. Real PostgreSQL, real worker, router, matcher and decider; synthetic jobs.
const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "";
const skipReal = !databaseUrl || !isLocalPostgresConnectionString(databaseUrl);
if (process.env.REQUIRE_POSTGRES_INTEGRATION === "true" && skipReal) {
  throw new Error("CI must run the late re-route tests against its PostgreSQL service.");
}

// The AI switch stays open so the worker's other steps behave as in a live pass.
openAiWorkForSuite();

let stack: PipelineStack | undefined;
const s = (): PipelineStack => { if (!stack) throw new Error("not initialised"); return stack; };

const STAGES = ["PUBLISH_EMBEDDING", "ROUTE_LANE", "MATCH_PROFILE_EVIDENCE", "DECIDE_RECOMMENDATION"] as const;
const OPEN_FACT = "GATE_UNKNOWN_WORK_MODE";

async function drain(target: StackJob, passes = 5): Promise<void> {
  for (let pass = 0; pass < passes; pass += 1) {
    await runPipelineStageTaskWorker(s().db, {
      context: s().ctx, seed: true, includeTestFixtures: true, reconcileStalePending: false, heartbeatSeconds: 0,
      minTimeToStartTaskMs: 0, maxTasks: 30, taskTypes: [...STAGES] as never, jobVersionIds: [target.jobVersionId],
    });
    await s().publishEmbeddings();
  }
}

/** A job waiting on an open workability fact, taken through routing, matching and decision by the worker. */
async function matchedJob(key: string): Promise<StackJob> {
  const target = await s().seedRoutableJob(key);
  await s().db.query(
    `UPDATE canonical_jobs SET description_quality_status = 'COMPLETE', gate_decision = 'NEEDS_VERIFICATION',
            rejection_reason = $2, processing_state = 'NEEDS_VERIFICATION', processing_status = 'NEEDS_VERIFICATION'
      WHERE id = $1`,
    [target.canonicalJobId, OPEN_FACT],
  );
  await s().publishEmbeddings();
  await drain(target);
  expect((await job(target)).state).toBe("MATCHED");
  return target;
}

async function job(target: StackJob) {
  const { rows } = await s().db.query<{ state: string; status: string; reason: string | null; match_run: string | null }>(
    `SELECT processing_state AS state, processing_status AS status, rejection_reason AS reason, latest_match_run_id AS match_run
       FROM canonical_jobs WHERE id = $1`,
    [target.canonicalJobId],
  );
  return rows[0]!;
}

async function unfinishedOrFailed(target: StackJob) {
  const { rows } = await s().db.query(
    `SELECT task_type, task_key, status, last_error FROM pipeline_tasks
      WHERE payload->>'job_version_id' = $1 AND status <> 'COMPLETED'`,
    [target.jobVersionId],
  );
  return rows;
}

async function completedRoutes(target: StackJob): Promise<number> {
  const { rows } = await s().db.query<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM pipeline_tasks WHERE task_type = 'ROUTE_LANE' AND status = 'COMPLETED'
        AND payload->>'job_version_id' = $1`,
    [target.jobVersionId],
  );
  return rows[0]!.n;
}

describe.skipIf(skipReal)("a late re-route (PostgreSQL)", { timeout: 120_000 }, () => {
  beforeAll(async () => { stack = await openPipelineStack(databaseUrl, "late_reroute"); }, 180_000);
  afterAll(async () => { await stack?.close(); });

  it("a routing replay seeded for a matched job leaves it matched", async () => {
    const target = await matchedJob("replayed");
    // A gate stamp restores the open-question codes on a matched job, which the replay seed selects.
    await s().db.query(`UPDATE canonical_jobs SET rejection_reason = $2 WHERE id = $1`, [target.canonicalJobId, OPEN_FACT]);
    const routesBefore = await completedRoutes(target);

    await drain(target);

    expect(await completedRoutes(target)).toBe(routesBefore + 1);
    expect(await job(target)).toMatchObject({ state: "MATCHED", status: "MATCHED", reason: OPEN_FACT });
    expect(await unfinishedOrFailed(target)).toEqual([]);
  });

  it("a replay does not reopen a job the matcher parked", async () => {
    const target = await matchedJob("parked");
    await s().db.query(
      `UPDATE canonical_jobs SET processing_state = 'UNMATCHED', processing_status = 'UNMATCHED', rejection_reason = $2 WHERE id = $1`,
      [target.canonicalJobId, OPEN_FACT],
    );
    const routesBefore = await completedRoutes(target);

    await drain(target);

    expect(await completedRoutes(target)).toBe(routesBefore + 1);
    expect(await job(target)).toMatchObject({ state: "UNMATCHED", status: "UNMATCHED" });
  });

  it("a job stranded at LANE_ROUTED after its match is re-matched, every time it happens", async () => {
    const target = await matchedJob("stranded");
    // The second round has every earlier match identity already completed.
    for (let round = 0; round < 2; round += 1) {
      const before = await job(target);
      await s().db.query(
        `UPDATE canonical_jobs SET processing_state = 'LANE_ROUTED', processing_status = 'LANE_ROUTED' WHERE id = $1`,
        [target.canonicalJobId],
      );

      await drain(target);

      const after = await job(target);
      expect(after.state).toBe("MATCHED");
      expect(after.match_run).not.toBe(before.match_run);
      // The new match is followed by its own decision.
      const decided = await s().db.query(
        `SELECT 1 FROM pipeline_tasks WHERE task_type = 'DECIDE_RECOMMENDATION' AND status = 'COMPLETED'
            AND payload->>'match_run_id' = $1`,
        [after.match_run],
      );
      expect(decided.rows).toHaveLength(1);
      expect(await unfinishedOrFailed(target)).toEqual([]);
    }
    // Nothing stranded, nothing more to do.
    const settled = await job(target);
    await drain(target, 2);
    expect(await job(target)).toEqual(settled);
  });
});
