import crypto from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { DRY_RUN_FIRST_LINE, runClosureCommand } from "../../app/staleBlockedTaskClosure/run.js";
import { isLocalPostgresConnectionString } from "../../db/pgSsl.js";
import { routableWorkabilityVerificationSql } from "../../pipeline/verificationRouting.js";
import { selectObservationSourceUrls } from "../../platform/persistence/sourcing/index.js";
import {
  isAllowedInDryRun,
  CLOSURE_REPAIR_ACTION,
  ClosureRegressionError,
  applyBlockedTaskClosure,
  guardDryRun,
  simulateBlockedTaskClosure,
  planBlockedTaskClosure,
} from "../../tasks/blockedTaskClosure.js";
import { findTasksCompletedWithoutResult } from "../../tasks/completedWithoutResult.js";
import { blockedTasksOnDecidedJobs, listBlockedTasksOnDecidedJobs, runZeroChecks } from "../../tasks/integrityZeroChecks.js";
import { enqueuePipelineTask } from "../../tasks/pipelineTasks.js";
import { runPipelineStageTaskWorker, seedRecoverablePipelineTasks } from "../../tasks/stageTaskWorker.js";
import { openAiWorkForSuite } from "../fixtures/aiWorkSwitch.js";
import { openPipelineStack, type PipelineStack, type StackJob } from "../fixtures/pipelineStackFixture.js";

// The recorded closure of the blocked tasks the decided-job check counts. Real PostgreSQL, the real worker for the decided
// jobs, the real check and the real command; synthetic jobs and hosts only.
const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "";
const skipReal = !databaseUrl || !isLocalPostgresConnectionString(databaseUrl);
if (process.env.REQUIRE_POSTGRES_INTEGRATION === "true" && skipReal) {
  throw new Error("CI must run the blocked task closure tests against its PostgreSQL service.");
}

openAiWorkForSuite();

const REPLAY_BRANCH = "br-replay-copy-123";
let stack: PipelineStack | undefined;
const s = (): PipelineStack => { if (!stack) throw new Error("not initialised"); return stack; };

const SECRET_QUERY = "token=s3cret-do-not-print";
const EMPLOYER_HOST = "careers.synthetic-employer.test";
const LINKEDIN_URL = `https://www.linkedin.com/jobs/view/1234567?${SECRET_QUERY}`;
const EMPLOYER_URL = `https://${EMPLOYER_HOST}/jobs/role-1?${SECRET_QUERY}`;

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

const query = async <T extends Record<string, unknown> = Record<string, any>>(sql: string, params: unknown[] = []) =>
  (await s().db.query(sql, params)).rows as T[];

/** A blocked task made the way the worker makes one: enqueued, then moved to BLOCKED_DEPENDENCY. */
async function blockedTask(
  taskType: string,
  key: string,
  payload: Record<string, string>,
  blockedOn: string | null,
  history: { reason?: string; error?: string } = {},
  options: { direct?: boolean } = {},
): Promise<string> {
  // Enqueueing refuses a task for an archived job, so a row for one is inserted as it stood before the job was archived.
  const queued = options.direct
    ? { taskId: (await query<{ id: string }>(
      `INSERT INTO pipeline_tasks (workspace_id, task_type, task_key, payload, status) VALUES ($1, $2, $3, $4::jsonb, 'PENDING') RETURNING id::text AS id`,
      [s().ctx.workspaceId, taskType, key, JSON.stringify(payload)],
    ))[0]!.id }
    : await enqueuePipelineTask({ taskType, taskKey: key, payload }, s().db, { context: s().ctx });
  if (!options.direct) expect((queued as { inserted: boolean }).inserted).toBe(true);
  await query(
    `UPDATE pipeline_tasks SET status = 'BLOCKED_DEPENDENCY', blocked_on = $2, blocked_reason = $3, last_error = $4, attempt_count = 2
      WHERE id = $1`,
    [queued.taskId, blockedOn, history.reason ?? "waiting", history.error ?? "earlier attempt failed"],
  );
  await query(
    `INSERT INTO pipeline_task_attempts (workspace_id, task_id, attempt_number, status, finished_at, error_message)
     VALUES ($1, $2, 1, 'FAILED', NOW(), 'attempt history')`,
    [s().ctx.workspaceId, queued.taskId],
  );
  return queued.taskId;
}

async function olderVersion(target: StackJob): Promise<string> {
  const rows = await query<{ id: string }>(
    `INSERT INTO job_versions (workspace_id, canonical_job_id, version_number, content_hash, description_text)
     VALUES ($1, $2, 0, $3, 'Synthetic earlier posting.') RETURNING id::text AS id`,
    [s().ctx.workspaceId, target.canonicalJobId, `older-${crypto.randomUUID()}`],
  );
  return rows[0]!.id;
}

async function observationOf(target: StackJob, url: string): Promise<string> {
  const rows = await query<{ id: string }>(
    `UPDATE raw_job_observations SET source_url = $2 WHERE job_version_id = $1 RETURNING id::text AS id`,
    [target.jobVersionId, url],
  );
  expect(rows).toHaveLength(1);
  return rows[0]!.id;
}

/** A hash and a count of the tables a closure run could touch besides the tasks, so "unchanged" is checked beyond one table. */
async function fingerprint(): Promise<Record<string, { hash: string | null; rows: string }>> {
  const out: Record<string, { hash: string | null; rows: string }> = {};
  for (const table of ["canonical_jobs", "job_versions", "lane_decisions", "raw_job_observations", "match_runs"]) {
    const [found] = await query<{ hash: string | null; rows: string }>(
      `SELECT md5(string_agg(t::text, '|' ORDER BY t::text)) AS hash, count(*)::text AS rows FROM ${table} t`,
    );
    out[table] = { hash: found!.hash, rows: found!.rows };
  }
  return out;
}

const taskRows = () => query(`SELECT * FROM pipeline_tasks ORDER BY task_key, id`);
const attemptRows = () => query(`SELECT * FROM pipeline_task_attempts ORDER BY task_id, attempt_number`);
const row = async (id: string) => (await query(`SELECT * FROM pipeline_tasks WHERE id = $1`, [id]))[0]!;
const totals = async () => Object.fromEntries((await runZeroChecks(s().db, s().ctx.workspaceId)).map((check) => [check.name, check.total]));

interface World {
  group1: string[];
  group2Linkedin: string;
  group2Employer: string;
  group3: string[];
  unclassified: string[];
  notCounted: { noDecision: string; cutoff: string; archived: string; needsMatchNoMatch: string };
  jobs: Record<string, StackJob>;
}
let world: World;

describe.skipIf(skipReal)("recorded closure of blocked tasks on decided jobs (PostgreSQL)", { timeout: 240_000 }, () => {
  beforeAll(async () => {
    stack = await openPipelineStack(databaseUrl, "close_blocked");
    const jobs = {
      current: await decidedJob("current"),
      employer: await decidedJob("employer"),
      unmatched: await decidedJob("unmatched"),
      replaced: await decidedJob("replaced"),
      nomatch: await decidedJob("nomatch"),
      archived: await decidedJob("archived"),
      snippet: await decidedJob("snippet"),
      verif: await decidedJob("verif"),
    };
    const ids = Object.values(jobs).map((job) => job.canonicalJobId);
    await query(`UPDATE canonical_jobs SET is_test_fixture = NOT (id = ANY($1::uuid[]))`, [ids]);

    // The decision of this job needs no match.
    await query(`UPDATE canonical_jobs SET processing_state = 'UNMATCHED', processing_status = 'UNMATCHED' WHERE id = $1`, [jobs.unmatched.canonicalJobId]);
    // Decided, but its content is not complete: its failed fetch is what keeps snippet expiry from archiving it.
    await query(`UPDATE canonical_jobs SET description_quality_status = 'INCOMPLETE' WHERE id = $1`, [jobs.snippet.canonicalJobId]);
    // Decided in a state that needs no match but is not UNMATCHED: the route and embedding seeds still work on it.
    await query(
      `UPDATE canonical_jobs SET processing_state = 'NEEDS_VERIFICATION', processing_status = 'NEEDS_VERIFICATION', gate_decision = 'NEEDS_VERIFICATION' WHERE id = $1`,
      [jobs.verif.canonicalJobId],
    );
    // This job has no decision for its latest version: it is replaced after it was decided.
    await query(
      `INSERT INTO job_versions (workspace_id, canonical_job_id, version_number, content_hash, description_text)
       VALUES ($1, $2, 2, 'replacement-hash', 'Synthetic replacement posting.')`,
      [s().ctx.workspaceId, jobs.replaced.canonicalJobId],
    );
    await query(
      `UPDATE canonical_jobs SET latest_job_version_id = (SELECT id FROM job_versions WHERE canonical_job_id = $1 AND version_number = 2) WHERE id = $1`,
      [jobs.replaced.canonicalJobId],
    );
    // This job still needs a match and its decision has none that is current.
    await query(`UPDATE canonical_jobs SET latest_match_run_id = NULL WHERE id = $1`, [jobs.nomatch.canonicalJobId]);
    const archiveRun = await query<{ id: string }>(
      `INSERT INTO job_archive_runs (run_started_at, cutoff_at, mode, status) VALUES (NOW(), NOW() - INTERVAL '1 second', 'APPLY', 'RUNNING') RETURNING id::text AS id`,
    );
    await query(
      `UPDATE canonical_jobs SET archived_at = NOW(), archive_reason = 'POSTING_NOT_CONFIRMABLE', archive_age_basis = 'POSTING_LINK_UNVERIFIABLE',
              archive_reference_at = NOW(), archive_run_id = $2 WHERE id = $1`,
      [jobs.archived.canonicalJobId, archiveRun[0]!.id],
    );

    const payloadOf = (job: StackJob, versionId = job.jobVersionId) => ({ canonical_job_id: job.canonicalJobId, job_version_id: versionId });
    const oldCurrent = await olderVersion(jobs.current);
    const oldUnmatched = await olderVersion(jobs.unmatched);
    const oldReplaced = await olderVersion(jobs.replaced);
    const oldArchived = await olderVersion(jobs.archived);

    world = {
      jobs,
      // 1. stage tasks blocked on content for a version the job replaced.
      group1: [
        await blockedTask("ROUTE_LANE", "g1-route", payloadOf(jobs.current, oldCurrent), "JOB_CONTENT"),
        await blockedTask("EXTRACT_QUOTED_REQUIREMENTS", "g1-quoted", payloadOf(jobs.current, oldCurrent), "JOB_CONTENT"),
        await blockedTask("PUBLISH_EMBEDDING", "g1-embedding", payloadOf(jobs.employer, await olderVersion(jobs.employer)), "JOB_CONTENT:detail"),
        await blockedTask("MATCH_PROFILE_EVIDENCE", "g1-match", payloadOf(jobs.unmatched, oldUnmatched), "JOB_CONTENT"),
        await blockedTask("DECIDE_RECOMMENDATION", "g1-decide", payloadOf(jobs.unmatched, oldUnmatched), "JOB_CONTENT"),
      ],
      // 2. fetch tasks with no named wait, owned through the observation, on decided jobs.
      group2Linkedin: await blockedTask("FETCH_JOB_CONTENT", "g2-linkedin", { observation_id: await observationOf(jobs.current, LINKEDIN_URL) }, null),
      group2Employer: await blockedTask("FETCH_JOB_CONTENT", "g2-employer", { observation_id: await observationOf(jobs.employer, EMPLOYER_URL) }, null),
      // 3. stage tasks blocked on content for the current version of a job whose decision needs no match.
      group3: [
        await blockedTask("ROUTE_LANE", "g3-route", payloadOf(jobs.unmatched), "JOB_CONTENT"),
        await blockedTask("PUBLISH_EMBEDDING", "g3-embedding", payloadOf(jobs.unmatched), "JOB_CONTENT"),
        await blockedTask("MATCH_PROFILE_EVIDENCE", "g3-match", payloadOf(jobs.unmatched), "JOB_CONTENT"),
      ],
      // Counted by the check, in no group: another wait, and a current version whose decision does need a match.
      unclassified: [
        await blockedTask("DECIDE_RECOMMENDATION", "u-other-wait", payloadOf(jobs.current), "PROFILE_VERSION_ACTIVE"),
        await blockedTask("ROUTE_LANE", "u-needs-match", payloadOf(jobs.employer), "JOB_CONTENT"),
        // A fetch task of a decided job whose content is not complete, and a current-version wait of a job that is not UNMATCHED.
        await blockedTask("FETCH_JOB_CONTENT", "u-snippet-fetch", { observation_id: await observationOf(jobs.snippet, EMPLOYER_URL) }, null),
        await blockedTask("ROUTE_LANE", "u-not-unmatched", payloadOf(jobs.verif), "JOB_CONTENT"),
      ],
      notCounted: {
        // A job without a decision for its latest version.
        noDecision: await blockedTask("ROUTE_LANE", "n-no-decision", payloadOf(jobs.replaced, oldReplaced), "JOB_CONTENT"),
        cutoff: await blockedTask("ENQUEUE_EXPLANATION", "n-cutoff", payloadOf(jobs.current), `AI_SCORE_CUTOFF:${jobs.current.jobVersionId}`),
        archived: await blockedTask("ROUTE_LANE", "n-archived", payloadOf(jobs.archived, oldArchived), "JOB_CONTENT", {}, { direct: true }),
        needsMatchNoMatch: await blockedTask("ROUTE_LANE", "n-needs-match-none", payloadOf(jobs.nomatch), "JOB_CONTENT"),
      },
    };
  }, 600_000);

  afterAll(async () => { await stack?.close(); });

  it("the check counts exactly the tasks the plan sorts, and nothing the negatives describe", async () => {
    const check = await blockedTasksOnDecidedJobs(s().db, s().ctx.workspaceId);
    const expected = [...world.group1, world.group2Linkedin, world.group2Employer, ...world.group3, ...world.unclassified];
    expect(check.total).toBe(expected.length);
    expect(check.reportedNotCounted).toEqual({ ai_score_cutoff_wait: 1, lane_routing_waiting_on_content: 0 });
    // The check reports a sample of 10; the rows it reads are the whole set.
    const counted = new Set((await listBlockedTasksOnDecidedJobs(s().db, s().ctx.workspaceId)).filter((row) => !row.cutoffWait).map((row) => row.taskId));
    expect([...counted].sort()).toEqual([...expected].sort());
    for (const id of Object.values(world.notCounted)) expect(counted).not.toContain(id);

    const plan = await planBlockedTaskClosure(s().db, s().ctx.workspaceId, { maxTasks: 100, readSourceUrls: selectObservationSourceUrls });
    expect(plan.checkCount).toBe(expected.length);
    expect(plan.closableByGroup).toEqual({ REPLACED_VERSION: 5, FETCH_NOT_NEEDED: 2, CONTENT_WAIT_ON_DECIDED_JOB: 3, JOB_MANUALLY_REMOVED: 0 });
    expect(plan.selected.filter((task) => task.group === "REPLACED_VERSION").map((task) => task.taskId).sort()).toEqual([...world.group1].sort());
    expect(plan.selected.filter((task) => task.group === "CONTENT_WAIT_ON_DECIDED_JOB").map((task) => task.taskId).sort()).toEqual([...world.group3].sort());
    expect(plan.unclassified.map((task) => [task.taskId, task.reason]).sort()).toEqual([
      [world.unclassified[0], "NOT_WAITING_FOR_JOB_CONTENT"],
      [world.unclassified[1], "CURRENT_VERSION_AND_DECISION_NEEDS_A_MATCH"],
      [world.unclassified[2], "JOB_CONTENT_NOT_COMPLETE"],
      [world.unclassified[3], "CURRENT_VERSION_STATE_NOT_UNMATCHED"],
    ].sort());
    expect(plan.cutoffWaits).toBe(1);
    expect(plan.truncated).toBe(0);
    const fetchHosts = Object.fromEntries(plan.selected.filter((task) => task.host).map((task) => [task.taskId, task.host]));
    expect(fetchHosts[world.group2Linkedin]).toEqual({ host: "www.linkedin.com", linkedIn: true });
    expect(fetchHosts[world.group2Employer]).toEqual({ host: EMPLOYER_HOST, linkedIn: false });
    // The plan carries a host only, never a URL.
    expect(JSON.stringify(plan)).not.toContain("s3cret");
  });

  it("the dry run is a simulated apply that is always rolled back: the database is unchanged, and it prints host and short ids only", async () => {
    const before = { ...(await fingerprint()), tasks: await taskRows(), attempts: await attemptRows() };
    const spy = vi.spyOn(pg.Client.prototype, "query");
    let result: Awaited<ReturnType<typeof command>>;
    let statements: string[];
    try {
      result = await command(["--max-tasks=100"]);
      statements = spy.mock.calls.map((call) => String(typeof call[0] === "string" ? call[0] : (call[0] as { text: string }).text).trim());
    } finally {
      spy.mockRestore();
    }
    // It really simulated: it closed the tasks inside a transaction, and that transaction was rolled back, never committed.
    expect(statements.some((statement) => /^UPDATE pipeline_tasks task\s+SET status = 'COMPLETED'/.test(statement))).toBe(true);
    expect(statements.some((statement) => /^COMMIT/.test(statement))).toBe(false);
    expect(statements[statements.length - 1]).toBe("ROLLBACK");
    // Byte-identical: every task row (all columns), the attempts, and a fingerprint of the other tables the run could touch.
    expect({ ...(await fingerprint()), tasks: await taskRows(), attempts: await attemptRows() }).toEqual(before);

    expect(result.lines.filter((line) => /Refused or failed/.test(line))).toEqual([]);
    expect(result.exitCode).toBe(0);
    expect(result.lines[0]).toBe(DRY_RUN_FIRST_LINE);
    expect(result.lines[0]).toMatch(/ALWAYS rolled back; nothing is written/);
    const text = result.lines.join("\n");
    expect(text).toContain("mode=DRY RUN max_tasks=100");
    // Every statement the real dry run issued through the connection passes the allow-list (the final ROLLBACK is the session's own).
    const issued = statements.filter((statement) => statement !== "BEGIN" && statement !== "ROLLBACK" && !/^SELECT current_database\(\)/.test(statement));
    expect(issued.filter((statement) => !isAllowedInDryRun(statement))).toEqual([]);
    expect(statements).toContain("SET LOCAL lock_timeout = '5s'");
    expect(statements).toContain("SET LOCAL statement_timeout = '120s'");
    expect(text).toMatch(/duration: \d+\.\ds \(lock_timeout 5s, statement_timeout 120s; run with the workers stopped\)/);
    expect(text).toContain("check blocked_task_on_decided_job: 14");
    expect(text).toContain("group REPLACED_VERSION reason=SUPERSEDED_BY_REPLACED_VERSION: would close 5, would cause risen checks: none");
    expect(text).toContain("group FETCH_NOT_NEEDED reason=FETCH_NOT_NEEDED_JOB_DECIDED: would close 2, would cause risen checks: none");
    expect(text).toContain("group CONTENT_WAIT_ON_DECIDED_JOB reason=CONTENT_WAIT_ON_DECIDED_JOB: would close 3, would cause risen checks: none");
    expect(text).toContain("would close 10 task(s) of 10 planned (0 skipped");
    expect(text).toContain("left out up front, closing them would raise a check (CLOSURE_WOULD_RAISE_CHECK): 0");
    expect(text).toContain("seed re-selection: 0 closable task(s) whose version a seed would select again");
    expect(text).toContain("check blocked_task_on_decided_job: before 14, after (simulated) 4");
    expect(text).toContain("checks that would rise (simulated), ranking integrity included: none");
    expect(text).toContain("task types: FETCH_JOB_CONTENT=2");
    expect(text).toContain(`task=${world.group2Linkedin.slice(0, 8)} job=${world.jobs.current.canonicalJobId.slice(0, 8)} type=FETCH_JOB_CONTENT host=www.linkedin.com linkedin`);
    expect(text).toContain(`task=${world.group2Employer.slice(0, 8)} job=${world.jobs.employer.canonicalJobId.slice(0, 8)} type=FETCH_JOB_CONTENT host=${EMPLOYER_HOST} NOT-LINKEDIN`);
    expect(text).toContain(`WARNING: fetch tasks on a host that is not LinkedIn: ${EMPLOYER_HOST}`);
    expect(text).toContain("unclassified (counted by the check, fit no group, never closed): 4");
    expect(text).toContain("ai_score_cutoff_wait (reported by the check, not counted, never closed): 1");
    expect(text).toContain("Dry run: rolled back, nothing was written.");
    // Never a full id, a URL, a query string, a title or an employer name.
    for (const id of [...world.group1, ...world.group3, world.group2Employer]) expect(text).not.toContain(id);
    expect(text).not.toMatch(/s3cret|https?:\/\/|Synthetic Zebra|Telemetry Platform/);
  });

  it("--apply is refused without the workspace confirmation, with the wrong one, and for an unknown option", async () => {
    const before = await taskRows();
    const missing = await command(["--apply"]);
    expect(missing.exitCode).toBe(1);
    expect(missing.lines.join("\n")).toContain("--apply needs --confirm-workspace=<workspace uuid>.");
    const wrong = await command(["--apply", `--confirm-workspace=${crypto.randomUUID()}`]);
    expect(wrong.exitCode).toBe(1);
    expect(wrong.lines.join("\n")).toContain("--confirm-workspace must equal the resolved workspace id");
    const unknown = await command(["--apply", "--close-everything"]);
    expect(unknown.exitCode).toBe(1);
    const cap = await command(["--max-tasks=0"]);
    expect(cap.exitCode).toBe(1);
    // Production needs its own flags before any connection is opened.
    const production = await runClosureCommand(["--target=production"], {});
    expect(production.exitCode).toBe(1);
    expect(await taskRows()).toEqual(before);
  });

  it("--apply closes each group with its own reason, keeps the rows and their history, and leaves every negative alone", async () => {
    const tasksBefore = await taskRows();
    const attemptsBefore = await attemptRows();
    const zeroBefore = await totals();
    const confirm = `--confirm-workspace=${s().ctx.workspaceId}`;

    // The cap closes the first tasks in group order and says what it left.
    const capped = await command(["--apply", confirm, "--max-tasks=4"]);
    expect(capped.exitCode).toBe(0);
    const cappedText = capped.lines.join("\n");
    expect(cappedText).toContain("closed 4 task(s) of 4 planned (0 skipped");
    expect(cappedText).toContain("TRUNCATED: 6 more closable task(s) not in this run (--max-tasks=4)");
    expect(cappedText).toContain("check blocked_task_on_decided_job: before 14, after 10");
    expect((await blockedTasksOnDecidedJobs(s().db, s().ctx.workspaceId)).total).toBe(10);

    const applied = await command(["--apply", confirm]);
    expect(applied.exitCode).toBe(0);
    const text = applied.lines.join("\n");
    expect(text).toContain("closed 6 task(s) of 6 planned (0 skipped");
    expect(text).toContain("check blocked_task_on_decided_job: before 10, after 4");
    expect(text).toContain("4 task(s) are still counted by the check");

    const expectClosed = async (ids: readonly string[], repairAction: string) => {
      for (const id of ids) {
        const stored = await row(id);
        const original = tasksBefore.find((task) => task.id === id)!;
        expect(stored).toMatchObject({
          status: "COMPLETED", repair_action: repairAction,
          // The history stays: what it waited on, why, the error and the attempts it used.
          blocked_on: original.blocked_on, last_error: original.last_error,
          attempt_count: original.attempt_count, payload: original.payload, task_key: original.task_key,
          lease_id: null, claimed_by: null,
        });
        expect(stored.completed_at).not.toBeNull();
        // Who closed it, why and when, followed by the reason it had.
        expect(stored.blocked_reason).toMatch(
          new RegExp(`^CLOSED_BY script:close_stale_blocked_tasks reason=${repairAction} at=\\d{4}-\\d{2}-\\d{2}T[\\d:]+Z; was: ${original.blocked_reason}$`),
        );
      }
    };
    await expectClosed(world.group1, "SUPERSEDED_BY_REPLACED_VERSION");
    await expectClosed([world.group2Linkedin, world.group2Employer], "FETCH_NOT_NEEDED_JOB_DECIDED");
    await expectClosed(world.group3, "CONTENT_WAIT_ON_DECIDED_JOB");
    expect(CLOSURE_REPAIR_ACTION).toEqual({
      REPLACED_VERSION: "SUPERSEDED_BY_REPLACED_VERSION",
      FETCH_NOT_NEEDED: "FETCH_NOT_NEEDED_JOB_DECIDED",
      CONTENT_WAIT_ON_DECIDED_JOB: "CONTENT_WAIT_ON_DECIDED_JOB",
      JOB_MANUALLY_REMOVED: "JOB_MANUALLY_REMOVED",
    });

    // Nothing else changed: every other row is identical and no attempt row moved.
    const closedIds = new Set([...world.group1, world.group2Linkedin, world.group2Employer, ...world.group3]);
    const tasksAfter = await taskRows();
    expect(tasksAfter).toHaveLength(tasksBefore.length);
    expect(tasksAfter.filter((task) => !closedIds.has(task.id))).toEqual(tasksBefore.filter((task) => !closedIds.has(task.id)));
    expect(await attemptRows()).toEqual(attemptsBefore);
    for (const id of [...world.unclassified, ...Object.values(world.notCounted)]) {
      expect((await row(id)).status).toBe("BLOCKED_DEPENDENCY");
    }

    // No other zero check went up, the completed-without-result one included.
    const zeroAfter = await totals();
    for (const [name, total] of Object.entries(zeroAfter)) {
      if (name !== "blocked_task_on_decided_job") expect([name, total]).toEqual([name, zeroBefore[name]]);
    }
    expect(zeroAfter.blocked_task_on_decided_job).toBe(4);

    // A rerun closes nothing more and changes nothing.
    const snapshot = await taskRows();
    const again = await command(["--apply", confirm]);
    expect(again.exitCode).toBe(0);
    expect(again.lines.join("\n")).toContain("closed 0 task(s) of 0 planned (0 skipped");
    expect(await taskRows()).toEqual(snapshot);

    // With the two tasks the plan does not own repaired, the check reads 0.
    await query(`DELETE FROM pipeline_tasks WHERE id = ANY($1::uuid[])`, [world.unclassified]);
    expect((await blockedTasksOnDecidedJobs(s().db, s().ctx.workspaceId)).total).toBe(0);
    expect((await totals()).blocked_task_on_decided_job).toBe(0);
  });

  it("a closed row is reopened when the same task key is needed again, for each of the three codes", async () => {
    const closed = await query<{ task_type: string; task_key: string; payload: Record<string, string>; status: string; repair_action: string }>(
      `SELECT task_type, task_key, payload, status, repair_action FROM pipeline_tasks
        WHERE repair_action IN ('SUPERSEDED_BY_REPLACED_VERSION', 'FETCH_NOT_NEEDED_JOB_DECIDED', 'CONTENT_WAIT_ON_DECIDED_JOB') ORDER BY task_key`,
    );
    expect(closed).toHaveLength(10);
    for (const task of closed) {
      const again = await enqueuePipelineTask({ taskType: task.task_type, taskKey: task.task_key, payload: task.payload }, s().db, { context: s().ctx });
      expect(again).toMatchObject({ inserted: false, reactivated: true });
    }
    const after = await query<{ status: string; repair_action: string | null; blocked_on: string | null; completed_at: Date | null; last_error: string | null }>(
      `SELECT status, repair_action, blocked_on, completed_at, last_error FROM pipeline_tasks WHERE task_key = ANY($1::text[]) ORDER BY task_key`,
      [closed.map((task) => task.task_key)],
    );
    expect(after).toHaveLength(10);
    for (const task of after) expect(task).toMatchObject({ status: "PENDING", repair_action: null, blocked_on: null, completed_at: null });
    // The note of who closed the row, why and when survives the reopen, with the error it had.
    for (const task of after) {
      expect(task.last_error).toMatch(
        /^REOPENED_AFTER_CLOSURE: CLOSED_BY script:close_stale_blocked_tasks reason=\w+ at=\d{4}-\d{2}-\d{2}T[\d:]+Z; was: waiting \| previous last_error: earlier attempt failed$/,
      );
    }
    expect(new Set(closed.map((task) => task.repair_action))).toEqual(
      new Set(["SUPERSEDED_BY_REPLACED_VERSION", "FETCH_NOT_NEEDED_JOB_DECIDED", "CONTENT_WAIT_ON_DECIDED_JOB"]),
    );
  });

  it("each closure reason is a designed no-op for the completed-without-result check, and a bare COMPLETED row is not", async () => {
    // A live job whose current version has no lane decision: a ROUTE_LANE task completed for it with no reason is a lost result.
    const target = await s().seedRoutableJob("nolane");
    const lost = async (taskId: string) =>
      (await findTasksCompletedWithoutResult(s().db, s().ctx.workspaceId, { all: true })).sample.map((task) => task.taskId).includes(taskId);
    const payload = { canonical_job_id: target.canonicalJobId, job_version_id: target.jobVersionId };
    for (const [index, repairAction] of [null, ...Object.values(CLOSURE_REPAIR_ACTION), "SOMETHING_ELSE"].entries()) {
      const taskId = await blockedTask("ROUTE_LANE", `designed-${index}`, payload, "JOB_CONTENT");
      await query(`UPDATE pipeline_tasks SET status = 'COMPLETED', completed_at = NOW(), repair_action = $2 WHERE id = $1`, [taskId, repairAction]);
      expect([repairAction, await lost(taskId)]).toEqual([repairAction, repairAction === null || repairAction === "SOMETHING_ELSE"]);
    }
  });

  /** A decided job in the state the lane router's policy replay selects again: UNMATCHED / POLICY_NO_MATCH with a published embedding. */
  async function policyNoMatchJob(key: string): Promise<StackJob> {
    const target = await decidedJob(key);
    await query(
      `UPDATE canonical_jobs SET processing_state = 'UNMATCHED', processing_status = 'UNMATCHED', routing_disposition = 'POLICY_NO_MATCH', is_test_fixture = FALSE
        WHERE id = $1`,
      [target.canonicalJobId],
    );
    return target;
  }

  /** Points the job's latest lane decision at a copy made under an older router rule; returns the id of the job's current one. */
  async function withOldRuleLaneDecision(target: StackJob): Promise<{ oldId: string; currentId: string }> {
    const [current] = await query<{ id: string }>(`SELECT latest_lane_decision_id::text AS id FROM canonical_jobs WHERE id = $1`, [target.canonicalJobId]);
    const copied = await query<{ id: string }>(
      `INSERT INTO lane_decisions (workspace_id, canonical_job_id, job_version_id, decision_hash, schema_version, model_version, lane_snapshot, decision_json)
       SELECT workspace_id, canonical_job_id, job_version_id, 'old-' || gen_random_uuid()::text, schema_version, 'old-rule-0', lane_snapshot, decision_json
         FROM lane_decisions WHERE id = $1 RETURNING id::text AS id`,
      [current!.id],
    );
    return { oldId: copied[0]!.id, currentId: current!.id };
  }

  const statusOf = async (id: string) => (await row(id)).status as string;

  it("a task whose closure raises a check by itself is left out up front (CLOSURE_WOULD_RAISE_CHECK) and the rest closes", async () => {
    // The culprit: a decided UNMATCHED / POLICY_NO_MATCH job with a published embedding and a lane decision from an older router
    // rule. While its ROUTE_LANE task is blocked on JOB_CONTENT the stale-stage check leaves it alone; once closed the check counts it.
    const culpritJob = await policyNoMatchJob("culprit");
    const { oldId } = await withOldRuleLaneDecision(culpritJob);
    await query(`UPDATE canonical_jobs SET latest_lane_decision_id = $2 WHERE id = $1`, [culpritJob.canonicalJobId, oldId]);
    const culprit = await blockedTask("ROUTE_LANE", "x-culprit", { canonical_job_id: culpritJob.canonicalJobId, job_version_id: culpritJob.jobVersionId }, "JOB_CONTENT");
    // The rest: a stage task blocked on a version its job replaced.
    const restJob = await decidedJob("rest");
    const rest = await blockedTask("ROUTE_LANE", "x-rest", { canonical_job_id: restJob.canonicalJobId, job_version_id: await olderVersion(restJob) }, "JOB_CONTENT");
    const staleBefore = (await totals()).stage_result_older_than_rule_version;
    const fingerprintBefore = { ...(await fingerprint()), tasks: await taskRows() };

    const client = s().db;
    await client.query("BEGIN");
    try {
      const result = await simulateBlockedTaskClosure(client, s().ctx.workspaceId, { readSourceUrls: selectObservationSourceUrls });
      expect(result.excluded.map((entry) => [entry.task.taskId, entry.reason, entry.checks])).toEqual([
        [culprit, "CLOSURE_WOULD_RAISE_CHECK", ["stage_result_older_than_rule_version"]],
      ]);
      expect(result.closedTaskIds).toEqual([rest]);
      expect(result.plan.unclassified.find((task) => task.taskId === culprit)).toMatchObject({
        reason: "CLOSURE_WOULD_RAISE_CHECK", detail: "would raise stage_result_older_than_rule_version",
      });
      // What is left rises nothing, per group and overall, and the check really did not rise in the simulation.
      expect(result.risenChecks).toEqual([]);
      for (const group of ["REPLACED_VERSION", "FETCH_NOT_NEEDED", "CONTENT_WAIT_ON_DECIDED_JOB"] as const) expect(result.groupEffects[group].risen).toEqual([]);
      expect(result.groupEffects.REPLACED_VERSION.wouldClose).toBe(1);
      expect((await totals()).stage_result_older_than_rule_version).toBe(staleBefore);
    } finally {
      await client.query("ROLLBACK");
    }
    expect({ ...(await fingerprint()), tasks: await taskRows() }).toEqual(fingerprintBefore);

    // The command's dry run says the same, and the apply closes the rest only.
    const dry = (await command([])).lines.join("\n");
    expect(dry).toContain("would cause risen checks: none");
    expect(dry).toContain(`left out up front, closing them would raise a check (CLOSURE_WOULD_RAISE_CHECK): 1 [${culprit.slice(0, 8)}: stage_result_older_than_rule_version]`);
    expect(dry).toContain(`reason=CLOSURE_WOULD_RAISE_CHECK (would raise stage_result_older_than_rule_version)`);
    const applied = await command(["--apply", `--confirm-workspace=${s().ctx.workspaceId}`]);
    expect(applied.exitCode).toBe(0);
    expect(await statusOf(rest)).toBe("COMPLETED");
    expect(await statusOf(culprit)).toBe("BLOCKED_DEPENDENCY");
    expect((await totals()).stage_result_older_than_rule_version).toBe(staleBefore);
    await query(`DELETE FROM pipeline_tasks WHERE id = ANY($1::uuid[])`, [[culprit, rest]]);
    await query(`UPDATE canonical_jobs SET is_test_fixture = TRUE WHERE id = ANY($1::uuid[])`, [[culpritJob.canonicalJobId, restJob.canonicalJobId]]);
  });

  it("a task whose version a seed would select again is not closed (SEED_WOULD_REOPEN), and the real seed does queue work for it again", async () => {
    const target = await policyNoMatchJob("seedreopen");
    const payload = { canonical_job_id: target.canonicalJobId, job_version_id: target.jobVersionId };
    const task = await blockedTask("ROUTE_LANE", "x-seed", payload, "JOB_CONTENT");
    const before = await taskRows();
    const client = s().db;
    await client.query("BEGIN");
    try {
      const result = await simulateBlockedTaskClosure(client, s().ctx.workspaceId, { readSourceUrls: selectObservationSourceUrls });
      expect(result.excluded.map((entry) => [entry.task.taskId, entry.reason, entry.seeds])).toEqual([[task, "SEED_WOULD_REOPEN", ["ROUTE_LANE"]]]);
      expect(result.closedTaskIds).toEqual([]);
      expect(result.plan.unclassified.find((entry) => entry.taskId === task)).toMatchObject({ reason: "SEED_WOULD_REOPEN" });
      expect(result.reselectedTaskIds).toEqual([]);
      expect(result.risenChecks).toEqual([]);
    } finally {
      await client.query("ROLLBACK");
    }
    expect(await taskRows()).toEqual(before);
    const dry = (await command([])).lines.join("\n");
    expect(dry).toContain(`seed re-selection: 1 closable task(s) whose version a seed would select again (SEED_WOULD_REOPEN, left out so the closure lasts) [${task.slice(0, 8)}]`);
    expect(dry).toContain(`task=${task.slice(0, 8)} job=${target.canonicalJobId.slice(0, 8)} type=ROUTE_LANE waits_on=JOB_CONTENT reason=SEED_WOULD_REOPEN`);
    expect(await statusOf(task)).toBe("BLOCKED_DEPENDENCY");

    // The claim behind the exclusion: closed by hand, the real seed (as the workflow worker runs it) puts the same task back.
    await client.query("BEGIN");
    try {
      await client.query(
        `UPDATE pipeline_tasks SET status = 'COMPLETED', repair_action = 'CONTENT_WAIT_ON_DECIDED_JOB', completed_at = NOW() WHERE id = $1`,
        [task],
      );
      await seedRecoverablePipelineTasks(client as never, {
        context: s().ctx, includeRoutingDeferred: true, taskTypes: ["ROUTE_LANE"], jobVersionIds: [target.jobVersionId],
      });
      // Work is queued for that very version again (under the seed's own task key or by reopening the closed row): the closure
      // would not last, the task would block on the content again and the check would count it again.
      const queued = await query<{ id: string; status: string }>(
        `SELECT id::text AS id, status FROM pipeline_tasks WHERE task_type = 'ROUTE_LANE' AND payload->>'job_version_id' = $1 AND status = 'PENDING'`,
        [target.jobVersionId],
      );
      expect(queued).toHaveLength(1);
    } finally {
      await client.query("ROLLBACK");
    }
    expect(await statusOf(task)).toBe("BLOCKED_DEPENDENCY");
    await query(`DELETE FROM pipeline_tasks WHERE id = $1`, [task]);
    await query(`UPDATE canonical_jobs SET is_test_fixture = TRUE WHERE id = $1`, [target.canonicalJobId]);
  });

  it("apply still refuses on any rise, here one that appears only after the closure, and rolls everything back", async () => {
    const target = await policyNoMatchJob("inject");
    const { oldId } = await withOldRuleLaneDecision(target);
    // One closable task, so the closing statement runs; the job itself has no blocked ROUTE_LANE task for its current version.
    const closable = await blockedTask("ROUTE_LANE", "x-inject", { canonical_job_id: target.canonicalJobId, job_version_id: await olderVersion(target) }, "JOB_CONTENT");
    const staleBefore = (await totals()).stage_result_older_than_rule_version;
    const client = s().db;
    let depth = 0;
    const db = {
      query: async (sql: string, params?: unknown[]) => {
        const text = sql.trim();
        if (/^SAVEPOINT /.test(text)) depth += 1;
        const result = await client.query(sql, params);
        if (/^RELEASE SAVEPOINT /.test(text)) depth -= 1;
        // Right after the real (not a trial) closing statement, another writer makes the job's lane decision stale.
        if (depth === 0 && /^UPDATE pipeline_tasks task\s+SET status = 'COMPLETED'/.test(text)) {
          await client.query(`UPDATE canonical_jobs SET latest_lane_decision_id = $2 WHERE id = $1`, [target.canonicalJobId, oldId]);
        }
        return result;
      },
    };
    await client.query("BEGIN");
    try {
      await expect(applyBlockedTaskClosure(db, s().ctx.workspaceId, { readSourceUrls: selectObservationSourceUrls })).rejects.toThrow(
        /Refusing: closing these tasks would raise another zero check or be undone by a seed \(stage_result_older_than_rule_version\); nothing was written\./,
      );
      // The check really did rise on the state the apply would have committed.
      expect((await totals()).stage_result_older_than_rule_version).toBeGreaterThan(staleBefore!);
    } finally {
      await client.query("ROLLBACK");
    }
    expect(await statusOf(closable)).toBe("BLOCKED_DEPENDENCY");
    expect((await totals()).stage_result_older_than_rule_version).toBe(staleBefore);
    await query(`DELETE FROM pipeline_tasks WHERE id = $1`, [closable]);
    await query(`UPDATE canonical_jobs SET is_test_fixture = TRUE WHERE id = $1`, [target.canonicalJobId]);
  });

  it("a dry run in a workspace without registry lanes refuses without seeding: no COMMIT or second BEGIN, nothing written", async () => {
    const target = await decidedJob("nolanes");
    const closable = await blockedTask("ROUTE_LANE", "x-nolanes", { canonical_job_id: target.canonicalJobId, job_version_id: await olderVersion(target) }, "JOB_CONTENT");
    const lanesBefore = await query(`SELECT * FROM lane_active_revisions ORDER BY 1, 2`);
    expect(lanesBefore.length).toBeGreaterThan(0);
    const fingerprintBefore = { ...(await fingerprint()), tasks: await taskRows() };
    const log: string[] = [];
    const client = s().db;
    // The outer transaction stands in for the command's: if anything inside committed it, the deleted registry would stay deleted.
    await client.query("BEGIN");
    try {
      await client.query(`DELETE FROM lane_active_revisions`);
      await expect(
        simulateBlockedTaskClosure(guardDryRun(client, (text) => log.push(text.trim())), s().ctx.workspaceId, { readSourceUrls: selectObservationSourceUrls }),
      ).rejects.toThrow(/Refusing: the workspace has no active lanes in its lane registry/);
    } finally {
      await client.query("ROLLBACK");
    }
    expect(log.some((text) => /^(COMMIT|BEGIN|END)\b/i.test(text))).toBe(false);
    expect(log.some((text) => /^INSERT INTO lane_(identities|revisions)/i.test(text))).toBe(false);
    expect(await query(`SELECT * FROM lane_active_revisions ORDER BY 1, 2`)).toEqual(lanesBefore);
    expect({ ...(await fingerprint()), tasks: await taskRows() }).toEqual(fingerprintBefore);
    await query(`DELETE FROM pipeline_tasks WHERE id = $1`, [closable]);
  });

  it("tasks that are left out do not use up the cap: --max-tasks=1 closes the one task that can be closed", async () => {
    // Two tasks a seed would select again, sorted before the closable one (explicit ids), and one group 3 task that is fine.
    const seedJobs = [await policyNoMatchJob("capseed1"), await policyNoMatchJob("capseed2")];
    const excludedIds = ["00000000-0000-0000-0000-000000000001", "00000000-0000-0000-0000-000000000002"];
    for (const [index, job] of seedJobs.entries()) {
      await query(
        `INSERT INTO pipeline_tasks (id, workspace_id, task_type, task_key, payload, status, blocked_on, blocked_reason)
         VALUES ($1, $2, 'ROUTE_LANE', $3, $4::jsonb, 'BLOCKED_DEPENDENCY', 'JOB_CONTENT', 'waiting')`,
        [excludedIds[index], s().ctx.workspaceId, `cap-seed-${index}`, JSON.stringify({ canonical_job_id: job.canonicalJobId, job_version_id: job.jobVersionId })],
      );
    }
    const fine = await blockedTask("ROUTE_LANE", "cap-fine", { canonical_job_id: world.jobs.unmatched.canonicalJobId, job_version_id: world.jobs.unmatched.jobVersionId }, "JOB_CONTENT");
    const applied = await command(["--apply", `--confirm-workspace=${s().ctx.workspaceId}`, "--max-tasks=1"]);
    expect(applied.exitCode).toBe(0);
    const text = applied.lines.join("\n");
    expect(text).toContain("closed 1 task(s) of 1 planned (0 skipped");
    expect(text).toContain("seed re-selection: 2 closable task(s)");
    expect(text).not.toContain("TRUNCATED");
    expect(await statusOf(fine)).toBe("COMPLETED");
    for (const id of excludedIds) expect(await statusOf(id)).toBe("BLOCKED_DEPENDENCY");
    await query(`DELETE FROM pipeline_tasks WHERE id = ANY($1::uuid[])`, [[...excludedIds, fine]]);
    await query(`UPDATE canonical_jobs SET is_test_fixture = TRUE WHERE id = ANY($1::uuid[])`, [seedJobs.map((job) => job.canonicalJobId)]);
  });

  it("a seed read that hits its row limit is reported by the dry run and refused by apply", async () => {
    const target = await policyNoMatchJob("limit");
    const closable = await blockedTask("ROUTE_LANE", "x-limit", { canonical_job_id: target.canonicalJobId, job_version_id: await olderVersion(target) }, "JOB_CONTENT");
    const client = s().db;
    await client.query("BEGIN");
    try {
      const result = await simulateBlockedTaskClosure(client, s().ctx.workspaceId, { readSourceUrls: selectObservationSourceUrls, seedReadLimit: 1 });
      expect(result.seedLimitHits).toContain("ROUTE_LANE");
      expect(result.closedTaskIds).toEqual([closable]);
    } finally {
      await client.query("ROLLBACK");
    }
    await client.query("BEGIN");
    try {
      await expect(
        applyBlockedTaskClosure(client, s().ctx.workspaceId, { readSourceUrls: selectObservationSourceUrls, seedReadLimit: 1 }),
      ).rejects.toThrow(/seed_read_limit_reached:[A-Z_+]*ROUTE_LANE/);
    } finally {
      await client.query("ROLLBACK");
    }
    expect(await statusOf(closable)).toBe("BLOCKED_DEPENDENCY");
    // With the real limit nothing is hit and the same task closes.
    const dry = (await command([])).lines.join("\n");
    expect(dry).not.toContain("hit its row limit");
    await query(`DELETE FROM pipeline_tasks WHERE id = $1`, [closable]);
    await query(`UPDATE canonical_jobs SET is_test_fixture = TRUE WHERE id = $1`, [target.canonicalJobId]);
  });

  it("the code splitter of the verification routing reads a plain string exactly as the E'' string it replaced (the dry-run guard refuses E'' strings)", async () => {
    const [found] = await query<{ same: boolean }>(
      `SELECT regexp_split_to_array('A, B ,C,,D\t,\nE', E'\\\\s*,\\\\s*') = regexp_split_to_array('A, B ,C,,D\t,\nE', '\\s*,\\s*') AS same`,
    );
    expect(found!.same).toBe(true);
    expect(routableWorkabilityVerificationSql("c")).toContain(`'\\s*,\\s*'`);
    expect(isAllowedInDryRun(`SELECT 1 FROM canonical_jobs c WHERE ${routableWorkabilityVerificationSql("c")}`)).toBe(true);
  });

  it("a task that changed after the plan is skipped and reported, not closed", async () => {
    const target = world.jobs.unmatched;
    const payload = { canonical_job_id: target.canonicalJobId, job_version_id: target.jobVersionId };
    const woken = await blockedTask("MATCH_PROFILE_EVIDENCE", "skip-woken", payload, "JOB_CONTENT");
    const kept = await blockedTask("PUBLISH_EMBEDDING", "skip-kept", payload, "JOB_CONTENT");
    const client = s().db;
    let planned = false;
    // A worker wakes one task right after the plan was made (the first statement that locks rows).
    const db = {
      query: async (sql: string, params?: unknown[]) => {
        if (!planned && /FOR UPDATE/.test(sql)) {
          planned = true;
          await client.query(`UPDATE pipeline_tasks SET status = 'PENDING', blocked_on = NULL WHERE id = $1`, [woken]);
        }
        return client.query(sql, params);
      },
    };
    await client.query("BEGIN");
    try {
      const result = await applyBlockedTaskClosure(db, s().ctx.workspaceId, { readSourceUrls: selectObservationSourceUrls });
      expect(result.closedTaskIds).toEqual([kept]);
      expect(result.skippedTaskIds).toEqual([woken]);
    } finally {
      await client.query("COMMIT");
    }
    expect((await row(woken)).status).toBe("PENDING");
    expect((await row(kept)).status).toBe("COMPLETED");
  });
});
