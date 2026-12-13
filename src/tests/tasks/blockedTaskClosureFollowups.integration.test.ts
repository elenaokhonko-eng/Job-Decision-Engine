import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { isLocalPostgresConnectionString, pgConnectionConfig } from "../../db/pgSsl.js";
import { isRoutableWorkabilityVerification, routableWorkabilityVerificationSql } from "../../pipeline/verificationRouting.js";
import { selectObservationSourceUrls } from "../../platform/persistence/sourcing/index.js";
import {
  LOCK_TIMEOUT,
  applyBlockedTaskClosure,
  planBlockedTaskClosure,
  simulateBlockedTaskClosure,
} from "../../tasks/blockedTaskClosure.js";
import { blockedTasksOnDecidedJobs, runZeroChecks } from "../../tasks/integrityZeroChecks.js";
import { enqueuePipelineTask } from "../../tasks/pipelineTasks.js";
import { runPipelineStageTaskWorker, seedRecoverablePipelineTasks } from "../../tasks/stageTaskWorker.js";
import { openAiWorkForSuite } from "../fixtures/aiWorkSwitch.js";
import { openPipelineStack, type PipelineStack, type StackJob } from "../fixtures/pipelineStackFixture.js";

// Follow-ups of PR #341 and #348 on the blocked task closure, against real PostgreSQL with synthetic jobs only:
//   1. the SQL routing predicate (verificationRouting.ts) end to end: the SQL text, its TypeScript twin and the real ROUTE_LANE seed agree;
//   2. a worker that acts on a task while the closure runs, over two real connections;
//   3. close_stale_blocked_tasks refuses the tasks of the named line lane_routing_waiting_on_content (#348).
const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "";
const skipReal = !databaseUrl || !isLocalPostgresConnectionString(databaseUrl);
if (process.env.REQUIRE_POSTGRES_INTEGRATION === "true" && skipReal) {
  throw new Error("CI must run the blocked task closure follow-up tests against its PostgreSQL service.");
}

openAiWorkForSuite();

let stack: PipelineStack | undefined;
const s = (): PipelineStack => { if (!stack) throw new Error("not initialised"); return stack; };
const query = async <T extends Record<string, unknown> = Record<string, any>>(sql: string, params: unknown[] = []) =>
  (await s().db.query(sql, params)).rows as T[];

async function run(target: StackJob, taskTypes: readonly string[]) {
  await runPipelineStageTaskWorker(s().db, {
    context: s().ctx, seed: false, includeTestFixtures: true, reconcileStalePending: false, heartbeatSeconds: 0,
    minTimeToStartTaskMs: 0, maxTasks: 30, taskTypes: [...taskTypes] as never, jobVersionIds: [target.jobVersionId],
  });
  await s().publishEmbeddings();
}

/** A job taken through routing, matching and decision by the real worker. */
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

/** A task moved to BLOCKED_DEPENDENCY as the worker leaves one. */
async function blockedTask(
  taskType: string,
  key: string,
  payload: Record<string, string>,
  options: { repairAction?: string | null } = {},
): Promise<string> {
  const queued = await enqueuePipelineTask({ taskType, taskKey: key, payload }, s().db, { context: s().ctx });
  expect(queued.inserted).toBe(true);
  await query(
    `UPDATE pipeline_tasks SET status = 'BLOCKED_DEPENDENCY', blocked_on = 'JOB_CONTENT', blocked_reason = 'waiting', last_error = 'earlier attempt failed',
            attempt_count = 2, repair_action = $2 WHERE id = $1`,
    [queued.taskId, options.repairAction ?? null],
  );
  return queued.taskId;
}

async function olderVersion(target: StackJob): Promise<string> {
  const rows = await query<{ id: string }>(
    `INSERT INTO job_versions (workspace_id, canonical_job_id, version_number, content_hash, description_text)
     VALUES ($1, $2, 0, $3, 'Synthetic earlier posting.') RETURNING id::text AS id`,
    [s().ctx.workspaceId, target.canonicalJobId, `older-${target.jobVersionId}`],
  );
  return rows[0]!.id;
}

const statusOf = async (id: string) => (await query<{ status: string }>(`SELECT status FROM pipeline_tasks WHERE id = $1`, [id]))[0]!.status;
const payloadOf = (job: StackJob, versionId = job.jobVersionId) => ({ canonical_job_id: job.canonicalJobId, job_version_id: versionId });
/** Only the given jobs are in the post-drain checks; the others are fixtures. */
const onlyThese = (jobs: readonly StackJob[]) =>
  query(`UPDATE canonical_jobs SET is_test_fixture = NOT (id = ANY($1::uuid[]))`, [jobs.map((job) => job.canonicalJobId)]);

describe.skipIf(skipReal)("blocked task closure follow-ups (PostgreSQL)", { timeout: 240_000 }, () => {
  beforeAll(async () => {
    stack = await openPipelineStack(databaseUrl, "close_followups");
  }, 600_000);
  afterAll(async () => { await stack?.close(); });

  it("the routing predicate: its SQL, its TypeScript twin and the real ROUTE_LANE seed select the same gate outcomes", async () => {
    const target = await s().seedRoutableJob("routing-predicate");
    await s().publishEmbeddings();
    await onlyThese([target]);
    const cases: Array<{ label: string; gate: string; reason: string | null; routable: boolean }> = [
      { label: "unknown work mode", gate: "NEEDS_VERIFICATION", reason: "GATE_UNKNOWN_WORK_MODE", routable: true },
      { label: "two open facts, spaces around the comma", gate: "NEEDS_VERIFICATION", reason: "NEEDS_VERIFICATION_OFFICE_DAYS , NEEDS_VERIFICATION_TRAVEL", routable: true },
      { label: "a generic code next to an open fact", gate: "NEEDS_VERIFICATION", reason: "NEEDS_VERIFICATION,GATE_UNKNOWN_WORK_MODE", routable: true },
      { label: "hiring territory", gate: "NEEDS_VERIFICATION", reason: "NEEDS_VERIFICATION_HIRING_TERRITORY", routable: true },
      { label: "the generic code alone names no open fact", gate: "NEEDS_VERIFICATION", reason: "NEEDS_VERIFICATION", routable: false },
      { label: "an open fact next to a code that is not allowed", gate: "NEEDS_VERIFICATION", reason: "GATE_UNKNOWN_WORK_MODE,SOMETHING_ELSE", routable: false },
      { label: "empty reason", gate: "NEEDS_VERIFICATION", reason: "", routable: false },
      { label: "no reason", gate: "NEEDS_VERIFICATION", reason: null, routable: false },
      { label: "a routable reason on a job that passed", gate: "PASS", reason: "GATE_UNKNOWN_WORK_MODE", routable: false },
      { label: "a routable reason on a hard reject", gate: "HARD_REJECT", reason: "GATE_UNKNOWN_WORK_MODE", routable: false },
    ];
    const client = s().db;
    const seeded = async (gate: string, reason: string | null) => {
      await client.query("BEGIN");
      try {
        await client.query(
          `UPDATE canonical_jobs SET processing_state = 'NEEDS_VERIFICATION', processing_status = 'NEEDS_VERIFICATION', gate_decision = $2, rejection_reason = $3 WHERE id = $1`,
          [target.canonicalJobId, gate, reason],
        );
        await seedRecoverablePipelineTasks(client as never, {
          context: s().ctx, includeRoutingDeferred: true, taskTypes: ["ROUTE_LANE"], jobVersionIds: [target.jobVersionId],
        });
        const queued = await client.query(
          `SELECT id FROM pipeline_tasks WHERE task_type = 'ROUTE_LANE' AND payload->>'job_version_id' = $1 AND status = 'PENDING'`,
          [target.jobVersionId],
        );
        return queued.rows.length;
      } finally {
        await client.query("ROLLBACK");
      }
    };

    // Control: the seed does queue routing for the same job while it is plainly PREQUALIFIED, so "0" below means "refused by the predicate".
    await client.query("BEGIN");
    try {
      await client.query(`UPDATE canonical_jobs SET processing_state = 'PREQUALIFIED', processing_status = 'PREQUALIFIED', gate_decision = 'PASS' WHERE id = $1`, [target.canonicalJobId]);
      await seedRecoverablePipelineTasks(client as never, { context: s().ctx, includeRoutingDeferred: true, taskTypes: ["ROUTE_LANE"], jobVersionIds: [target.jobVersionId] });
      const control = await client.query(
        `SELECT id FROM pipeline_tasks WHERE task_type = 'ROUTE_LANE' AND payload->>'job_version_id' = $1 AND status = 'PENDING'`, [target.jobVersionId],
      );
      expect(control.rows).toHaveLength(1);
    } finally {
      await client.query("ROLLBACK");
    }

    for (const { label, gate, reason, routable } of cases) {
      await query(`UPDATE canonical_jobs SET gate_decision = $2, rejection_reason = $3 WHERE id = $1`, [target.canonicalJobId, gate, reason]);
      const [sql] = await query<{ routable: boolean | null }>(
        `SELECT ${routableWorkabilityVerificationSql("c")} AS routable FROM canonical_jobs c WHERE c.id = $1`, [target.canonicalJobId],
      );
      const codes = reason === null ? null : reason.split(",");
      expect([label, "sql", sql!.routable === true]).toEqual([label, "sql", routable]);
      expect([label, "typescript", isRoutableWorkabilityVerification(gate, codes)]).toEqual([label, "typescript", routable]);
      expect([label, "seed", await seeded(gate, reason)]).toEqual([label, "seed", routable ? 1 : 0]);
    }
  });

  /** A second real connection on the same schema: the worker. */
  async function workerConnection(): Promise<pg.Client> {
    const worker = new pg.Client(pgConnectionConfig(databaseUrl));
    await worker.connect();
    await worker.query(`SET search_path TO ${s().schemaName}, public`);
    return worker;
  }

  /** A decided job with one closable task (blocked on a version the job replaced) and a second closable task of another job. */
  async function twoClosableTasks(key: string): Promise<{ woken: string; kept: string; jobs: StackJob[] }> {
    const wokenJob = await decidedJob(`${key}-woken`);
    const keptJob = await decidedJob(`${key}-kept`);
    const woken = await blockedTask("ROUTE_LANE", `${key}-woken`, payloadOf(wokenJob, await olderVersion(wokenJob)));
    const kept = await blockedTask("ROUTE_LANE", `${key}-kept`, payloadOf(keptJob, await olderVersion(keptJob)));
    await onlyThese([wokenJob, keptJob]);
    expect((await planBlockedTaskClosure(s().db, s().ctx.workspaceId, { maxTasks: 100, readSourceUrls: selectObservationSourceUrls })).selected.map((task) => task.taskId).sort())
      .toEqual([woken, kept].sort());
    return { woken, kept, jobs: [wokenJob, keptJob] };
  }

  async function waitUntilWaitingOnALock(pid: number): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const waiting = await new Promise<boolean>((resolve, reject) => {
        void (async () => {
          const probe = await workerConnection();
          try {
            const found = await probe.query(`SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'`, [pid]);
            resolve(found.rows.length > 0);
          } catch (error) { reject(error); } finally { await probe.end(); }
        })();
      });
      if (waiting) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("the closure never waited on the worker's row lock");
  }

  it("a worker holding a task while the closure runs makes the run fail on the lock timeout and nothing is closed", async () => {
    const { woken, kept } = await twoClosableTasks("held");
    const worker = await workerConnection();
    const client = s().db;
    try {
      // The worker's transaction wakes one task and has not committed yet: it holds the row lock.
      await worker.query("BEGIN");
      await worker.query(`UPDATE pipeline_tasks SET status = 'PENDING', blocked_on = NULL WHERE id = $1`, [woken]);

      await client.query("BEGIN");
      let failure: { code?: string } | undefined;
      try {
        await applyBlockedTaskClosure(client, s().ctx.workspaceId, { readSourceUrls: selectObservationSourceUrls });
      } catch (error) {
        failure = error as { code?: string };
      } finally {
        await client.query("ROLLBACK");
      }
      expect(LOCK_TIMEOUT).toBe("5s");
      // 55P03 is lock_not_available: the run failed fast instead of queueing behind the worker, and it is not a career decision.
      expect(failure?.code).toBe("55P03");
      expect(await statusOf(kept)).toBe("BLOCKED_DEPENDENCY");
    } finally {
      await worker.query("COMMIT");
      await worker.end();
    }
    expect(await statusOf(woken)).toBe("PENDING");
    expect(await statusOf(kept)).toBe("BLOCKED_DEPENDENCY");
    expect((await query(`SELECT 1 FROM pipeline_tasks WHERE repair_action = 'SUPERSEDED_BY_REPLACED_VERSION'`))).toHaveLength(0);
  });

  it("a worker that commits while the closure waits on its row: the task it woke is skipped and kept, the other is closed", async () => {
    const { woken, kept } = await twoClosableTasks("commit");
    const worker = await workerConnection();
    const client = s().db;
    const [{ pid }] = await query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`) as [{ pid: number }];
    try {
      await worker.query("BEGIN");
      await worker.query(`UPDATE pipeline_tasks SET status = 'PENDING', blocked_on = NULL WHERE id = $1`, [woken]);

      await client.query("BEGIN");
      const closing = simulateBlockedTaskClosure(client, s().ctx.workspaceId, { readSourceUrls: selectObservationSourceUrls });
      // Deterministic hand-off: the worker commits only once the closure is blocked on the worker's lock (well inside the lock timeout).
      await waitUntilWaitingOnALock(pid);
      await worker.query("COMMIT");
      const result = await closing;
      await client.query("ROLLBACK");

      expect(result.closedTaskIds).toEqual([kept]);
      expect(result.skippedTaskIds).toEqual([woken]);
      expect(result.risenChecks).toEqual([]);
    } finally {
      await worker.end().catch(() => undefined);
    }
    // The dry run is rolled back and the worker's commit stands: the woken task is still PENDING and was never closed.
    expect(await statusOf(woken)).toBe("PENDING");
    expect(await statusOf(kept)).toBe("BLOCKED_DEPENDENCY");
  });

  /** A decided job the router's policy replay selects again (UNMATCHED / POLICY_NO_MATCH) with a ROUTE_LANE task on the named line. */
  async function laneWaitingJob(key: string, staleLaneDecision: boolean): Promise<{ job: StackJob; task: string }> {
    const job = await decidedJob(key);
    await query(
      `UPDATE canonical_jobs SET processing_state = 'UNMATCHED', processing_status = 'UNMATCHED', routing_disposition = 'POLICY_NO_MATCH' WHERE id = $1`,
      [job.canonicalJobId],
    );
    if (staleLaneDecision) {
      // The latest lane decision was made under an older router rule: once its task is closed the stale-stage check counts it.
      const [current] = await query<{ id: string }>(`SELECT latest_lane_decision_id::text AS id FROM canonical_jobs WHERE id = $1`, [job.canonicalJobId]);
      const [old] = await query<{ id: string }>(
        `INSERT INTO lane_decisions (workspace_id, canonical_job_id, job_version_id, decision_hash, schema_version, model_version, lane_snapshot, decision_json)
         SELECT workspace_id, canonical_job_id, job_version_id, 'old-' || gen_random_uuid()::text, schema_version, 'old-rule-0', lane_snapshot, decision_json
           FROM lane_decisions WHERE id = $1 RETURNING id::text AS id`,
        [current!.id],
      );
      await query(`UPDATE canonical_jobs SET latest_lane_decision_id = $2 WHERE id = $1`, [job.canonicalJobId, old!.id]);
    }
    // Blocked on the posting content with no fetch task of any status for the job: the conditions of lane_routing_waiting_on_content.
    const task = await blockedTask("ROUTE_LANE", `lane-wait-${key}`, payloadOf(job), { repairAction: "FETCH_OR_PROVIDE_FULL_POSTING" });
    return { job, task };
  }

  it.each([
    { label: "its lane decision is stale", stale: true, reason: "CLOSURE_WOULD_RAISE_CHECK" },
    { label: "its lane decision is current", stale: false, reason: "SEED_WOULD_REOPEN" },
  ])("close_stale_blocked_tasks refuses a lane_routing_waiting_on_content task when $label ($reason)", async ({ stale, reason }) => {
    const { job, task } = await laneWaitingJob(`lanewait-${reason.toLowerCase()}`, stale);
    await onlyThese([job]);
    const workspaceId = s().ctx.workspaceId;

    // The check reports the task on its named line and does not count it.
    const check = await blockedTasksOnDecidedJobs(s().db, workspaceId);
    expect(check.total).toBe(0);
    expect(check.reportedNotCountedSample?.lane_routing_waiting_on_content).toEqual([task]);
    // The plan alone still lists it as closable (cosmetic); the run is what refuses it.
    const plan = await planBlockedTaskClosure(s().db, workspaceId, { maxTasks: 100, readSourceUrls: selectObservationSourceUrls });
    expect(plan.selected.map((entry) => entry.taskId)).toEqual([task]);
    const before = (await runZeroChecks(s().db, workspaceId)).map((entry) => [entry.name, entry.total]);

    const client = s().db;
    await client.query("BEGIN");
    try {
      const result = await simulateBlockedTaskClosure(client, workspaceId, { readSourceUrls: selectObservationSourceUrls });
      expect(result.excluded.map((entry) => [entry.task.taskId, entry.reason])).toEqual([[task, reason]]);
      if (stale) expect(result.excluded[0]!.checks).toEqual(["stage_result_older_than_rule_version"]);
      else expect(result.excluded[0]!.seeds).toEqual(["ROUTE_LANE"]);
      expect(result.closedTaskIds).toEqual([]);
      expect(result.risenChecks).toEqual([]);
      expect(result.reselectedTaskIds).toEqual([]);
    } finally {
      await client.query("ROLLBACK");
    }

    // The apply path closes nothing either: it neither closes the task nor refuses (the task was left out up front).
    await client.query("BEGIN");
    try {
      const applied = await applyBlockedTaskClosure(client, workspaceId, { readSourceUrls: selectObservationSourceUrls });
      expect(applied.closedTaskIds).toEqual([]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
    expect(await statusOf(task)).toBe("BLOCKED_DEPENDENCY");
    expect((await runZeroChecks(s().db, workspaceId)).map((entry) => [entry.name, entry.total])).toEqual(before);
    expect((await blockedTasksOnDecidedJobs(s().db, workspaceId)).reportedNotCountedSample?.lane_routing_waiting_on_content).toEqual([task]);
    await query(`DELETE FROM pipeline_tasks WHERE id = $1`, [task]);
  });
});
