import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { isLocalPostgresConnectionString } from "../../db/pgSsl.js";
import { blockedTasksOnDecidedJobs, describeZeroCheck, runZeroChecks } from "../../tasks/integrityZeroChecks.js";
import { enqueuePipelineTask } from "../../tasks/pipelineTasks.js";
import {
  decisionRequiresMatchSql,
  runPipelineStageTaskWorker,
  seedRecoverablePipelineTasks,
} from "../../tasks/stageTaskWorker.js";
import { openAiWorkForSuite } from "../fixtures/aiWorkSwitch.js";
import { openPipelineStack, type PipelineStack, type StackJob } from "../fixtures/pipelineStackFixture.js";

// A decision task that blocked for want of a profile match must run once the match exists, and rows blocked earlier with
// a sentence as their repair_action are reopened by the next pass. Real PostgreSQL, real worker, router, matcher and
// decider; synthetic jobs.
const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "";
const skipReal = !databaseUrl || !isLocalPostgresConnectionString(databaseUrl);
if (process.env.REQUIRE_POSTGRES_INTEGRATION === "true" && skipReal) {
  throw new Error("CI must run the blocked decision tests against its PostgreSQL service.");
}

openAiWorkForSuite();

let stack: PipelineStack | undefined;
const s = (): PipelineStack => { if (!stack) throw new Error("not initialised"); return stack; };

const OLD_SENTENCE = "Run a current profile match, then resume DECIDE_RECOMMENDATION.";
type Stage = "PUBLISH_EMBEDDING" | "ROUTE_LANE" | "MATCH_PROFILE_EVIDENCE" | "DECIDE_RECOMMENDATION";
const ALL: readonly Stage[] = ["PUBLISH_EMBEDDING", "ROUTE_LANE", "MATCH_PROFILE_EVIDENCE", "DECIDE_RECOMMENDATION"];

async function run(target: StackJob, taskTypes: readonly Stage[], seed: boolean) {
  const summary = await runPipelineStageTaskWorker(s().db, {
    context: s().ctx, seed, includeTestFixtures: true, reconcileStalePending: seed, heartbeatSeconds: 0,
    minTimeToStartTaskMs: 0, maxTasks: 30, taskTypes: [...taskTypes] as never, jobVersionIds: [target.jobVersionId],
  });
  await s().publishEmbeddings();
  return summary;
}

async function tasks(target: StackJob, taskType: string) {
  const { rows } = await s().db.query<{ id: string; task_key: string; status: string; repair_action: string | null }>(
    `SELECT id::text AS id, task_key, status, repair_action FROM pipeline_tasks
      WHERE task_type = $1 AND payload->>'job_version_id' = $2 ORDER BY created_at, id`,
    [taskType, target.jobVersionId],
  );
  return rows;
}

const earlyKey = (target: StackJob) => `DECIDE_RECOMMENDATION:${target.jobVersionId}:early`;

async function earlyTask(target: StackJob) {
  return (await tasks(target, "DECIDE_RECOMMENDATION")).find((task) => task.task_key === earlyKey(target))!;
}

/** A routed, unmatched job whose decision task ran too early: the real handler blocks it and queues the match. */
async function blockedDecision(key: string): Promise<StackJob> {
  const target = await s().seedRoutableJob(key);
  await s().publishEmbeddings();
  await enqueuePipelineTask(
    { taskType: "ROUTE_LANE", taskKey: `ROUTE_LANE:${target.jobVersionId}:first`, payload: { canonical_job_id: target.canonicalJobId, job_version_id: target.jobVersionId } },
    s().db, { context: s().ctx },
  );
  await run(target, ["ROUTE_LANE"], false);
  await enqueuePipelineTask(
    { taskType: "DECIDE_RECOMMENDATION", taskKey: earlyKey(target), payload: { canonical_job_id: target.canonicalJobId, job_version_id: target.jobVersionId } },
    s().db, { context: s().ctx },
  );
  await run(target, ["DECIDE_RECOMMENDATION"], false);
  expect((await earlyTask(target)).status).toBe("BLOCKED_DEPENDENCY");
  return target;
}

/** The row as it was stored before the fix. */
async function storeSentence(target: StackJob): Promise<void> {
  await s().db.query(`UPDATE pipeline_tasks SET repair_action = $2 WHERE task_key = $1`, [earlyKey(target), OLD_SENTENCE]);
}

async function pass(target: StackJob, options: Parameters<typeof seedRecoverablePipelineTasks>[1] = {}) {
  return seedRecoverablePipelineTasks(s().db, {
    context: s().ctx, includeTestFixtures: true, taskTypes: ["DECIDE_RECOMMENDATION"], jobVersionIds: [target.jobVersionId], ...options,
  });
}

async function setState(target: StackJob, state: string, gate: string): Promise<void> {
  await s().db.query(
    `UPDATE canonical_jobs SET processing_state = $2, processing_status = $2, gate_decision = $3 WHERE id = $1`,
    [target.canonicalJobId, state, gate]);
}

async function setArchived(target: StackJob, archived: boolean): Promise<void> {
  if (!archived) {
    await s().db.query(
      `UPDATE canonical_jobs SET archived_at = NULL, archive_reason = NULL, archive_age_basis = NULL,
              archive_reference_at = NULL, archive_run_id = NULL WHERE id = $1`,
      [target.canonicalJobId]);
    return;
  }
  const archiveRun = await s().db.query<{ id: string }>(
    `INSERT INTO job_archive_runs (run_started_at, cutoff_at, mode, status)
     VALUES (NOW(), NOW() - INTERVAL '1 second', 'APPLY', 'RUNNING') RETURNING id::text`);
  await s().db.query(
    `UPDATE canonical_jobs SET archived_at = NOW(), archive_reason = 'POSTING_NOT_CONFIRMABLE',
            archive_age_basis = 'POSTING_LINK_UNVERIFIABLE', archive_reference_at = NOW(), archive_run_id = $2 WHERE id = $1`,
    [target.canonicalJobId, archiveRun.rows[0]!.id]);
}

let insertedRows = 0;
async function insertBlocked(target: StackJob, taskType: string, blockedOn: string, payload?: Record<string, string>): Promise<string> {
  insertedRows += 1;
  const { rows } = await s().db.query<{ id: string }>(
    `INSERT INTO pipeline_tasks (workspace_id, task_type, task_key, payload, status, blocked_on)
     VALUES ($1, $2, $3, $4::jsonb, 'BLOCKED_DEPENDENCY', $5) RETURNING id::text AS id`,
    [s().ctx.workspaceId, taskType, `synthetic-blocked-${insertedRows}`,
      JSON.stringify(payload ?? { canonical_job_id: target.canonicalJobId, job_version_id: target.jobVersionId }), blockedOn]);
  return rows[0]!.id;
}

const removeBlocked = () => s().db.query(`DELETE FROM pipeline_tasks WHERE task_key LIKE 'synthetic-blocked-%'`);
const statusOf = async (id: string) =>
  (await s().db.query<{ status: string }>(`SELECT status FROM pipeline_tasks WHERE id = $1`, [id])).rows[0]!.status;
const countBlocked = async () => (await blockedTasksOnDecidedJobs(s().db, s().ctx.workspaceId)).total;

/** A job taken through routing, matching and decision by the worker; the only job the check sees as real. */
async function decidedJob(key: string): Promise<StackJob> {
  const target = await s().seedRoutableJob(key);
  await s().publishEmbeddings();
  await enqueuePipelineTask(
    { taskType: "ROUTE_LANE", taskKey: `ROUTE_LANE:${target.jobVersionId}:first`, payload: { canonical_job_id: target.canonicalJobId, job_version_id: target.jobVersionId } },
    s().db, { context: s().ctx },
  );
  await run(target, ["ROUTE_LANE"], false);
  await run(target, ["MATCH_PROFILE_EVIDENCE"], false);
  await run(target, ["DECIDE_RECOMMENDATION"], false);
  // Earlier tests leave jobs and blocked rows behind; as fixtures they are outside the check.
  await s().db.query(`UPDATE canonical_jobs SET is_test_fixture = (id <> $1)`, [target.canonicalJobId]);
  expect(await countBlocked()).toBe(0);
  return target;
}

async function replaceVersion(target: StackJob): Promise<void> {
  const next = await s().db.query<{ id: string }>(
    `INSERT INTO job_versions (workspace_id, canonical_job_id, version_number, content_hash, description_text)
     VALUES ($1, $2, 2, $3, 'Synthetic replacement posting.') RETURNING id`,
    [s().ctx.workspaceId, target.canonicalJobId, `zebra-replaced-${target.jobVersionId}`]);
  await s().db.query(`UPDATE canonical_jobs SET latest_job_version_id = $2 WHERE id = $1`, [target.canonicalJobId, next.rows[0]!.id]);
}

const blockedOnDecided = async () => (await blockedTasksOnDecidedJobs(s().db, s().ctx.workspaceId)).sample;

describe.skipIf(skipReal)("blocked decision tasks (PostgreSQL)", { timeout: 120_000 }, () => {
  beforeAll(async () => {
    stack = await openPipelineStack(databaseUrl, "blocked_decide");
  }, 180_000);
  afterAll(async () => { await stack?.close(); });

  it("the match that a decision waits for wakes it, and only it", async () => {
    const target = await blockedDecision("woken");
    expect((await earlyTask(target)).repair_action).toBe("MATCH_PROFILE_EVIDENCE");
    // An AI enqueue waiting for a re-match must keep waiting for the decision.
    await s().db.query(
      `INSERT INTO pipeline_tasks (workspace_id, task_type, task_key, payload, status, blocked_on, repair_action)
       VALUES ($1, 'ENQUEUE_EXPLANATION', $2, $3::jsonb, 'BLOCKED_DEPENDENCY', $4, 'MATCH_PROFILE_EVIDENCE')`,
      [s().ctx.workspaceId, `ENQUEUE_EXPLANATION:${target.jobVersionId}:waiting`,
        JSON.stringify({ canonical_job_id: target.canonicalJobId, job_version_id: target.jobVersionId }),
        `PROFILE_MATCH_SUPERSEDED:${target.jobVersionId}`],
    );

    await run(target, ["MATCH_PROFILE_EVIDENCE"], false);

    expect((await earlyTask(target)).status).toBe("PENDING");
    expect((await tasks(target, "ENQUEUE_EXPLANATION"))[0]!.status).toBe("BLOCKED_DEPENDENCY");
    await run(target, ["DECIDE_RECOMMENDATION"], false);
    expect((await tasks(target, "DECIDE_RECOMMENDATION")).map((task) => task.status)).not.toContain("BLOCKED_DEPENDENCY");
    expect(await blockedOnDecided()).toEqual([]);
  });

  it("a row stored with the old sentence is reported once the job is decided, and the next pass reopens it", async () => {
    const target = await blockedDecision("legacy");
    await storeSentence(target);
    await run(target, ["MATCH_PROFILE_EVIDENCE"], false);
    await run(target, ["DECIDE_RECOMMENDATION"], false);
    const early = await earlyTask(target);
    expect(early.status).toBe("BLOCKED_DEPENDENCY");

    // The check sees only real jobs, so the synthetic job counts here as one.
    await s().db.query(`UPDATE canonical_jobs SET is_test_fixture = FALSE WHERE id = $1`, [target.canonicalJobId]);
    expect(await blockedOnDecided()).toEqual([early.id]);
    const post = await runZeroChecks(s().db, s().ctx.workspaceId);
    expect(post.find((check) => check.name === "blocked_task_on_decided_job")?.total).toBe(1);
    const pre = await runZeroChecks(s().db, s().ctx.workspaceId, { phase: "pre" });
    expect(pre.map((check) => check.name)).not.toContain("blocked_task_on_decided_job");

    const summary = await run(target, ALL, true);

    expect(summary.seeded?.reopenedBlockedDecisions).toBe(1);
    expect((await earlyTask(target)).status).toBe("COMPLETED");
    expect(await blockedOnDecided()).toEqual([]);
  });

  it("a decision that still has no match stays blocked, with the value the unblock step looks for", async () => {
    const target = await blockedDecision("waiting");
    await storeSentence(target);
    await s().db.query(`UPDATE canonical_jobs SET is_test_fixture = FALSE WHERE id = $1`, [target.canonicalJobId]);

    const summary = await run(target, ["DECIDE_RECOMMENDATION"], true);

    // Not woken at all: a woken task would be blocked again by its handler and look the same.
    expect(summary.seeded?.reopenedBlockedDecisions).toBe(0);
    expect(await earlyTask(target)).toMatchObject({ status: "BLOCKED_DEPENDENCY", repair_action: "MATCH_PROFILE_EVIDENCE" });
    expect(await blockedOnDecided()).toEqual([]);
    await run(target, ["MATCH_PROFILE_EVIDENCE"], false);
    await run(target, ["DECIDE_RECOMMENDATION"], false);
    expect((await earlyTask(target)).status).toBe("COMPLETED");
  });

  it("a blocked decision for a replaced job version is reopened", async () => {
    const target = await blockedDecision("replaced");
    await storeSentence(target);
    await replaceVersion(target);

    await run(target, ["DECIDE_RECOMMENDATION"], true);

    expect((await earlyTask(target)).status).toBe("COMPLETED");
  });

  it("the pass wakes a decision whose job no longer needs a match", async () => {
    const target = await blockedDecision("nomatch");
    expect((await pass(target)).reopenedBlockedDecisions).toBe(0);
    await setState(target, "NEEDS_VERIFICATION", "NEEDS_VERIFICATION");

    expect((await pass(target)).reopenedBlockedDecisions).toBe(1);
    expect((await earlyTask(target)).status).toBe("PENDING");
  });

  it("the pass leaves a ready row alone outside its limits", async () => {
    const target = await blockedDecision("limits");
    await storeSentence(target);
    await run(target, ["MATCH_PROFILE_EVIDENCE"], false);
    const untouched = { status: "BLOCKED_DEPENDENCY", repair_action: OLD_SENTENCE };
    const fixture = (value: boolean) =>
      s().db.query(`UPDATE canonical_jobs SET is_test_fixture = $2 WHERE id = $1`, [target.canonicalJobId, value]);

    // A pass that does not run decisions.
    expect((await pass(target, { taskTypes: ["ROUTE_LANE"] })).reopenedBlockedDecisions).toBeUndefined();
    expect(await earlyTask(target)).toMatchObject(untouched);
    // A pass scoped to another job version.
    expect((await pass(target, { jobVersionIds: [target.canonicalJobId] })).reopenedBlockedDecisions).toBe(0);
    expect(await earlyTask(target)).toMatchObject(untouched);

    // A fixture job in a live pass, and an archived job, are not woken.
    await fixture(true);
    expect((await pass(target, { includeTestFixtures: false })).reopenedBlockedDecisions).toBe(0);
    await fixture(false);
    await setArchived(target, true);
    expect((await pass(target)).reopenedBlockedDecisions).toBe(0);
    await setArchived(target, false);
    expect((await earlyTask(target)).status).toBe("BLOCKED_DEPENDENCY");

    // A decision blocked on something else, and another task type waiting on a match, stay.
    await s().db.query(`UPDATE pipeline_tasks SET blocked_on = 'PROFILE_VERSION_ACTIVE' WHERE task_key = $1`, [earlyKey(target)]);
    const other = await insertBlocked(target, "ENQUEUE_EXPLANATION", `MATCH_PROFILE_EVIDENCE:${target.jobVersionId}`);
    expect((await pass(target)).reopenedBlockedDecisions).toBe(0);
    expect((await earlyTask(target)).status).toBe("BLOCKED_DEPENDENCY");
    expect(await statusOf(other)).toBe("BLOCKED_DEPENDENCY");

    // With every limit lifted the same row is woken.
    await s().db.query(`UPDATE pipeline_tasks SET blocked_on = $2 WHERE task_key = $1`,
      [earlyKey(target), `MATCH_PROFILE_EVIDENCE:${target.jobVersionId}`]);
    expect((await pass(target)).reopenedBlockedDecisions).toBe(1);
    await removeBlocked();
  });

  it("the match rule of the unblock step and the check is the handler's", async () => {
    const needs = async (state: string, gate: string | null) => (await s().db.query<{ needs: boolean }>(
      `SELECT ${decisionRequiresMatchSql("c")} AS needs
         FROM (SELECT $1::text AS processing_state, NULL::text AS processing_status, $2::text AS gate_decision) c`,
      [state, gate],
    )).rows[0]!.needs;
    for (const state of ["LANE_ROUTED", "MATCHED", "QUEUED_FOR_AI", "EVALUATING", "AI_EVALUATED", "EVALUATED"]) {
      expect([state, await needs(state, null)]).toEqual([state, true]);
    }
    for (const state of ["ROUTING_DEFERRED", "UNMATCHED", "MANUALLY_REMOVED", "RAW_STAGED", "PREQUALIFIED"]) {
      expect([state, await needs(state, "PASS")]).toEqual([state, false]);
    }
    expect(await needs("NEEDS_MANUAL_REVIEW", "PASS")).toBe(true);
    expect(await needs("NEEDS_MANUAL_REVIEW", "NEEDS_VERIFICATION")).toBe(false);
    expect(await needs("NEEDS_VERIFICATION", null)).toBe(false);
  });

  it("the check counts a blocked task of every type on a decided job, and reports the AI cut-off wait apart", async () => {
    const target = await decidedJob("counted");
    const observation = await s().db.query<{ id: string }>(
      `SELECT id::text AS id FROM raw_job_observations WHERE job_version_id = $1 LIMIT 1`, [target.jobVersionId]);
    const counted = [
      await insertBlocked(target, "DECIDE_RECOMMENDATION", "PROFILE_VERSION_ACTIVE"),
      await insertBlocked(target, "ENQUEUE_EXPLANATION", `DECISION_SUPERSEDED:${target.jobVersionId}`),
      await insertBlocked(target, "ROUTE_LANE", "JOB_CONTENT", { canonical_job_id: target.canonicalJobId }),
      await insertBlocked(target, "FETCH_JOB_CONTENT", "JOB_CONTENT", { observation_id: observation.rows[0]!.id }),
      await insertBlocked(target, "PUBLISH_EMBEDDING", "JOB_CONTENT", { job_version_id: target.jobVersionId }),
    ];
    // Only an AI enqueue may wait on the cut-off.
    counted.push(await insertBlocked(target, "ROUTE_LANE", `AI_SCORE_CUTOFF:${target.jobVersionId}`));
    await insertBlocked(target, "ENQUEUE_EXPLANATION", `AI_SCORE_CUTOFF:${target.jobVersionId}`);
    const pending = await insertBlocked(target, "ROUTE_LANE", "JOB_CONTENT");
    await s().db.query(`UPDATE pipeline_tasks SET status = 'PENDING' WHERE id = $1`, [pending]);

    const check = await blockedTasksOnDecidedJobs(s().db, s().ctx.workspaceId);

    expect([...check.sample].sort()).toEqual([...counted].sort());
    expect(check.total).toBe(counted.length);
    expect(check.reportedNotCounted).toEqual({ ai_score_cutoff_wait: 1, lane_routing_waiting_on_content: 0 });
    expect(check.detail).toMatchObject({ "ENQUEUE_EXPLANATION:DECISION_SUPERSEDED": 1, "FETCH_JOB_CONTENT:JOB_CONTENT": 1 });
    expect(describeZeroCheck(check).line).toContain("ai_score_cutoff_wait=1");
    const onlyWaits = describeZeroCheck({ ...check, total: 0, sample: [] });
    expect(onlyWaits.status).toBe("OK");
    expect(onlyWaits.line).toContain("ai_score_cutoff_wait=1");
    await removeBlocked();
  });

  it("the check counts nothing on an archived or fixture job", async () => {
    const target = await decidedJob("excluded");
    await insertBlocked(target, "DECIDE_RECOMMENDATION", "PROFILE_VERSION_ACTIVE");
    expect(await countBlocked()).toBe(1);
    await s().db.query(`UPDATE canonical_jobs SET is_test_fixture = TRUE WHERE id = $1`, [target.canonicalJobId]);
    expect(await countBlocked()).toBe(0);
    await s().db.query(`UPDATE canonical_jobs SET is_test_fixture = FALSE WHERE id = $1`, [target.canonicalJobId]);
    await setArchived(target, true);
    expect(await countBlocked()).toBe(0);
    await removeBlocked();
  });

  it("the check counts nothing when the match behind the decision is not current, unless no match is needed", async () => {
    const target = await decidedJob("stale");
    await insertBlocked(target, "DECIDE_RECOMMENDATION", "PROFILE_VERSION_ACTIVE");
    expect(await countBlocked()).toBe(1);
    await s().db.query(`UPDATE job_versions SET content_hash = 'zebra-changed-hash' WHERE id = $1`, [target.jobVersionId]);
    expect(await countBlocked()).toBe(0);
    await setState(target, "NEEDS_VERIFICATION", "NEEDS_VERIFICATION");
    expect(await countBlocked()).toBe(1);
    await removeBlocked();
  });

  it("the check counts nothing when a newer match has not been decided", async () => {
    const target = await decidedJob("rematched");
    await insertBlocked(target, "DECIDE_RECOMMENDATION", "PROFILE_VERSION_ACTIVE");
    // Stranded at LANE_ROUTED: the pass re-matches it, and the decision that follows is not run.
    await setState(target, "LANE_ROUTED", "PASS");
    await run(target, ["MATCH_PROFILE_EVIDENCE"], true);
    const { rows } = await s().db.query<{ newer: boolean }>(
      `SELECT d.match_run_id IS DISTINCT FROM c.latest_match_run_id AS newer FROM canonical_jobs c
         JOIN deterministic_decisions d ON d.id = c.latest_deterministic_decision_id WHERE c.id = $1`,
      [target.canonicalJobId]);
    expect(rows[0]!.newer).toBe(true);
    expect(await countBlocked()).toBe(0);
    await removeBlocked();
  });

  it("the check counts nothing when the decision is for an older job version", async () => {
    const target = await decidedJob("outdated");
    await insertBlocked(target, "DECIDE_RECOMMENDATION", "PROFILE_VERSION_ACTIVE");
    await setState(target, "NEEDS_VERIFICATION", "NEEDS_VERIFICATION");
    expect(await countBlocked()).toBe(1);
    await replaceVersion(target);
    expect(await countBlocked()).toBe(0);
    await removeBlocked();
  });
});
