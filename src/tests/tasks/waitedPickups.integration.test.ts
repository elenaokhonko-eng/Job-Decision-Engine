/**
 * A pickup that only waits for a dependency uses no attempt (owner, 6 Dec).
 *
 * Real PostgreSQL (the CI database; skipped elsewhere): the claim, the dependency block, the failure and the production
 * run's attempts-left read run their real SQL. The wake-up of a waiting task is the unblock step's UPDATE to PENDING,
 * done here directly.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import pg from "pg";
import { runMigrations } from "../../db/migrate.js";
import { isLocalPostgresConnectionString, pgConnectionConfig } from "../../db/pgSsl.js";
import { blockPipelineTask, claimPipelineTasks, failPipelineTask } from "../../tasks/pipelineTasks.js";
import { selectOpenTasksWithFewAttemptsLeft } from "../../platform/persistence/decision/index.js";
import type { WorkspaceContext } from "../../workspace/context.js";

const DB_URL = process.env.DATABASE_URL || "";
const skipReal = !DB_URL || !isLocalPostgresConnectionString(DB_URL);

const TASK_ID = "5a17ed00-0000-4000-8000-000000000001";
const TASK_TYPE = "MATCH_PROFILE_EVIDENCE";
const VERSION_SCOPE = "5a17ed00-0000-4000-8000-0000000000f1";
const MAX_ATTEMPTS = 8;

describe.skipIf(skipReal)("pickups that only wait use no attempt (PostgreSQL)", () => {
  let pool: pg.Pool;
  let context: WorkspaceContext;

  const task = async () =>
    (await pool.query(`SELECT status, attempt_count, available_at <= NOW() AS due FROM pipeline_tasks WHERE id = $1`, [TASK_ID])).rows[0];

  const claimOne = async () => {
    const claimed = await claimPipelineTasks({ taskType: TASK_TYPE, limit: 1, leaseSeconds: 300, jobVersionIds: [VERSION_SCOPE] }, pool, { context });
    expect(claimed).toHaveLength(1);
    expect(claimed[0]!.taskId).toBe(TASK_ID);
    return claimed[0]!;
  };

  /** The unblock step's wake-up: the waiting task becomes PENDING and due. */
  const wake = () => pool.query(`UPDATE pipeline_tasks SET status = 'PENDING', available_at = NOW(), updated_at = NOW() WHERE id = $1`, [TASK_ID]);
  /** A failed attempt's retry becomes due at once, so the next claim can follow. */
  const due = () => pool.query(`UPDATE pipeline_tasks SET available_at = NOW() WHERE id = $1`, [TASK_ID]);

  const waitOnce = async () => {
    const claimed = await claimOne();
    await blockPipelineTask(claimed, { blockedOn: "JOB_CONTENT", reason: "DESCRIPTION_CONTENT_INCOMPLETE: test", repairAction: "wait for content" }, pool, { context });
    expect((await task()).status).toBe("BLOCKED_DEPENDENCY");
    await wake();
  };

  beforeAll(async () => {
    pool = new pg.Pool(pgConnectionConfig(DB_URL));
    await runMigrations(pool);
    const { rows } = await pool.query(
      `SELECT w.id AS workspace_id, u.id AS user_id
         FROM workspaces w
         JOIN workspace_memberships m ON m.workspace_id = w.id AND m.status = 'ACTIVE'
         JOIN workspace_users u ON u.id = m.user_id
        WHERE w.workspace_key = 'default' AND u.user_key = 'local_user'
        LIMIT 1`,
    );
    context = { workspaceId: rows[0].workspace_id, workspaceKey: "default", userId: rows[0].user_id, userKey: "local_user", role: "OWNER" };
  });

  beforeEach(async () => {
    await pool.query(`DELETE FROM pipeline_task_attempts WHERE task_id = $1`, [TASK_ID]);
    await pool.query(`DELETE FROM pipeline_tasks WHERE id = $1`, [TASK_ID]);
    await pool.query(
      `INSERT INTO pipeline_tasks (id, workspace_id, task_type, task_key, payload, status, available_at, max_attempts)
       VALUES ($1, $2, $3, 'integration:waited-pickups', jsonb_build_object('job_version_id', $4::text), 'PENDING', NOW(), $5)`,
      [TASK_ID, context.workspaceId, TASK_TYPE, VERSION_SCOPE, MAX_ATTEMPTS],
    );
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM pipeline_task_attempts WHERE task_id = $1`, [TASK_ID]);
    await pool.query(`DELETE FROM pipeline_tasks WHERE id = $1`, [TASK_ID]);
    await pool.end();
  });

  it("a task that waited 10 times and then fails once goes to retry, not dead letter, with the first retry's delay", async () => {
    for (let wait = 0; wait < 10; wait += 1) await waitOnce();
    const claimed = await claimOne();
    expect(claimed.attemptNumber).toBe(11);
    expect(claimed.waitedAttempts).toBe(10);

    await failPipelineTask(claimed, "a real failure", pool, { context });

    const after = await task();
    expect(after.status).toBe("RETRY_WAIT");
    expect(after.attempt_count).toBe(11);
    // The first counted attempt retries at once: the waits added no backoff.
    expect(after.due).toBe(true);
    // The history keeps every pickup: 10 waits and one failure.
    const history = await pool.query(
      `SELECT status, COUNT(*)::int AS n FROM pipeline_task_attempts WHERE task_id = $1 GROUP BY status ORDER BY status`,
      [TASK_ID],
    );
    expect(history.rows).toEqual([{ status: "BLOCKED", n: 10 }, { status: "FAILED", n: 1 }]);
    // The plan's warning counts only the one real attempt: 7 left, not -3.
    const low = await selectOpenTasksWithFewAttemptsLeft(pool, context.workspaceId, [TASK_TYPE], 3);
    expect(low.filter((row) => row.task_id === TASK_ID)).toEqual([]);
  });

  it("real failures still dead-letter at the limit, waits in between or not", async () => {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      if (attempt % 2 === 0) await waitOnce();
      const claimed = await claimOne();
      await failPipelineTask(claimed, `real failure ${attempt}`, pool, { context });
      const after = await task();
      expect(after.status).toBe(attempt < MAX_ATTEMPTS ? "RETRY_WAIT" : "DEAD_LETTER");
      if (attempt < MAX_ATTEMPTS) await due();
    }
    const failures = await pool.query(
      `SELECT COUNT(*)::int AS n FROM pipeline_task_attempts WHERE task_id = $1 AND status = 'FAILED'`,
      [TASK_ID],
    );
    expect(failures.rows[0].n).toBe(MAX_ATTEMPTS);
  });

  it("waits from before an attempt_count reset do not count after it: real failures dead-letter at the limit", async () => {
    for (let wait = 0; wait < 5; wait += 1) await waitOnce();
    // A reopen resets attempt_count and leaves the attempt rows (as reopenUnstampedDeciderReassessments does).
    await pool.query(`UPDATE pipeline_tasks SET status = 'PENDING', attempt_count = 0, available_at = NOW() WHERE id = $1`, [TASK_ID]);
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      const claimed = await claimOne();
      expect(claimed.waitedAttempts).toBe(0);
      await failPipelineTask(claimed, `real failure ${attempt}`, pool, { context });
      expect((await task()).status).toBe(attempt < MAX_ATTEMPTS ? "RETRY_WAIT" : "DEAD_LETTER");
      if (attempt < MAX_ATTEMPTS) await due();
    }
  });

  it("the plan's warning still lists a task with fewer than 3 real attempts left", async () => {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS - 2; attempt += 1) {
      const claimed = await claimOne();
      await failPipelineTask(claimed, `real failure ${attempt}`, pool, { context });
      await due();
    }
    await waitOnce();
    const low = await selectOpenTasksWithFewAttemptsLeft(pool, context.workspaceId, [TASK_TYPE], 3);
    const row = low.find((candidate) => candidate.task_id === TASK_ID);
    expect(row).toMatchObject({ attempt_count: MAX_ATTEMPTS - 1, waited_attempts: 1 });
  });
});
