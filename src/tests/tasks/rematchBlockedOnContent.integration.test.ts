import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { isLocalPostgresConnectionString } from "../../db/pgSsl.js";
import { runLaneRouter } from "../../pipeline/laneRouter.js";
import { DETERMINISTIC_MATCHER_POLICY_VERSION, currentMatcherPolicyVersion } from "../../pipeline/profileMatchCurrency.js";
import { staleStageResults } from "../../tasks/integrityZeroChecks.js";
import { runPipelineStageTaskWorker, seedRecoverablePipelineTasks } from "../../tasks/stageTaskWorker.js";
import { openPipelineStack, type PipelineStack, type StackJob } from "../fixtures/pipelineStackFixture.js";

// Real PostgreSQL, real lane router, matcher and decider; synthetic jobs only. A re-match of a match made under a superseded
// profile that blocked on incomplete job content (BLOCKED_DEPENDENCY on JOB_CONTENT) is reopened by the re-match seed once the
// job's content is complete, so the drain re-matches it and the matcher stale-stage check reaches zero. While the content is still
// incomplete the task stays blocked, takes no seed slot and is not counted; a task blocked on anything else is not touched.
const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "";
const skipReal = !databaseUrl || !isLocalPostgresConnectionString(databaseUrl);
if (process.env.REQUIRE_POSTGRES_INTEGRATION === "true" && skipReal) {
  throw new Error("CI must run the blocked re-match tests against its PostgreSQL service.");
}

let stack: PipelineStack | undefined;
const s = (): PipelineStack => { if (!stack) throw new Error("not initialised"); return stack; };
const jobs: Record<"completes" | "incomplete" | "otherBlock", StackJob> = {} as never;
const staleRunIds: Record<string, string> = {};
const originalText: Record<string, string> = {};
let retiredProfileVersionId = "";

const SHORT_TEXT = "Too short.";

/** MATCHED / TRACK under a RETIRED profile version: the latest match is superseded by the unique active one. */
async function matchUnderRetiredProfile(job: StackJob): Promise<string> {
  const space = await s().db.query<{ id: string }>(
    `SELECT id::text AS id FROM embedding_spaces WHERE workspace_id = $1 AND active = TRUE AND is_fallback_space = FALSE ORDER BY created_at LIMIT 1`,
    [s().ctx.workspaceId],
  );
  const run = await s().db.query<{ id: string }>(
    `INSERT INTO match_runs (workspace_id, canonical_job_id, job_version_id, profile_version_id, requirement_set_id, status,
                             requirement_count, matched_count, coverage_score, overall_match_score, policy_version, job_content_hash,
                             context_fingerprint, embedding_space_id, completed_at)
     VALUES ($1, $2, $3, $4, $5, 'COMPLETED', 1, 1, 100, 30, $6, $7, $8, $9, NOW()) RETURNING id`,
    [s().ctx.workspaceId, job.canonicalJobId, job.jobVersionId, retiredProfileVersionId, job.requirementSetId,
     DETERMINISTIC_MATCHER_POLICY_VERSION, job.contentHash, `retired-profile-${job.canonicalJobId}`, space.rows[0]?.id ?? null],
  );
  await s().db.query(
    `UPDATE canonical_jobs
        SET processing_state = 'MATCHED', processing_status = 'MATCHED', latest_match_run_id = $3,
            profile_match_status = 'POSITIVE_MATCH', deterministic_match_score = 30, deterministic_match_coverage = 100,
            recommendation_eligibility = 'ELIGIBLE', recommendation_outcome = 'TRACK'
      WHERE workspace_id = $1 AND id = $2`,
    [s().ctx.workspaceId, job.canonicalJobId, run.rows[0]!.id],
  );
  return run.rows[0]!.id;
}

async function setContent(job: StackJob, complete: boolean): Promise<void> {
  const text = complete ? originalText[job.jobVersionId]! : SHORT_TEXT;
  await s().db.query(`UPDATE job_versions SET description_text = $3 WHERE workspace_id = $1 AND id = $2`,
    [s().ctx.workspaceId, job.jobVersionId, text]);
  await s().db.query(`UPDATE canonical_jobs SET description_quality_status = $3 WHERE workspace_id = $1 AND id = $2`,
    [s().ctx.workspaceId, job.canonicalJobId, complete ? "COMPLETE" : "INCOMPLETE"]);
}

async function rematchTasks(job: StackJob) {
  const { rows } = await s().db.query<{
    status: string; blocked_on: string | null; repair_action: string | null; task_key: string; updated_at: string; attempt_count: number;
  }>(
    `SELECT status, blocked_on, repair_action, task_key, updated_at::text AS updated_at, attempt_count FROM pipeline_tasks
      WHERE workspace_id = $1 AND task_type = 'MATCH_PROFILE_EVIDENCE' AND payload->>'job_version_id' = $2 ORDER BY created_at, id`,
    [s().ctx.workspaceId, job.jobVersionId],
  );
  return rows;
}

async function matcherStale(): Promise<string[]> {
  const check = await staleStageResults(s().db, s().ctx.workspaceId);
  return check.sample.filter((id) => id.startsWith("matcher:")).sort();
}

const seedMatch = (maxSeedPerType?: number) => seedRecoverablePipelineTasks(s().db, {
  context: s().ctx, taskTypes: ["MATCH_PROFILE_EVIDENCE"], includeTestFixtures: true, ...(maxSeedPerType ? { maxSeedPerType } : {}),
});
const drain = (jobVersionIds: string[]) => runPipelineStageTaskWorker(s().db, {
  context: s().ctx, seed: false, includeTestFixtures: true, reconcileStalePending: false, heartbeatSeconds: 0,
  minTimeToStartTaskMs: 0, maxTasks: 20, taskTypes: ["MATCH_PROFILE_EVIDENCE", "DECIDE_RECOMMENDATION"], jobVersionIds,
});

describe.skipIf(skipReal)("re-match blocked on job content is reopened once the content is complete (PostgreSQL)", () => {
  beforeAll(async () => {
    stack = await openPipelineStack(databaseUrl, "rematch_blocked_content");
    for (const key of ["completes", "incomplete", "otherBlock"] as const) jobs[key] = await s().seedRoutableJob(key);
    await s().publishEmbeddings();
    await runLaneRouter(s().db, { context: s().ctx, jobVersionIds: Object.values(jobs).map((job) => job.jobVersionId) });
    const profile = await s().db.query<{ candidate_profile_id: string }>(
      `SELECT candidate_profile_id FROM profile_versions WHERE workspace_id = $1 AND id = $2`,
      [s().ctx.workspaceId, s().profileVersionId],
    );
    const retired = await s().db.query<{ id: string }>(
      `INSERT INTO profile_versions (workspace_id, candidate_profile_id, version_number, schema_version, source_hash, status, effective_at)
       VALUES ($1, $2, 2, '2.2.0', 'zebra-stack-profile-retired', 'RETIRED', NOW()) RETURNING id`,
      [s().ctx.workspaceId, profile.rows[0]!.candidate_profile_id],
    );
    retiredProfileVersionId = retired.rows[0]!.id;
    for (const key of ["completes", "incomplete", "otherBlock"] as const) {
      const text = await s().db.query<{ description_text: string }>(
        `SELECT description_text FROM job_versions WHERE workspace_id = $1 AND id = $2`, [s().ctx.workspaceId, jobs[key].jobVersionId]);
      originalText[jobs[key].jobVersionId] = text.rows[0]!.description_text;
      staleRunIds[key] = await matchUnderRetiredProfile(jobs[key]);
    }
  }, 180_000);
  afterAll(async () => { await stack?.close(); });

  it("blocks the re-match for real while the content is incomplete, then leaves it alone: no seed slot, not counted", async () => {
    await setContent(jobs.completes, false);
    await setContent(jobs.incomplete, false);
    // otherBlock keeps complete content; its re-match is blocked on something that is not job content.
    expect((await seedMatch()).supersededProfileMatch).toBe(3);
    const drained = await drain([jobs.completes.jobVersionId, jobs.incomplete.jobVersionId]);
    expect(drained.failed + drained.deadLettered).toBe(0);
    expect(drained.blocked).toBe(2);
    for (const key of ["completes", "incomplete"] as const) {
      expect(await rematchTasks(jobs[key])).toEqual([expect.objectContaining({
        status: "BLOCKED_DEPENDENCY", blocked_on: "JOB_CONTENT", repair_action: "FETCH_OR_PROVIDE_FULL_POSTING",
        task_key: expect.stringContaining(`rematch-${staleRunIds[key]}`),
      })]);
    }
    await s().db.query(
      `UPDATE pipeline_tasks SET status = 'BLOCKED_DEPENDENCY', blocked_on = 'PROFILE_VERSION_ACTIVE', repair_action = 'SOME_OTHER_REPAIR'
        WHERE workspace_id = $1 AND task_type = 'MATCH_PROFILE_EVIDENCE' AND payload->>'job_version_id' = $2`,
      [s().ctx.workspaceId, jobs.otherBlock.jobVersionId],
    );

    const before = {
      completes: await rematchTasks(jobs.completes),
      incomplete: await rematchTasks(jobs.incomplete),
      otherBlock: await rematchTasks(jobs.otherBlock),
    };
    // The check leaves out the two re-matches that wait for content; only the job blocked on another dependency is counted.
    expect(await matcherStale()).toEqual([`matcher:${jobs.otherBlock.canonicalJobId}`]);
    for (let pass = 0; pass < 2; pass += 1) {
      const summary = await seedMatch(1);
      // Neither content-blocked task is selected or touched; the other-dependency task is not reopened either.
      expect(summary.supersededProfileMatch).toBe(0);
    }
    expect({
      completes: await rematchTasks(jobs.completes),
      incomplete: await rematchTasks(jobs.incomplete),
      otherBlock: await rematchTasks(jobs.otherBlock),
    }).toEqual(before);
  }, 120_000);

  it("reopens only the re-match whose version became complete, re-matches it under the active profile, and the check reaches zero for it", async () => {
    await setContent(jobs.completes, true);
    const blocked = (await rematchTasks(jobs.completes))[0]!;
    const incompleteBefore = await rematchTasks(jobs.incomplete);
    const otherBefore = await rematchTasks(jobs.otherBlock);

    // The check counts it again the moment the content is complete: the seed can progress it.
    expect(await matcherStale()).toEqual([
      `matcher:${jobs.completes.canonicalJobId}`, `matcher:${jobs.otherBlock.canonicalJobId}`,
    ].sort());
    // One seeding pass, bound of one: exactly the reopened re-match takes the slot.
    const summary = await seedMatch(1);
    expect(summary.supersededProfileMatch).toBe(1);
    expect(summary.byType.MATCH_PROFILE_EVIDENCE).toEqual({ inserted: 0, existing: 1 });
    expect(await rematchTasks(jobs.completes)).toEqual([expect.objectContaining({
      task_key: blocked.task_key, status: "PENDING", blocked_on: null, repair_action: null,
    })]);
    expect(await rematchTasks(jobs.incomplete)).toEqual(incompleteBefore);
    expect(await rematchTasks(jobs.otherBlock)).toEqual(otherBefore);

    const before = await s().db.query<{ lane_decision: string | null }>(
      `SELECT latest_lane_decision_id::text AS lane_decision FROM canonical_jobs WHERE workspace_id = $1 AND id = $2`,
      [s().ctx.workspaceId, jobs.completes.canonicalJobId]);
    const drained = await drain([jobs.completes.jobVersionId]);
    expect(drained.failed + drained.blocked + drained.deadLettered).toBe(0);
    const after = await s().db.query<{
      run_id: string; profile: string; policy: string; decision_run: string | null; lane_decision: string | null; state: string;
    }>(
      `SELECT c.latest_match_run_id::text AS run_id, mr.profile_version_id::text AS profile, mr.policy_version AS policy,
              dd.match_run_id::text AS decision_run, c.latest_lane_decision_id::text AS lane_decision, c.processing_state AS state
         FROM canonical_jobs c
         JOIN match_runs mr ON mr.id = c.latest_match_run_id
         LEFT JOIN deterministic_decisions dd ON dd.id = c.latest_deterministic_decision_id
        WHERE c.workspace_id = $1 AND c.id = $2`,
      [s().ctx.workspaceId, jobs.completes.canonicalJobId],
    );
    expect(after.rows[0]).toMatchObject({
      profile: s().profileVersionId, policy: currentMatcherPolicyVersion(), lane_decision: before.rows[0]!.lane_decision,
    });
    expect(after.rows[0]!.run_id).not.toBe(staleRunIds.completes);
    expect(after.rows[0]!.decision_run).toBe(after.rows[0]!.run_id);
    expect((await rematchTasks(jobs.completes)).every((task) => task.status === "COMPLETED")).toBe(true);
    // Settled for this job; the still-incomplete job stays blocked and uncounted, the other-dependency one is still counted.
    expect(await matcherStale()).toEqual([`matcher:${jobs.otherBlock.canonicalJobId}`]);
    expect(await rematchTasks(jobs.incomplete)).toEqual(incompleteBefore);
  }, 120_000);

  it("a version that then also becomes complete is reopened too, and every re-match drains to a zero check", async () => {
    await setContent(jobs.incomplete, true);
    // The task blocked on another dependency is released by its own owner (here: by hand); the seed then re-matches it.
    await s().db.query(
      `UPDATE pipeline_tasks SET status = 'PENDING', blocked_on = NULL, repair_action = NULL
        WHERE workspace_id = $1 AND task_type = 'MATCH_PROFILE_EVIDENCE' AND payload->>'job_version_id' = $2`,
      [s().ctx.workspaceId, jobs.otherBlock.jobVersionId],
    );
    expect((await seedMatch()).supersededProfileMatch).toBe(2);
    expect((await rematchTasks(jobs.incomplete))[0]).toMatchObject({ status: "PENDING", blocked_on: null });
    const drained = await drain([jobs.incomplete.jobVersionId, jobs.otherBlock.jobVersionId]);
    expect(drained.failed + drained.blocked + drained.deadLettered).toBe(0);
    expect(await matcherStale()).toEqual([]);
    expect((await seedMatch()).supersededProfileMatch).toBe(0);
  }, 120_000);
});
