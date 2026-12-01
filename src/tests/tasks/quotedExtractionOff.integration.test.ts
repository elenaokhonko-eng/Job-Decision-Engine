import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { isLocalPostgresConnectionString } from "../../db/pgSsl.js";
import { runPipelineStageTaskWorker, seedRecoverablePipelineTasks } from "../../tasks/stageTaskWorker.js";
import { DEFAULT_WORKER_TASK_TYPES } from "../../tasks/workerTaskTypeGuard.js";
import { openPipelineStack, type PipelineStack, type StackJob } from "../fixtures/pipelineStackFixture.js";

// What the workflows do with quoted extraction switched off: the worker runs every task type except
// EXTRACT_QUOTED_REQUIREMENTS. Real PostgreSQL, synthetic jobs only, no model provider.
const databaseUrl = process.env.DATABASE_URL || "";
const skipReal = !databaseUrl || !isLocalPostgresConnectionString(databaseUrl);

if (process.env.REQUIRE_POSTGRES_INTEGRATION === "true" && skipReal) {
  throw new Error("CI must run the quoted-extraction switch test against its PostgreSQL service.");
}

describe.skipIf(skipReal)("quoted extraction switched off", () => {
  let stack: PipelineStack | undefined;
  let jobs: StackJob[] = [];
  const s = () => stack!;
  const ids = () => jobs.map((job) => job.jobVersionId);

  const states = async () => (await s().db.query<{ state: string }>(
    `SELECT COALESCE(processing_state, processing_status) AS state FROM canonical_jobs WHERE id = ANY($1::uuid[])`,
    [jobs.map((job) => job.canonicalJobId)],
  )).rows.map((row) => row.state);
  const quotedTaskJobs = async () => (await s().db.query<{ job_version_id: string }>(
    `SELECT payload->>'job_version_id' AS job_version_id FROM pipeline_tasks
      WHERE workspace_id = $1 AND task_type = 'EXTRACT_QUOTED_REQUIREMENTS'`,
    [s().ctx.workspaceId],
  )).rows.map((row) => row.job_version_id);
  const seedQuoted = () => seedRecoverablePipelineTasks(s().db, {
    context: s().ctx, taskTypes: ["EXTRACT_QUOTED_REQUIREMENTS"], includeTestFixtures: true, jobVersionIds: ids(),
  });

  beforeAll(async () => {
    stack = await openPipelineStack(databaseUrl, "quoted_off");
    jobs = [await s().seedRoutableJob("one"), await s().seedRoutableJob("two")];
    await s().publishEmbeddings();
    for (let pass = 0; pass < 3; pass += 1) {
      await runPipelineStageTaskWorker(s().db, {
        context: s().ctx, seed: true, includeTestFixtures: true, reconcileStalePending: false, heartbeatSeconds: 0,
        minTimeToStartTaskMs: 0, maxTasks: 60, taskTypes: [...DEFAULT_WORKER_TASK_TYPES] as never, jobVersionIds: ids(),
      });
      await s().publishEmbeddings();
    }
  }, 180_000);

  afterAll(async () => {
    await stack?.close();
  });

  it("creates no quoted task and still takes every job past matching, with nothing failed or retrying", async () => {
    expect(await quotedTaskJobs()).toEqual([]);
    const after = await states();
    expect(after).toHaveLength(2);
    for (const state of after) {
      expect(["MATCHED", "QUEUED_FOR_AI", "EVALUATING", "AI_EVALUATED", "EVALUATED"]).toContain(state);
    }
    const { rows } = await s().db.query(
      `SELECT task_type, status FROM pipeline_tasks WHERE workspace_id = $1 AND status IN ('RETRY_WAIT', 'DEAD_LETTER')`,
      [s().ctx.workspaceId],
    );
    expect(rows).toEqual([]);
  });

  it("when turned on later, queues only jobs still waiting to be routed, not jobs already matched", async () => {
    await seedQuoted();
    expect(await quotedTaskJobs()).toEqual([]);

    await s().db.query(
      `UPDATE canonical_jobs SET processing_state = 'ROUTING_DEFERRED', processing_status = 'ROUTING_DEFERRED' WHERE id = $1`,
      [jobs[1]!.canonicalJobId],
    );
    await seedQuoted();
    expect(await quotedTaskJobs()).toEqual([jobs[1]!.jobVersionId]);
  });
});
