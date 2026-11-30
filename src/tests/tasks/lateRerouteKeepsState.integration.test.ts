import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { isLocalPostgresConnectionString } from "../../db/pgSsl.js";
import { upsertLaneRevision } from "../../lanes/registry.js";
import { runPipelineStageTaskWorker, seedRecoverablePipelineTasks } from "../../tasks/stageTaskWorker.js";
import { openAiWorkForSuite, TEST_SCORE_POLICY } from "../fixtures/aiWorkSwitch.js";
import { openPipelineStack, type PipelineStack, type StackJob } from "../fixtures/pipelineStackFixture.js";

// A route that finishes after the match must not put the job back to LANE_ROUTED, and a job already stranded
// there is re-matched by the next pass. Real PostgreSQL, real worker, router, matcher and decider; synthetic jobs.
const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "";
const skipReal = !databaseUrl || !isLocalPostgresConnectionString(databaseUrl);
if (process.env.REQUIRE_POSTGRES_INTEGRATION === "true" && skipReal) {
  throw new Error("CI must run the late re-route tests against its PostgreSQL service.");
}

// The AI switch is open so a lane-content re-route can queue its AI enqueue.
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

/** One pass that seeds and runs routing only, so no later stage can hide what the route wrote. */
async function routeOnly(target: StackJob): Promise<void> {
  await runPipelineStageTaskWorker(s().db, {
    context: s().ctx, seed: true, includeTestFixtures: true, reconcileStalePending: false, heartbeatSeconds: 0,
    minTimeToStartTaskMs: 0, maxTasks: 30, taskTypes: ["ROUTE_LANE"], jobVersionIds: [target.jobVersionId],
  });
}

async function setState(target: StackJob, state: string): Promise<void> {
  await s().db.query(`UPDATE canonical_jobs SET processing_state = $2, processing_status = $2 WHERE id = $1`,
    [target.canonicalJobId, state]);
}

/** A gate stamp restores the open-question codes on a matched job, which the replay seed selects. */
async function restoreOpenFact(target: StackJob): Promise<void> {
  await s().db.query(`UPDATE canonical_jobs SET rejection_reason = $2 WHERE id = $1`, [target.canonicalJobId, OPEN_FACT]);
}

async function taskCount(target: StackJob, taskType: string, keyLike = "%"): Promise<number> {
  const { rows } = await s().db.query<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM pipeline_tasks WHERE task_type = $2 AND task_key LIKE $3
        AND payload->>'job_version_id' = $1`,
    [target.jobVersionId, taskType, keyLike],
  );
  return rows[0]!.n;
}

/** The re-matches named after a replaced run that exist after one seeding pass. */
async function seededRematches(target: StackJob): Promise<number> {
  await seedRecoverablePipelineTasks(s().db, {
    context: s().ctx, includeTestFixtures: true, taskTypes: ["MATCH_PROFILE_EVIDENCE"], jobVersionIds: [target.jobVersionId],
  });
  return taskCount(target, "MATCH_PROFILE_EVIDENCE", "%:rematch-%");
}

/** New content for the stack's lane; an excluded concept takes the matching jobs out of it. */
async function reviseLane(minimumSemanticScore: number, excluded: string[] = []): Promise<void> {
  await upsertLaneRevision(
    {
      laneKey: "ZEBRA_LATE_REROUTE_LANE",
      content: {
        schema_version: "2.2.0",
        lane_key: "ZEBRA_LATE_REROUTE_LANE",
        display_name: "Zebra stack test lane",
        description: "Synthetic lane for zebra telemetry platform engineering fixtures.",
        scope: {
          included_domain_concepts: { any: ["zebra telemetry"] },
          required_function_concepts: { any: ["platform engineer"] },
          excluded_domain_concepts: { any: excluded },
        },
        prototypes: [{ prototype_key: "zebra-platform", text: "Zebra telemetry platform engineer." }],
        routing: { minimum_semantic_score: minimumSemanticScore },
        budget: { maximum_ai_interpretations_per_run: 1 },
      },
    },
    s().db,
    { context: s().ctx, note: "late re-route test" },
  );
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
    await restoreOpenFact(target);
    const routesBefore = await completedRoutes(target);
    const matchTasksBefore = await taskCount(target, "MATCH_PROFILE_EVIDENCE");
    const { match_run: matchRunBefore } = await job(target);

    await drain(target);

    expect(await completedRoutes(target)).toBe(routesBefore + 1);
    expect(await job(target)).toMatchObject({ state: "MATCHED", status: "MATCHED", reason: OPEN_FACT, match_run: matchRunBefore });
    expect(await taskCount(target, "MATCH_PROFILE_EVIDENCE")).toBe(matchTasksBefore);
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

  it.each(["QUEUED_FOR_AI", "EVALUATING", "AI_EVALUATED", "EVALUATED", "NEEDS_MANUAL_REVIEW"])(
    "a replay of a %s job keeps its state and completes",
    async (state) => {
      const target = await matchedJob(state.toLowerCase().replaceAll("_", "-"));
      await setState(target, state);
      await restoreOpenFact(target);
      const routesBefore = await completedRoutes(target);

      await routeOnly(target);

      expect(await job(target)).toMatchObject({ state, status: state, reason: OPEN_FACT });
      expect(await completedRoutes(target)).toBe(routesBefore + 1);
      expect(await unfinishedOrFailed(target)).toEqual([]);
    },
  );

  it("a replay still returns a job the router itself left unmatched", async () => {
    const target = await matchedJob("router-unmatched");
    await setState(target, "UNMATCHED");
    await s().db.query(`UPDATE canonical_jobs SET routing_disposition = 'POLICY_NO_MATCH' WHERE id = $1`, [target.canonicalJobId]);
    await restoreOpenFact(target);

    await routeOnly(target);

    expect(await job(target)).toMatchObject({ state: "LANE_ROUTED", status: "LANE_ROUTED", reason: null });
  });

  it("a stranded job gets a re-match named after its run", async () => {
    const target = await matchedJob("guard-control");
    await setState(target, "LANE_ROUTED");
    expect(await seededRematches(target)).toBe(1);
  });

  it("no such re-match for a matched job whose run is no longer current", async () => {
    const target = await matchedJob("guard-state");
    await s().db.query(`UPDATE match_runs SET context_fingerprint = NULL WHERE canonical_job_id = $1`, [target.canonicalJobId]);
    expect(await seededRematches(target)).toBe(0);
  });

  it("no such re-match while a match task is outstanding", async () => {
    const target = await matchedJob("guard-outstanding");
    await setState(target, "LANE_ROUTED");
    await s().db.query(
      `UPDATE pipeline_tasks SET status = 'PENDING', completed_at = NULL
        WHERE task_type = 'MATCH_PROFILE_EVIDENCE' AND payload->>'job_version_id' = $1`,
      [target.jobVersionId],
    );
    expect(await seededRematches(target)).toBe(0);
  });

  it("no such re-match after a run that did not complete", async () => {
    const target = await matchedJob("guard-completed");
    await setState(target, "LANE_ROUTED");
    await s().db.query(`UPDATE match_runs SET status = 'FAILED' WHERE canonical_job_id = $1`, [target.canonicalJobId]);
    expect(await seededRematches(target)).toBe(0);
  });

  it("no such re-match for a run of another job version", async () => {
    const target = await matchedJob("guard-version");
    const other = await matchedJob("guard-version-other");
    await setState(target, "LANE_ROUTED");
    await s().db.query(`UPDATE canonical_jobs SET latest_match_run_id = $2 WHERE id = $1`,
      [target.canonicalJobId, (await job(other)).match_run]);
    expect(await seededRematches(target)).toBe(0);
  });

  // The last two change the stack's lane, so they run after everything that relies on it.
  it("a lane-content re-route of a matched job keeps it matched and resumes AI enqueue", async () => {
    const target = await s().seedRoutableJob("lane-content");
    await s().db.query(`UPDATE canonical_jobs SET description_quality_status = 'COMPLETE' WHERE id = $1`, [target.canonicalJobId]);
    await s().publishEmbeddings();
    await drain(target);
    await setState(target, "MATCHED");
    await s().db.query(
      `UPDATE canonical_jobs
          SET recommendation_eligibility = 'ELIGIBLE', recommendation_outcome = 'PRIORITY',
              recommendation_requirement_score = 0.9, recommendation_score_policy = $2
        WHERE id = $1`,
      [target.canonicalJobId, TEST_SCORE_POLICY],
    );
    const { match_run: matchRunBefore } = await job(target);
    const enqueuesBefore = await taskCount(target, "ENQUEUE_EXPLANATION");
    await reviseLane(0.3);

    await routeOnly(target);

    expect(await job(target)).toMatchObject({ state: "MATCHED", status: "MATCHED", match_run: matchRunBefore });
    expect(await taskCount(target, "ENQUEUE_EXPLANATION")).toBe(enqueuesBefore + 1);
  });

  it("a replay that finds no lane still sets a matched job unmatched", async () => {
    const target = await matchedJob("no-lane");
    await reviseLane(0.35, ["zebra telemetry"]);
    await restoreOpenFact(target);

    await routeOnly(target);

    expect(await job(target)).toMatchObject({ state: "UNMATCHED", status: "UNMATCHED", reason: "NO_ACTIVE_LANE_MATCH" });
    const { rows } = await s().db.query(
      `SELECT primary_lane, routing_disposition, recommendation_outcome FROM canonical_jobs WHERE id = $1`,
      [target.canonicalJobId],
    );
    expect(rows[0]).toEqual({ primary_lane: "UNCLASSIFIED", routing_disposition: "POLICY_NO_MATCH", recommendation_outcome: "SKIP" });
  });
});
