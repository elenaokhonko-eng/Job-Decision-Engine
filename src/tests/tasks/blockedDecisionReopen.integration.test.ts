import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { isLocalPostgresConnectionString } from "../../db/pgSsl.js";
import { blockedDecisionsOnDecidedJobs, runZeroChecks } from "../../tasks/integrityZeroChecks.js";
import { enqueuePipelineTask } from "../../tasks/pipelineTasks.js";
import { runPipelineStageTaskWorker } from "../../tasks/stageTaskWorker.js";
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
    context: s().ctx, seed, includeTestFixtures: true, reconcileStalePending: false, heartbeatSeconds: 0,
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

const blockedOnDecided = async () => (await blockedDecisionsOnDecidedJobs(s().db, s().ctx.workspaceId)).sample;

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
    expect(post.find((check) => check.name === "blocked_decision_on_decided_job")?.total).toBe(1);
    const pre = await runZeroChecks(s().db, s().ctx.workspaceId, { phase: "pre" });
    expect(pre.map((check) => check.name)).not.toContain("blocked_decision_on_decided_job");

    const summary = await run(target, ALL, true);

    expect(summary.seeded?.reopenedBlockedDecisions).toBe(1);
    expect((await earlyTask(target)).status).toBe("COMPLETED");
    expect(await blockedOnDecided()).toEqual([]);
  });

  it("a decision that still has no match stays blocked, with the value the unblock step looks for", async () => {
    const target = await blockedDecision("waiting");
    await storeSentence(target);
    await s().db.query(`UPDATE canonical_jobs SET is_test_fixture = FALSE WHERE id = $1`, [target.canonicalJobId]);

    await run(target, ["DECIDE_RECOMMENDATION"], true);

    expect(await earlyTask(target)).toMatchObject({ status: "BLOCKED_DEPENDENCY", repair_action: "MATCH_PROFILE_EVIDENCE" });
    expect(await blockedOnDecided()).toEqual([]);
    await run(target, ["MATCH_PROFILE_EVIDENCE"], false);
    await run(target, ["DECIDE_RECOMMENDATION"], false);
    expect((await earlyTask(target)).status).toBe("COMPLETED");
  });

  it("a blocked decision for a replaced job version is reopened", async () => {
    const target = await blockedDecision("replaced");
    await storeSentence(target);
    const next = await s().db.query<{ id: string }>(
      `INSERT INTO job_versions (workspace_id, canonical_job_id, version_number, content_hash, description_text)
       VALUES ($1, $2, 2, 'zebra-replaced-v2', 'Synthetic replacement posting.') RETURNING id`,
      [s().ctx.workspaceId, target.canonicalJobId],
    );
    await s().db.query(`UPDATE canonical_jobs SET latest_job_version_id = $2 WHERE id = $1`, [target.canonicalJobId, next.rows[0]!.id]);

    await run(target, ["DECIDE_RECOMMENDATION"], true);

    expect((await earlyTask(target)).status).toBe("COMPLETED");
  });
});
