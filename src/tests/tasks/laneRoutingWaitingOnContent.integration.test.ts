import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { isLocalPostgresConnectionString } from "../../db/pgSsl.js";
import { blockedTasksOnDecidedJobs, describeZeroCheck, runZeroChecks } from "../../tasks/integrityZeroChecks.js";
import { enqueuePipelineTask } from "../../tasks/pipelineTasks.js";
import { runPipelineStageTaskWorker } from "../../tasks/stageTaskWorker.js";
import { openAiWorkForSuite } from "../fixtures/aiWorkSwitch.js";
import { openPipelineStack, type PipelineStack, type StackJob } from "../fixtures/pipelineStackFixture.js";

// The named line lane_routing_waiting_on_content of blocked_task_on_decided_job: reported with count and ids, not counted.
// Real PostgreSQL, real worker for the decided job, the real check; synthetic jobs only.
const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "";
const skipReal = !databaseUrl || !isLocalPostgresConnectionString(databaseUrl);
if (process.env.REQUIRE_POSTGRES_INTEGRATION === "true" && skipReal) {
  throw new Error("CI must run the lane routing waiting on content tests against its PostgreSQL service.");
}

openAiWorkForSuite();

const KEY = "lane_routing_waiting_on_content";
const FETCH_OR_PROVIDE = "FETCH_OR_PROVIDE_FULL_POSTING";

let stack: PipelineStack | undefined;
let target: StackJob;
const s = (): PipelineStack => { if (!stack) throw new Error("not initialised"); return stack; };
const q = async <T extends Record<string, unknown> = Record<string, any>>(sql: string, params: unknown[] = []) =>
  (await s().db.query(sql, params)).rows as T[];

async function run(taskTypes: readonly string[]) {
  await runPipelineStageTaskWorker(s().db, {
    context: s().ctx, seed: false, includeTestFixtures: true, reconcileStalePending: false, heartbeatSeconds: 0,
    minTimeToStartTaskMs: 0, maxTasks: 30, taskTypes: [...taskTypes] as never, jobVersionIds: [target.jobVersionId],
  });
  await s().publishEmbeddings();
}

let rows = 0;
interface TaskOptions { taskType?: string; status?: string; blockedOn?: string | null; repairAction?: string | null; payload?: Record<string, string> }
async function insertTask(options: TaskOptions = {}): Promise<string> {
  rows += 1;
  const status = options.status ?? "BLOCKED_DEPENDENCY";
  const found = await q<{ id: string }>(
    `INSERT INTO pipeline_tasks (workspace_id, task_type, task_key, payload, status, blocked_on, repair_action)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7) RETURNING id::text AS id`,
    [s().ctx.workspaceId, options.taskType ?? "ROUTE_LANE", `synthetic-lane-wait-${rows}`,
      JSON.stringify(options.payload ?? { canonical_job_id: target.canonicalJobId, job_version_id: target.jobVersionId }),
      status, "blockedOn" in options ? options.blockedOn : "JOB_CONTENT", "repairAction" in options ? options.repairAction : FETCH_OR_PROVIDE],
  );
  return found[0]!.id;
}
const clear = () => s().db.query(`DELETE FROM pipeline_tasks WHERE task_key LIKE 'synthetic-lane-wait-%'`);
const setState = (state: string) =>
  s().db.query(`UPDATE canonical_jobs SET processing_state = $2, processing_status = $2 WHERE id = $1`, [target.canonicalJobId, state]);
const check = () => blockedTasksOnDecidedJobs(s().db, s().ctx.workspaceId);

describe.skipIf(skipReal)("lane_routing_waiting_on_content (real PostgreSQL)", () => {
  let originalState: string;
  beforeAll(async () => {
    stack = await openPipelineStack(databaseUrl, "lane_wait");
    target = await s().seedRoutableJob("lane-wait");
    await s().publishEmbeddings();
    await enqueuePipelineTask(
      { taskType: "ROUTE_LANE", taskKey: `ROUTE_LANE:${target.jobVersionId}:first`, payload: { canonical_job_id: target.canonicalJobId, job_version_id: target.jobVersionId } },
      s().db, { context: s().ctx },
    );
    await run(["ROUTE_LANE"]);
    await run(["MATCH_PROFILE_EVIDENCE"]);
    await run(["DECIDE_RECOMMENDATION"]);
    // Earlier tests leave jobs behind; as fixtures they are outside the check.
    await s().db.query(`UPDATE canonical_jobs SET is_test_fixture = (id <> $1)`, [target.canonicalJobId]);
    originalState = (await q<{ state: string }>(`SELECT COALESCE(processing_state, processing_status) AS state FROM canonical_jobs WHERE id = $1`, [target.canonicalJobId]))[0]!.state;
    expect((await check()).total).toBe(0);
  }, 600_000);

  afterAll(async () => { await stack?.close(); });

  const expectReported = async (id: string) => {
    const result = await check();
    expect(result.total).toBe(0);
    expect(result.sample).not.toContain(id);
    expect(result.reportedNotCounted).toEqual({ ai_score_cutoff_wait: 0, [KEY]: 1 });
    expect(result.reportedNotCountedSample?.[KEY]).toEqual([id]);
  };
  const expectCounted = async (id: string) => {
    const result = await check();
    expect(result.sample).toContain(id);
    expect(result.total).toBe(1);
    expect(result.reportedNotCounted?.[KEY]).toBe(0);
  };

  it("a task meeting every condition is reported, not counted, and the summary shows the count and ids", async () => {
    const id = await insertTask();
    await expectReported(id);
    const described = describeZeroCheck(await check());
    expect(described.status).toBe("OK");
    expect(described.line).toContain(`${KEY}=1 (first ids: ${id.slice(0, 8)})`);
    // The whole post phase: the check adds no failure.
    const all = await runZeroChecks(s().db, s().ctx.workspaceId);
    expect(all.find((c) => c.name === "blocked_task_on_decided_job")?.total).toBe(0);
    await clear();
  });

  it("flipping one condition at a time makes the task counted", async () => {
    const variants: Array<[string, TaskOptions]> = [
      ["other task type", { taskType: "MATCH_PROFILE_EVIDENCE" }],
      ["other blocked_on", { blockedOn: "PROFILE_VERSION_ACTIVE" }],
      ["other repair_action", { repairAction: "SOMETHING_ELSE" }],
      ["no repair_action", { repairAction: null }],
    ];
    for (const [label, options] of variants) {
      const id = await insertTask(options);
      await expectCounted(id).catch((error) => { throw new Error(`${label}: ${String(error)}`); });
      await clear();
    }
    // Other status: a task that is not blocked is not in the check at all (not counted, not on the line either).
    const pending = await insertTask({ status: "PENDING" });
    const result = await check();
    expect([result.total, result.reportedNotCounted?.[KEY]]).toEqual([0, 0]);
    expect(result.sample).not.toContain(pending);
    await clear();
  });

  it("a job that is MANUALLY_REMOVED or HARD_REJECTED keeps the task counted", async () => {
    for (const state of ["MANUALLY_REMOVED", "HARD_REJECTED"]) {
      await setState(state);
      const id = await insertTask();
      await expectCounted(id).catch((error) => { throw new Error(`${state}: ${String(error)}`); });
      await clear();
    }
    await setState(originalState);
    await expectReported(await insertTask());
    await clear();
  });

  it("a FETCH_JOB_CONTENT task of any status for the job, found by any key, makes the task counted", async () => {
    const [observation] = await q<{ id: string }>(`SELECT id::text AS id FROM raw_job_observations WHERE job_version_id = $1 LIMIT 1`, [target.jobVersionId]);
    const [older] = await q<{ id: string }>(
      `INSERT INTO job_versions (workspace_id, canonical_job_id, version_number, content_hash, description_text)
       VALUES ($1, $2, 0, 'synthetic-older-lane-wait', 'Synthetic earlier posting.') RETURNING id::text AS id`,
      [s().ctx.workspaceId, target.canonicalJobId],
    );
    const keys: Array<[string, Record<string, string>]> = [
      ["canonical_job_id", { canonical_job_id: target.canonicalJobId }],
      ["current job_version_id", { job_version_id: target.jobVersionId }],
      ["another version of the job", { job_version_id: older!.id }],
      ["observation_id", { observation_id: observation!.id }],
    ];
    for (const status of ["PENDING", "COMPLETED", "DEAD_LETTER"]) {
      for (const [label, payload] of keys) {
        const route = await insertTask();
        await expectReported(route);
        await insertTask({ taskType: "FETCH_JOB_CONTENT", status, blockedOn: null, repairAction: null, payload });
        const result = await check();
        expect([label, status, result.sample.includes(route), result.reportedNotCounted?.[KEY]]).toEqual([label, status, true, 0]);
        await clear();
      }
    }
    // A fetch task of another job does not count against the line.
    const other = await s().seedRoutableJob("lane-wait-other");
    const route = await insertTask();
    await insertTask({ taskType: "FETCH_JOB_CONTENT", status: "PENDING", blockedOn: null, repairAction: null, payload: { canonical_job_id: other.canonicalJobId } });
    await expectReported(route);
    await clear();
  });

  it("every other blocked task stays counted as before, next to a task on the line", async () => {
    const line = await insertTask();
    const other = await insertTask({ taskType: "DECIDE_RECOMMENDATION", blockedOn: "PROFILE_VERSION_ACTIVE", repairAction: null });
    const result = await check();
    expect(result.sample).toEqual([other]);
    expect(result.total).toBe(1);
    expect(result.reportedNotCountedSample?.[KEY]).toEqual([line]);
    const described = describeZeroCheck(result);
    expect(described.status).toBe("FAILED");
    expect(described.line).toContain(`${KEY}=1`);
    await clear();
  });
});
