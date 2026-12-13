import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createApiV2Router } from "../../api/v2/router.js";
import { runClosureCommand } from "../../app/staleBlockedTaskClosure/run.js";
import { isLocalPostgresConnectionString, pgConnectionConfig } from "../../db/pgSsl.js";
import { closeOpenPipelineTasksOfJob } from "../../platform/orchestration/index.js";
import { JOB_MANUALLY_REMOVED } from "../../tasks/designedNoOps.js";
import { listBlockedTasksOnDecidedJobs } from "../../tasks/integrityZeroChecks.js";
import { enqueuePipelineTask } from "../../tasks/pipelineTasks.js";
import { runPipelineStageTaskWorker, seedRecoverablePipelineTasks } from "../../tasks/stageTaskWorker.js";
import { openAiWorkForSuite } from "../fixtures/aiWorkSwitch.js";
import { openPipelineStack, type PipelineStack, type StackJob } from "../fixtures/pipelineStackFixture.js";

// Removing a job (DELETE /api/v2/jobs/:id) closes its open tasks in the same transaction, and the closure group
// JOB_MANUALLY_REMOVED closes the counted tasks of jobs removed before that. Real PostgreSQL, the real router, the real worker
// seeds, the real check and the real command; synthetic jobs only.
const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "";
const skipReal = !databaseUrl || !isLocalPostgresConnectionString(databaseUrl);
if (process.env.REQUIRE_POSTGRES_INTEGRATION === "true" && skipReal) {
  throw new Error("CI must run the job removal tests against its PostgreSQL service.");
}

openAiWorkForSuite();

const REPLAY_BRANCH = "br-replay-copy-123";
const TOKEN = "synthetic-job-removal-test-token";
let stack: PipelineStack | undefined;
let apiPool: pg.Pool | undefined;
let server: Server | undefined;
let previousToken: string | undefined;
const s = (): PipelineStack => { if (!stack) throw new Error("not initialised"); return stack; };

const query = async <T extends Record<string, unknown> = Record<string, any>>(sql: string, params: unknown[] = []) =>
  (await s().db.query(sql, params)).rows as T[];
const row = async (id: string) => (await query(`SELECT * FROM pipeline_tasks WHERE id = $1`, [id]))[0]!;
const taskRows = () => query(`SELECT * FROM pipeline_tasks ORDER BY task_key, id`);
const attemptRows = () => query(`SELECT * FROM pipeline_task_attempts ORDER BY task_id, attempt_number`);
const counted = async () => new Set((await listBlockedTasksOnDecidedJobs(s().db, s().ctx.workspaceId)).filter((entry) => !entry.cutoffWait).map((entry) => entry.taskId));
const jobState = async (job: StackJob) =>
  (await query<{ processing_state: string; rejection_reason: string | null }>(
    `SELECT processing_state, rejection_reason FROM canonical_jobs WHERE id = $1`, [job.canonicalJobId]))[0]!;

const env = () => {
  const url = new URL(databaseUrl);
  url.searchParams.set("options", `-c search_path=${s().schemaName},public -c neon.branch_id=${REPLAY_BRANCH}`);
  return { REPLAY_DATABASE_URL: url.toString(), REPLAY_BRANCH_ID: REPLAY_BRANCH };
};
const command = (extra: string[]) =>
  runClosureCommand(["--target=replay", ...extra], env(), { approveReplayTarget: () => undefined });

async function run(target: StackJob, taskTypes: readonly string[]) {
  await runPipelineStageTaskWorker(s().db, {
    context: s().ctx, seed: false, includeTestFixtures: true, reconcileStalePending: false, heartbeatSeconds: 0,
    minTimeToStartTaskMs: 0, maxTasks: 30, taskTypes: [...taskTypes] as never, jobVersionIds: [target.jobVersionId],
  });
  await s().publishEmbeddings();
}

/** A job taken through routing, matching and decision by the worker. */
async function decidedJob(key: string): Promise<StackJob> {
  const target = await s().seedRoutableJob(key);
  await s().publishEmbeddings();
  await enqueuePipelineTask(
    { taskType: "ROUTE_LANE", taskKey: `ROUTE_LANE:${target.jobVersionId}:first`, payload: { canonical_job_id: target.canonicalJobId, job_version_id: target.jobVersionId } },
    s().db, { context: s().ctx },
  );
  await run(target, ["ROUTE_LANE"]);
  await run(target, ["MATCH_PROFILE_EVIDENCE"]);
  await run(target, ["DECIDE_RECOMMENDATION"]);
  return target;
}

/** A task as the worker leaves it in a given status, with history that must survive a closure. */
async function taskIn(status: string, taskType: string, key: string, payload: Record<string, string>, blockedOn: string | null = null): Promise<string> {
  const queued = await enqueuePipelineTask({ taskType, taskKey: key, payload }, s().db, { context: s().ctx });
  expect(queued.inserted).toBe(true);
  await query(
    `UPDATE pipeline_tasks SET status = $2, blocked_on = $3, blocked_reason = $4, last_error = 'earlier attempt failed', attempt_count = 2,
            lease_id = CASE WHEN $2 = 'RUNNING' THEN gen_random_uuid() END, claimed_by = CASE WHEN $2 = 'RUNNING' THEN 'synthetic-worker' END,
            lease_expires_at = CASE WHEN $2 = 'RUNNING' THEN NOW() + INTERVAL '10 minutes' END
      WHERE id = $1`,
    [queued.taskId, status, blockedOn, blockedOn ? "waiting" : null],
  );
  await query(
    `INSERT INTO pipeline_task_attempts (workspace_id, task_id, attempt_number, status, finished_at, error_message)
     VALUES ($1, $2, 1, 'FAILED', NOW(), 'attempt history')`,
    [s().ctx.workspaceId, queued.taskId],
  );
  return queued.taskId;
}

async function observationOf(target: StackJob): Promise<string> {
  const rows = await query<{ id: string }>(`SELECT id::text AS id FROM raw_job_observations WHERE job_version_id = $1`, [target.jobVersionId]);
  expect(rows).toHaveLength(1);
  return rows[0]!.id;
}

async function olderVersion(target: StackJob): Promise<string> {
  return (await query<{ id: string }>(
    `INSERT INTO job_versions (workspace_id, canonical_job_id, version_number, content_hash, description_text)
     VALUES ($1, $2, 0, $3, 'Synthetic earlier posting.') RETURNING id::text AS id`,
    [s().ctx.workspaceId, target.canonicalJobId, `older-${crypto.randomUUID()}`],
  ))[0]!.id;
}

async function removeThroughApi(job: StackJob): Promise<{ status: number; body: Record<string, any> }> {
  const response = await fetch(`http://127.0.0.1:${(server!.address() as AddressInfo).port}/api/v2/jobs/${job.canonicalJobId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  return { status: response.status, body: await response.json() as Record<string, any> };
}

/** What the three open statuses and the two closed-for-good ones look like for one job, all named by different payload ids. */
async function openTasksOf(job: StackJob, label: string) {
  const old = await olderVersion(job);
  const observationId = await observationOf(job);
  const byJob = { canonical_job_id: job.canonicalJobId };
  return {
    blocked: [
      await taskIn("BLOCKED_DEPENDENCY", "ENQUEUE_EXPLANATION", `${label}-blocked-enqueue`, { ...byJob, job_version_id: job.jobVersionId }, "PROFILE_VERSION_ACTIVE"),
      await taskIn("BLOCKED_DEPENDENCY", "EXTRACT_DETERMINISTIC_REQUIREMENTS", `${label}-blocked-extract`, { job_version_id: job.jobVersionId }, "JOB_CONTENT"),
      await taskIn("BLOCKED_DEPENDENCY", "MATCH_PROFILE_EVIDENCE", `${label}-blocked-match`, { job_version_id: old }, "JOB_CONTENT"),
      await taskIn("BLOCKED_DEPENDENCY", "FETCH_JOB_CONTENT", `${label}-blocked-fetch`, { observation_id: observationId }),
    ],
    pending: await taskIn("PENDING", "ROUTE_LANE", `${label}-pending-route`, { ...byJob, job_version_id: job.jobVersionId }),
    retry: await taskIn("RETRY_WAIT", "PUBLISH_EMBEDDING", `${label}-retry-embedding`, { job_version_id: job.jobVersionId }),
    running: await taskIn("RUNNING", "ROUTE_LANE", `${label}-running-route`, { ...byJob, job_version_id: old }),
    completed: await taskIn("COMPLETED", "ROUTE_LANE", `${label}-completed-route`, byJob),
    deadLetter: await taskIn("DEAD_LETTER", "ROUTE_LANE", `${label}-dead-route`, byJob),
  };
}

type OpenTasks = Awaited<ReturnType<typeof openTasksOf>>;
const closable = (tasks: OpenTasks) => [...tasks.blocked, tasks.pending, tasks.retry];

describe.skipIf(skipReal)("removing a job closes its open tasks (PostgreSQL)", { timeout: 240_000 }, () => {
  let removed: StackJob;
  let alreadyRemoved: StackJob;
  let control: StackJob;
  let removedTasks: OpenTasks;
  let alreadyRemovedTasks: OpenTasks;
  let controlBlocked: string;

  beforeAll(async () => {
    previousToken = process.env.JDEC_API_TOKEN;
    process.env.JDEC_API_TOKEN = TOKEN;
    stack = await openPipelineStack(databaseUrl, "job_removal");
    removed = await decidedJob("removed");
    alreadyRemoved = await decidedJob("already");
    control = await decidedJob("control");
    const ids = [removed, alreadyRemoved, control].map((job) => job.canonicalJobId);
    await query(`UPDATE canonical_jobs SET is_test_fixture = NOT (id = ANY($1::uuid[]))`, [ids]);
    removedTasks = await openTasksOf(removed, "removed");
    alreadyRemovedTasks = await openTasksOf(alreadyRemoved, "already");
    // The control job is decided and has a blocked task the check counts, that nobody removed.
    controlBlocked = await taskIn("BLOCKED_DEPENDENCY", "ENQUEUE_EXPLANATION", "control-blocked-enqueue",
      { canonical_job_id: control.canonicalJobId, job_version_id: control.jobVersionId }, "PROFILE_VERSION_ACTIVE");

    apiPool = new pg.Pool({ ...pgConnectionConfig(databaseUrl), options: `-c search_path=${s().schemaName},public` });
    const app = express();
    app.use("/api/v2", createApiV2Router({ pool: apiPool, resolveContext: async () => s().ctx }));
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server!.once("listening", resolve));
  }, 600_000);

  afterAll(async () => {
    if (previousToken === undefined) delete process.env.JDEC_API_TOKEN;
    else process.env.JDEC_API_TOKEN = previousToken;
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    await apiPool?.end();
    await stack?.close();
  });

  it("before a removal the check counts the blocked tasks of every decided job", async () => {
    const before = await counted();
    for (const id of [...removedTasks.blocked, ...alreadyRemovedTasks.blocked, controlBlocked]) expect(before).toContain(id);
  });

  it("DELETE closes every open task of the job with the recorded reason, in the same transaction, and leaves everything else alone", async () => {
    const tasksBefore = await taskRows();
    const attemptsBefore = await attemptRows();

    // Every open task the job has: the six made here and any the worker left (a decided job has its own queued follow-up).
    const openIds = (await query<{ id: string }>(
      `SELECT id::text AS id FROM pipeline_tasks WHERE status IN ('PENDING', 'RETRY_WAIT', 'BLOCKED_DEPENDENCY')
          AND (payload->>'canonical_job_id' = $1 OR payload->>'job_version_id' IN (SELECT id::text FROM job_versions WHERE canonical_job_id = $1::uuid)
               OR payload->>'observation_id' IN (SELECT o.id::text FROM raw_job_observations o JOIN job_versions v ON v.id = o.job_version_id WHERE v.canonical_job_id = $1::uuid))`,
      [removed.canonicalJobId],
    )).map((entry) => entry.id);
    for (const id of closable(removedTasks)) expect(openIds).toContain(id);

    const response = await removeThroughApi(removed);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ok: true, updated: true, closed_tasks: openIds.length });
    expect(await jobState(removed)).toEqual({ processing_state: "MANUALLY_REMOVED", rejection_reason: "Manually removed via /api/v2" });

    // Pending, waiting for a retry and blocked tasks, named by the job, a version or an observation, are all closed with the
    // reason; their history stays and the note says who closed them, why, when and from which status.
    for (const id of openIds) {
      const original = tasksBefore.find((task) => task.id === id)!;
      const stored = await row(id);
      expect(stored).toMatchObject({
        status: "COMPLETED", repair_action: JOB_MANUALLY_REMOVED, lease_id: null, claimed_by: null,
        blocked_on: original.blocked_on, last_error: original.last_error, attempt_count: original.attempt_count,
        payload: original.payload, task_key: original.task_key,
      });
      expect(stored.completed_at).not.toBeNull();
      expect(stored.blocked_reason).toMatch(new RegExp(
        `^CLOSED_BY api:v2:DELETE /jobs/:id reason=JOB_MANUALLY_REMOVED at=\\d{4}-\\d{2}-\\d{2}T[\\d:]+Z from=${original.status}; was: ${original.blocked_reason ?? ""}$`,
      ));
    }
    // A running task is held by a worker (its handler records the removal), the finished ones are out of the queue: unchanged.
    for (const id of [removedTasks.running, removedTasks.completed, removedTasks.deadLetter]) {
      expect(await row(id)).toEqual(tasksBefore.find((task) => task.id === id));
    }
    // Other jobs are untouched, and no attempt row moved.
    const closedIds = new Set(openIds);
    const tasksAfter = await taskRows();
    expect(tasksAfter).toHaveLength(tasksBefore.length);
    for (const task of tasksAfter) if (!closedIds.has(task.id)) expect(task).toEqual(tasksBefore.find((before) => before.id === task.id));
    expect(await attemptRows()).toEqual(attemptsBefore);

    // The check no longer counts this job; the others stay.
    const after = await counted();
    for (const id of removedTasks.blocked) expect(after).not.toContain(id);
    for (const id of [...alreadyRemovedTasks.blocked, controlBlocked]) expect(after).toContain(id);
    // Closing is not a lost result either.
    const lost = await query(
      `SELECT id FROM pipeline_tasks WHERE id = ANY($1::uuid[]) AND repair_action IS DISTINCT FROM 'JOB_MANUALLY_REMOVED'`, [[...closedIds]],
    );
    expect(lost).toEqual([]);
  });

  it("removing again, or an unknown job, closes nothing and says so", async () => {
    const again = await removeThroughApi(removed);
    expect(again.body).toEqual({ ok: true, updated: true, closed_tasks: 0 });
    const unknown = await removeThroughApi({ ...removed, canonicalJobId: crypto.randomUUID() });
    expect(unknown.body).toEqual({ ok: true, updated: false, closed_tasks: 0 });
  });

  it("no seed, enqueue or worker pass reopens a task closed by a removal", async () => {
    const closed = closable(removedTasks);
    const before = await Promise.all(closed.map(row));
    // The same identity needed again: the closed row stays closed (the code is not reopenable).
    const again = await enqueuePipelineTask(
      { taskType: "ROUTE_LANE", taskKey: `removed-pending-route`, payload: { canonical_job_id: removed.canonicalJobId, job_version_id: removed.jobVersionId } },
      s().db, { context: s().ctx },
    );
    expect(again).toMatchObject({ taskId: removedTasks.pending, inserted: false, reactivated: false });
    // Every seed, as the workflow worker runs them, then a worker pass for the job's versions.
    await seedRecoverablePipelineTasks(s().db, { context: s().ctx, includeRoutingDeferred: true, maxSeedPerType: 500 });
    await runPipelineStageTaskWorker(s().db, {
      context: s().ctx, seed: true, includeRoutingDeferred: true, reconcileStalePending: false, heartbeatSeconds: 0, minTimeToStartTaskMs: 0, maxTasks: 50,
    } as never);
    expect(await Promise.all(closed.map(row))).toEqual(before);
    const open = await query(
      `SELECT id::text AS id FROM pipeline_tasks WHERE status IN ('PENDING', 'RETRY_WAIT', 'BLOCKED_DEPENDENCY')
          AND (payload->>'canonical_job_id' = $1 OR payload->>'job_version_id' = $2)`,
      [removed.canonicalJobId, removed.jobVersionId],
    );
    expect(open).toEqual([]);
  });

  it("the closure group dry run is a rolled-back simulation that names the removed job's tasks and changes nothing", async () => {
    // Removed the way the endpoint did it before the fix: the state changed, the tasks left open.
    await query(
      `UPDATE canonical_jobs SET processing_state = 'MANUALLY_REMOVED', processing_status = 'MANUALLY_REMOVED', rejection_reason = 'Manually removed via /api/v2'
        WHERE id = $1`,
      [alreadyRemoved.canonicalJobId],
    );
    const before = { tasks: await taskRows(), attempts: await attemptRows() };
    const result = await command([]);
    expect(result.exitCode).toBe(0);
    const text = result.lines.join("\n");
    expect(text).toMatch(/ALWAYS rolled back; nothing is written/);
    // The already removed job's counted tasks: its four blocked tasks (one fetch task, owned through its observation).
    const expected = alreadyRemovedTasks.blocked.length;
    expect(text).toContain(`group JOB_MANUALLY_REMOVED reason=JOB_MANUALLY_REMOVED: would close ${expected}, would cause risen checks: none`);
    expect(text).toContain("Dry run: rolled back, nothing was written.");
    expect({ tasks: await taskRows(), attempts: await attemptRows() }).toEqual(before);
  });

  it("--apply: the job removed before the fix is closed with the same reason, a task of a job nobody removed is not, and no seed reopens them", async () => {
    const tasksBefore = await taskRows();
    const attemptsBefore = await attemptRows();
    const apply = await command(["--apply", `--confirm-workspace=${s().ctx.workspaceId}`]);
    expect(apply.exitCode).toBe(0);
    const text = apply.lines.join("\n");
    expect(text).toContain(`closed ${alreadyRemovedTasks.blocked.length} task(s) of ${alreadyRemovedTasks.blocked.length} planned (0 skipped`);
    expect(text).toContain("checks that would rise, ranking integrity included: none");

    for (const id of alreadyRemovedTasks.blocked) {
      const original = tasksBefore.find((task) => task.id === id)!;
      expect(await row(id)).toMatchObject({
        status: "COMPLETED", repair_action: JOB_MANUALLY_REMOVED, blocked_on: original.blocked_on, last_error: original.last_error,
        attempt_count: original.attempt_count, payload: original.payload,
      });
      expect((await row(id)).blocked_reason).toMatch(/^CLOSED_BY script:close_stale_blocked_tasks reason=JOB_MANUALLY_REMOVED at=/);
    }
    // The group closes only counted (blocked) tasks. The pending and retry tasks of this job are what the endpoint's own closure covers.
    for (const id of [alreadyRemovedTasks.pending, alreadyRemovedTasks.retry, alreadyRemovedTasks.running, alreadyRemovedTasks.completed]) {
      expect(await row(id)).toEqual(tasksBefore.find((task) => task.id === id));
    }
    expect(await row(controlBlocked)).toEqual(tasksBefore.find((task) => task.id === controlBlocked));
    expect(await attemptRows()).toEqual(attemptsBefore);
    const after = await counted();
    for (const id of alreadyRemovedTasks.blocked) expect(after).not.toContain(id);
    expect(after).toContain(controlBlocked);

    // A seed and a worker pass do not reopen them.
    const closed = await Promise.all(alreadyRemovedTasks.blocked.map(row));
    await seedRecoverablePipelineTasks(s().db, { context: s().ctx, includeRoutingDeferred: true, maxSeedPerType: 500 });
    await runPipelineStageTaskWorker(s().db, {
      context: s().ctx, seed: true, includeRoutingDeferred: true, reconcileStalePending: false, heartbeatSeconds: 0, minTimeToStartTaskMs: 0, maxTasks: 50,
    } as never);
    expect(await Promise.all(alreadyRemovedTasks.blocked.map(row))).toEqual(closed);
    // A second apply has nothing left in the group.
    const second = await command(["--apply", `--confirm-workspace=${s().ctx.workspaceId}`]);
    expect(second.lines.join("\n")).toContain("group JOB_MANUALLY_REMOVED reason=JOB_MANUALLY_REMOVED: would close 0");
  });

  it("the repository function closes nothing of another workspace's job id and only the three open statuses", async () => {
    const owners = { canonicalJobId: control.canonicalJobId, jobVersionIds: [control.jobVersionId], observationIds: [] };
    const none = await closeOpenPipelineTasksOfJob(s().db, crypto.randomUUID(), owners, JOB_MANUALLY_REMOVED, "test");
    expect(none).toEqual([]);
    expect((await row(controlBlocked)).status).toBe("BLOCKED_DEPENDENCY");
  });

  it("the state change and the closure are one transaction: when the closure fails, the job is not removed", async () => {
    const victim = await decidedJob("atomic");
    await query(`UPDATE canonical_jobs SET is_test_fixture = FALSE WHERE id = $1`, [victim.canonicalJobId]);
    const task = await taskIn("BLOCKED_DEPENDENCY", "ENQUEUE_EXPLANATION", "atomic-blocked", { canonical_job_id: victim.canonicalJobId }, "PROFILE_VERSION_ACTIVE");
    const stateBefore = await jobState(victim);
    await query(`CREATE FUNCTION refuse_removal_closure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.repair_action = 'JOB_MANUALLY_REMOVED' THEN RAISE EXCEPTION 'synthetic closure failure'; END IF; RETURN NEW; END $$`);
    await query(`CREATE TRIGGER refuse_removal_closure BEFORE UPDATE ON pipeline_tasks FOR EACH ROW EXECUTE FUNCTION refuse_removal_closure()`);
    try {
      const failed = await removeThroughApi(victim);
      expect(failed.status).toBeGreaterThanOrEqual(500);
    } finally {
      await query(`DROP TRIGGER refuse_removal_closure ON pipeline_tasks`);
      await query(`DROP FUNCTION refuse_removal_closure()`);
    }
    expect(await jobState(victim)).toEqual(stateBefore);
    expect((await row(task)).status).toBe("BLOCKED_DEPENDENCY");
    // Retried without the fault, it removes the job and closes the task together.
    expect((await removeThroughApi(victim)).body).toMatchObject({ ok: true, updated: true });
    expect((await row(task)).repair_action).toBe(JOB_MANUALLY_REMOVED);
    expect((await jobState(victim)).processing_state).toBe("MANUALLY_REMOVED");
  });
});
