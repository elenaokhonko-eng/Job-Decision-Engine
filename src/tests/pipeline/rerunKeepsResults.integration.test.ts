import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { regateJobIds } from "../../../scripts/regate_job_ids.js";
import { isLocalPostgresConnectionString } from "../../db/pgSsl.js";
import { buildJobSourceEvidence } from "../../ingestion/jobSourceEvidence.js";
import { AWAITING_REMATCH_LIMIT_DAYS, markAwaitingRematch } from "../../modules/decision/index.js";
import { DECIDER_VERSION } from "../../pipeline/deciderVersion.js";
import { runDeterministicMatcher } from "../../pipeline/deterministicMatcher.js";
import { selectEligibleEvaluationQueueRows } from "../../pipeline/evaluationQueueLineage.js";
import { HostThrottle, runAvailabilityRecheck } from "../../tasks/availabilityRecheck.js";
import { closingDateJobsInListOrQueue } from "../../tasks/integrityZeroChecks.js";
import { runExplanationQueueEnqueuer } from "../../pipeline/explanationQueueEnqueuer.js";
import { runHardGates } from "../../pipeline/hardGate.js";
import { runNormalization } from "../../pipeline/normalize.js";
import { carriedScoreDecisionSql, liftedAwaitingRematchSql, restoredAwaitingRematchSql } from "../../pipeline/profileMatchCurrency.js";
import { runRecommendationDecider } from "../../pipeline/recommendationDecider.js";
import { isRoutableWorkabilityVerification, ROUTABLE_WORKABILITY_VERIFICATION_CODES } from "../../pipeline/verificationRouting.js";
import { saveWorkspacePreferenceRevision } from "../../policy/workspacePreferenceRegistry.js";
import { STAGE3_SCHEMA_VERSION } from "../../policy/stage3Contracts.js";
import {
  AVAILABILITY_RECHECK_ARCHIVE_RULE,
  archiveJobsAsPostingNotConfirmable,
  reactivateGenuineRepost,
  restoreArchivedJob,
  restoreAvailabilityArchivedJob,
  restoreHardRejectedArchiveForOwnerSavedObservation,
} from "../../services/jobArchive.js";
import { enqueueAvailabilityRecheck } from "../../tasks/availabilityRecheck.js";
import { jobsAwaitingRematchOverLimit, staleStageResults } from "../../tasks/integrityZeroChecks.js";
import { pipelineTaskStageVersion } from "../../tasks/pipelineTaskCurrentness.js";
import { enqueuePipelineTask } from "../../tasks/pipelineTasks.js";
import { runPipelineStageTaskWorker, seedRecoverablePipelineTasks } from "../../tasks/stageTaskWorker.js";
import { createTaskIntentV2 } from "../../tasks/taskIntent.js";
import { openAiWorkForSuite, TEST_SCORE_POLICY } from "../fixtures/aiWorkSwitch.js";
import { openPipelineStack, type PipelineStack, type StackJob } from "../fixtures/pipelineStackFixture.js";

// "A re-run never clears a result" (owner decision). Real PostgreSQL, real worker, gate, matcher and decider;
// synthetic jobs only.
const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "";
const skipReal = !databaseUrl || !isLocalPostgresConnectionString(databaseUrl);
if (process.env.REQUIRE_POSTGRES_INTEGRATION === "true" && skipReal) {
  throw new Error("CI must run the re-run result tests against its PostgreSQL service.");
}

// The owner's AI switch is closed by default: it is opened here, and stored results carry a score policy the cut-off
// accepts, so "never sent to AI" is proven by a queue that does accept other jobs.
openAiWorkForSuite();

let stack: PipelineStack | undefined;
const s = (): PipelineStack => { if (!stack) throw new Error("not initialised"); return stack; };

const STAGES = [
  "APPLY_HARD_GATES", "EXTRACT_DETERMINISTIC_REQUIREMENTS", "PUBLISH_EMBEDDING", "ROUTE_LANE",
  "MATCH_PROFILE_EVIDENCE", "DECIDE_RECOMMENDATION", "ENQUEUE_EXPLANATION",
] as const;

async function job(key: string): Promise<StackJob> {
  const seeded = await s().seedRoutableJob(key);
  await s().db.query(`UPDATE canonical_jobs SET description_quality_status = 'COMPLETE' WHERE id = $1`, [seeded.canonicalJobId]);
  return seeded;
}

/** Gives a job a stored result, as an earlier run with a current match would have left it. */
async function storeResult(target: StackJob, outcome = "PRIORITY", state = "MATCHED"): Promise<void> {
  await s().db.query(
    `UPDATE canonical_jobs
        SET processing_state = $3, processing_status = $3,
            recommendation_eligibility = 'ELIGIBLE', recommendation_outcome = $4,
            recommendation_requirement_score = 0.9, recommendation_coverage_score = 0.8,
            recommendation_evidence_completeness = 1, recommendation_decided_at = NOW(),
            recommendation_score_policy = $5, recommendation_degree_asked_for = 'A synthetic degree is asked for.',
            recommendation_evidence_confidence = 'NORMAL'
      WHERE workspace_id = $1 AND id = $2`,
    [s().ctx.workspaceId, target.canonicalJobId, state, outcome, TEST_SCORE_POLICY],
  );
}

async function waitingJob(key: string, outcome = "PRIORITY", state = "MATCHED"): Promise<StackJob> {
  const target = await job(key);
  await storeResult(target, outcome, state);
  return target;
}

async function stored(target: StackJob) {
  const { rows } = await s().db.query(
    `SELECT recommendation_requirement_score::float AS score, recommendation_coverage_score::float AS coverage,
            recommendation_evidence_completeness::float AS completeness, recommendation_eligibility AS eligibility,
            recommendation_outcome AS outcome, recommendation_score_policy AS policy, recommendation_degree_asked_for AS degree,
            recommendation_evidence_confidence AS confidence, latest_deterministic_decision_id AS decision
       FROM canonical_jobs WHERE workspace_id = $1 AND id = $2`,
    [s().ctx.workspaceId, target.canonicalJobId],
  );
  return rows[0]!;
}

/** The latest decision of the job, with what the lists compare it against. */
async function latestDecision(target: StackJob) {
  const { rows } = await s().db.query<{ decider_version: string; outcome: string; eligibility: string; json: any }>(
    `SELECT d.decider_version, d.recommendation_outcome AS outcome, d.recommendation_eligibility AS eligibility, d.decision_json AS json
       FROM canonical_jobs c JOIN deterministic_decisions d ON d.id = c.latest_deterministic_decision_id
      WHERE c.workspace_id = $1 AND c.id = $2`,
    [s().ctx.workspaceId, target.canonicalJobId],
  );
  return rows[0];
}

async function awaiting(target: StackJob): Promise<Date | null> {
  const { rows } = await s().db.query<{ waiting_since: Date }>(
    `SELECT waiting_since FROM v_job_awaiting_rematch WHERE workspace_id = $1 AND canonical_job_id = $2`,
    [s().ctx.workspaceId, target.canonicalJobId],
  );
  return rows[0]?.waiting_since ?? null;
}

async function tasks(target: StackJob) {
  const { rows } = await s().db.query<{ task_type: string; status: string; repair_action: string | null }>(
    `SELECT task_type, status, repair_action FROM pipeline_tasks WHERE workspace_id = $1 AND payload->>'job_version_id' = $2
      ORDER BY created_at, task_key`,
    [s().ctx.workspaceId, target.jobVersionId],
  );
  return rows;
}

async function queued(target: StackJob): Promise<number> {
  const { rows } = await s().db.query<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM evaluation_queue WHERE workspace_id = $1 AND canonical_job_id = $2`,
    [s().ctx.workspaceId, target.canonicalJobId],
  );
  return rows[0]!.n;
}

async function listedAsWaiting(target: StackJob): Promise<boolean> {
  const { rows } = await s().db.query(
    `SELECT 1 FROM v_job_awaiting_rematch WHERE workspace_id = $1 AND canonical_job_id = $2`,
    [s().ctx.workspaceId, target.canonicalJobId],
  );
  return rows.length > 0;
}

/** A worker pass with nothing to claim for the job: it only keeps the waits. */
async function drainNothing(target: StackJob): Promise<void> {
  await runPipelineStageTaskWorker(s().db, {
    context: s().ctx, seed: false, includeTestFixtures: true, reconcileStalePending: false, heartbeatSeconds: 0,
    minTimeToStartTaskMs: 0, maxTasks: 1, taskTypes: ["DECIDE_RECOMMENDATION"], jobVersionIds: [randomUUID()],
  });
  void target;
}

const decide = (target: StackJob, options: { preserveStoredOutcome?: boolean } = {}) =>
  runRecommendationDecider(s().db, { context: s().ctx, canonicalJobIds: [target.canonicalJobId], ...options });

/** A new, empty requirement set: the next match completes and compares nothing. */
async function emptyRequirements(target: StackJob): Promise<void> {
  const set = await s().db.query<{ id: string }>(
    `INSERT INTO requirement_sets (workspace_id, requirement_identity_id, canonical_job_id, job_version_id, revision_number, source_type)
     SELECT workspace_id, requirement_identity_id, canonical_job_id, job_version_id, revision_number + 1, 'EXTRACTED'
       FROM requirement_sets WHERE id = $1 RETURNING id`,
    [target.requirementSetId],
  );
  await s().db.query(`UPDATE job_versions SET active_requirement_set_id = $2 WHERE id = $1`, [target.jobVersionId, set.rows[0]!.id]);
  await s().db.query(
    `INSERT INTO requirement_extraction_runs (workspace_id, canonical_job_id, job_version_id, requirement_set_id, run_type, status, requirements_extracted, completed_at)
     VALUES ($1, $2, $3, $4, 'DETERMINISTIC', 'COMPLETED', 0, NOW())`,
    [s().ctx.workspaceId, target.canonicalJobId, target.jobVersionId, set.rows[0]!.id],
  );
}

const WITHOUT_EXTRACTION = STAGES.filter((stage) => stage !== "EXTRACT_DETERMINISTIC_REQUIREMENTS");

async function drain(target: StackJob, passes = 5, taskTypes: readonly string[] = WITHOUT_EXTRACTION): Promise<void> {
  for (let pass = 0; pass < passes; pass += 1) {
    await runPipelineStageTaskWorker(s().db, {
      context: s().ctx, seed: true, includeTestFixtures: true, reconcileStalePending: false, heartbeatSeconds: 0,
      minTimeToStartTaskMs: 0, maxTasks: 30, taskTypes: [...taskTypes] as never, jobVersionIds: [target.jobVersionId],
    });
    await s().publishEmbeddings();
  }
}

async function enqueueRerun(target: StackJob, taskType: "APPLY_HARD_GATES" | "EXTRACT_DETERMINISTIC_REQUIREMENTS", flags: Record<string, unknown>) {
  const payload = { canonical_job_id: target.canonicalJobId, job_version_id: target.jobVersionId, ...flags };
  const taskKey = `${taskType}:${target.jobVersionId}:rerun:${randomUUID()}`;
  const intent = createTaskIntentV2({
    workspaceId: s().ctx.workspaceId, taskType, stageVersion: pipelineTaskStageVersion(taskType)!,
    producer: "rerunKeepsResultsTest", requestId: taskKey,
    mode: flags.version_refresh === true ? "ENSURE_CURRENT" : "FORCE_RECOMPUTE", payload,
  });
  await enqueuePipelineTask({ taskType, taskKey, payload, maxAttempts: 8, intent }, s().db, { context: s().ctx });
}

/** The decider's own test of "restored and not re-matched". */
async function restoredAwaiting(target: StackJob): Promise<boolean> {
  const { rows } = await s().db.query<{ waiting: boolean }>(
    `SELECT ${restoredAwaitingRematchSql("c")} AS waiting FROM canonical_jobs c WHERE c.workspace_id = $1 AND c.id = $2`,
    [s().ctx.workspaceId, target.canonicalJobId],
  );
  return rows[0]!.waiting;
}

async function matchesSinceRestore(target: StackJob): Promise<number> {
  const { rows } = await s().db.query<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM match_runs m
      WHERE m.canonical_job_id = $1 AND m.status = 'COMPLETED'
        AND m.started_at > (SELECT MAX(event_at) FROM job_archive_events WHERE canonical_job_id = $1 AND action <> 'ARCHIVED')`,
    [target.canonicalJobId],
  );
  return rows[0]!.n;
}

const noFailures = async (target: StackJob) =>
  expect((await tasks(target)).filter((task) => !["COMPLETED", "PENDING", "BLOCKED_DEPENDENCY"].includes(task.status))).toEqual([]);

describe.skipIf(skipReal)("a re-run never clears a result (PostgreSQL)", { timeout: 120_000 }, () => {
  beforeAll(async () => { stack = await openPipelineStack(databaseUrl, "rerun_keeps"); await s().publishEmbeddings(); }, 180_000);
  afterAll(async () => { await stack?.close(); });

  it("a waiting job keeps its stored score and outcome, gets a current decision, is marked, and a second run changes nothing", async () => {
    const target = await waitingJob("unchanged");
    const before = await stored(target);

    expect(await decide(target)).toMatchObject({ errors: 0, decisionsInserted: 1 });
    const after = await stored(target);
    expect(after).toEqual({ ...before, completeness: after.completeness, decision: after.decision });
    expect(after.completeness).not.toBeNull();
    const decision = (await latestDecision(target))!;
    expect(decision).toMatchObject({ decider_version: DECIDER_VERSION, outcome: "PRIORITY", eligibility: "ELIGIBLE" });
    expect(decision.json.inputs).toMatchObject({ requirement_score: null, coverage_score: null });
    expect(decision.json.outputs).toMatchObject({ recommendation_requirement_score: 0.9, recommendation_coverage_score: 0.8 });
    expect(decision.json.trace.notes).toEqual(expect.arrayContaining(["awaiting_rematch", "stored_score_carried", "kept_outcome:PRIORITY"]));
    expect(await awaiting(target)).not.toBeNull();

    expect(await decide(target)).toMatchObject({ errors: 0, decisionsInserted: 0 });
    expect(await stored(target)).toEqual(after);
  });

  it.each([
    ["a closed posting", `UPDATE job_versions SET availability_status = 'CLOSED' WHERE canonical_job_id = $1`, "INELIGIBLE", "SKIP"],
    ["a fact needing verification", `UPDATE canonical_jobs SET gate_decision = 'NEEDS_VERIFICATION' WHERE id = $1`, "VERIFY", "REVIEW"],
    ["no matching lane", `UPDATE canonical_jobs SET routing_disposition = 'POLICY_NO_MATCH' WHERE id = $1`, "ELIGIBLE", "SKIP"],
  ])("%s is still written to a waiting job, and the score stays", async (label, change, eligibility, outcome) => {
    const target = await waitingJob(`override-${label.replaceAll(" ", "-")}`);
    await s().db.query(change, [target.canonicalJobId]);
    expect((await decide(target)).errors).toBe(0);
    expect(await stored(target)).toMatchObject({ score: 0.9, coverage: 0.8, eligibility, outcome });
    expect(await latestDecision(target)).toMatchObject({ decider_version: DECIDER_VERSION, eligibility, outcome });
  });

  /** A query of the dashboard, read from streamlit_app.py itself so the test runs what the owner's screen runs. */
  function dashboardQuery(name: string): string {
    const source = readFileSync("streamlit_app.py", "utf8").replaceAll("\r\n", "\n");
    const found = new RegExp(`^${name} = """([\\s\\S]*?)"""`, "m").exec(source);
    if (!found) throw new Error(`streamlit_app.py has no ${name}.`);
    let index = 0;
    return found[1]!.replace(/%s/g, () => `$${++index}`);
  }

  it("the dashboard counts a waiting job in its status bucket and in the hidden Review count", async () => {
    const target = await waitingJob("dashboard-count", "REVIEW");
    // The dashboard's one grouped read: parameters are the passed-date ids and the workspace.
    const count = async (): Promise<Record<string, { job_count: number; waiting_count: number }>> => {
      const { rows } = await s().db.query<{ status_bucket: string; job_count: number; waiting_count: number }>(
        dashboardQuery("STATUS_BUCKET_COUNTS_QUERY"), [[], s().ctx.workspaceId]);
      return Object.fromEntries(rows.map((row) => [row.status_bucket, row]));
    };
    const bucket = await s().db.query<{ status_bucket: string }>(
      `SELECT status_bucket FROM v_job_status_buckets_scoped WHERE workspace_id = $1 AND canonical_job_id::text = $2`,
      [s().ctx.workspaceId, target.canonicalJobId]);
    const counted = (await count())[bucket.rows[0]!.status_bucket]!;
    expect(counted.waiting_count).toBeGreaterThanOrEqual(1);
    // Each bucket's waiting number is the number of its own rows that the waiting view holds; no row is doubled.
    const own = await s().db.query<{ job_count: number; waiting_count: number }>(
      `SELECT COUNT(*)::int AS job_count,
              COUNT(*) FILTER (WHERE canonical_job_id::text IN
                (SELECT canonical_job_id::text FROM v_job_awaiting_rematch WHERE workspace_id = $1))::int AS waiting_count
         FROM v_job_status_buckets_scoped WHERE workspace_id = $1 AND status_bucket = $2`,
      [s().ctx.workspaceId, bucket.rows[0]!.status_bucket]);
    expect(counted).toMatchObject(own.rows[0]!);
    const archived = await s().db.query<{ archived_count: number; rematch_waiting_count: number }>(
      dashboardQuery("ARCHIVED_JOB_COUNT_QUERY"), [s().ctx.workspaceId]);
    expect(archived.rows[0]!.rematch_waiting_count).toBeLessThanOrEqual(archived.rows[0]!.archived_count);
    const hidden = async () => (await s().db.query<{ awaiting_count: number; rematch_waiting_count: number }>(
      dashboardQuery("REVIEW_AWAITING_AVAILABILITY_COUNT_QUERY"), [s().ctx.workspaceId])).rows[0]!;
    const hiddenBefore = await hidden();
    expect(hiddenBefore.rematch_waiting_count).toBeGreaterThanOrEqual(1);
    await s().db.query(dashboardQuery("TRACK_AWAITING_AVAILABILITY_COUNT_QUERY"), [s().ctx.workspaceId]);

    // A settled job leaves the counts with its mark.
    await s().db.query(`UPDATE canonical_jobs SET routing_disposition = 'POLICY_NO_MATCH' WHERE id = $1`, [target.canonicalJobId]);
    expect(await listedAsWaiting(target)).toBe(false);
    expect((await hidden()).rematch_waiting_count).toBe(hiddenBefore.rematch_waiting_count - 1);
  });

  it("an API list row says that its job waits, and since when", async () => {
    const waiting = await waitingJob("api-mark");
    const settled = await job("api-mark-none");
    expect((await decide(waiting)).errors).toBe(0);
    const rows = await markAwaitingRematch(s().db, s().ctx.workspaceId,
      [{ canonical_job_id: waiting.canonicalJobId }, { canonical_job_id: settled.canonicalJobId }]);
    expect(rows[0]).toMatchObject({ awaiting_rematch: true });
    expect(rows[0]!.awaiting_rematch_since).toBe((await awaiting(waiting))!.toISOString());
    expect(rows[1]).toMatchObject({ awaiting_rematch: false, awaiting_rematch_since: null });
  });

  const passClosingDate = (target: StackJob, interval: string) =>
    s().db.query(`UPDATE job_versions SET source_expires_at = NOW() + $2::interval WHERE canonical_job_id = $1`,
      [target.canonicalJobId, interval]);
  const availabilityCheck = async (target: StackJob) =>
    (await s().db.query<{ readiness: any }>(
      `SELECT d.readiness_json AS readiness FROM canonical_jobs c JOIN deterministic_decisions d ON d.id = c.latest_deterministic_decision_id
        WHERE c.id = $1`, [target.canonicalJobId])).rows[0]!.readiness.checks.find((check: any) => check.key === "AVAILABILITY");

  it("a passed closing date needs verification and never changes a stored outcome to Skip", async () => {
    const target = await waitingJob("closing-date-passed");
    await passClosingDate(target, "-1 hour");
    expect((await decide(target)).errors).toBe(0);
    expect(await stored(target)).toMatchObject({ score: 0.9, eligibility: "ELIGIBLE", outcome: "PRIORITY" });
    expect(await availabilityCheck(target)).toMatchObject({ status: "NEEDS_VERIFICATION", reason_code: "CLOSING_DATE_PASSED" });
  });

  it("a date passing after a decision writes a new decision, and a readiness result does not outlive a date ahead", async () => {
    const target = await waitingJob("closing-date-ahead");
    await s().db.query(
      `UPDATE job_versions SET availability_status = 'OPEN', availability_verified_at = NOW(),
              availability_recheck_at = NOW() + INTERVAL '7 days', source_expires_at = NOW() + INTERVAL '2 days'
        WHERE canonical_job_id = $1`, [target.canonicalJobId]);
    // The stored source evidence, when there is one, states its own window; the job version's is used otherwise.
    expect((await decide(target)).errors).toBe(0);
    const ahead = await availabilityCheck(target);
    expect(new Date(ahead.expires_at).getTime()).toBeLessThanOrEqual(Date.now() + 2 * 24 * 3_600_000);
    await passClosingDate(target, "-1 hour");
    expect(await decide(target)).toMatchObject({ errors: 0, decisionsInserted: 1 });
    expect(await availabilityCheck(target)).toMatchObject({ reason_code: "CLOSING_DATE_PASSED" });
    expect(await stored(target)).toMatchObject({ eligibility: "ELIGIBLE", outcome: "PRIORITY" });
  });

  // The owner's clearing rule, row by row, for each way a job can wait.
  type Waiting = "a stale match" | "a restore" | "a lift";

  async function waitingBy(way: Waiting): Promise<StackJob> {
    if (way === "a stale match") {
      const target = await waitingJob(`row-stale-${randomUUID().slice(0, 8)}`);
      await decide(target);
      return target;
    }
    if (way === "a restore") {
      const target = await job(`row-restore-${randomUUID().slice(0, 8)}`);
      await drain(target);
      await storeResult(target, "REVIEW");
      await RESTORE_PATHS[0]![1](target);
      await decide(target);
      return target;
    }
    const target = await lifted();
    await storeResult(target, "REVIEW", "PREQUALIFIED");
    await decide(target);
    return target;
  }

  const sql = (target: StackJob, statement: string) => s().db.query(statement, [target.canonicalJobId]);
  const CLOSED = `UPDATE job_versions SET availability_status = 'CLOSED' WHERE canonical_job_id = $1`;
  /** A hand check that read the closure from page wording and asked for it to be checked by hand. */
  async function closedByPageWording(target: StackJob): Promise<void> {
    await sql(target, `UPDATE job_versions SET availability_status = 'CLOSED', availability_verified_at = NOW() WHERE canonical_job_id = $1`);
    await s().db.query(
      `INSERT INTO job_availability_recheck_events (workspace_id, canonical_job_id, job_version_id, read_kind, outcome, decision,
         reason_code, consecutive_absent_reads_after, cannot_tell_attempts_after, details, occurred_at)
       SELECT $1, $2, $3, 'PAGE', 'CLOSED_BY_PAGE', 'MARK_CLOSED', 'SYNTHETIC_PAGE_WORDING', 0, 0, '{"check_by_hand": "true"}'::jsonb,
              availability_verified_at FROM job_versions WHERE id = $3`,
      [s().ctx.workspaceId, target.canonicalJobId, target.jobVersionId]);
  }
  const gateRejects = async (target: StackJob) => {
    await place(target, "ONSITE", "London");
    await runHardGates(s().db, { context: s().ctx, canonicalJobIds: [target.canonicalJobId], reprocess: true });
  };
  const remove = (target: StackJob) =>
    sql(target, `UPDATE canonical_jobs SET processing_state = 'MANUALLY_REMOVED', processing_status = 'MANUALLY_REMOVED' WHERE id = $1`);
  const archiveFor = (reason: string) => (target: StackJob) =>
    archive(target, reason, "AUTHORITATIVE_PUBLICATION_DATE");

  const CLEARING: Array<[string, boolean, (target: StackJob) => Promise<unknown>]> = [
    ["a confirmed closure", false, (target) => sql(target, CLOSED)],
    ["a closure read from page wording alone", true, closedByPageWording],
    ["a passed closing date", true, (target) => sql(target, `UPDATE job_versions SET source_expires_at = NOW() - INTERVAL '1 hour' WHERE canonical_job_id = $1`)],
    ["a real hard reject", false, gateRejects],
    ["the owner's removal", false, remove],
    ["an archive for its age", true, archiveFor("JOB_OLDER_THAN_THREE_CALENDAR_MONTHS")],
    ["an archive for a posting that cannot be confirmed", true, archiveFor("POSTING_NOT_CONFIRMABLE")],
    ["an archive and then a confirmed closure", false, async (target) => {
      await archive(target, "JOB_OLDER_THAN_THREE_CALENDAR_MONTHS", "AUTHORITATIVE_PUBLICATION_DATE");
      await sql(target, CLOSED);
    }],
    ["an archive and then the owner's removal", false, async (target) => {
      await archive(target, "JOB_OLDER_THAN_THREE_CALENDAR_MONTHS", "AUTHORITATIVE_PUBLICATION_DATE");
      await remove(target);
    }],
  ];

  it.each((["a stale match", "a restore", "a lift"] as const).flatMap((way) =>
    CLEARING.map(([event, stays, apply]) => [way, event, stays ? "keeps" : "clears", stays, apply] as const)))(
    "waiting through %s: %s %s the mark", async (way, _event, _verb, stays, apply) => {
      const target = await waitingBy(way);
      expect(await listedAsWaiting(target)).toBe(true);
      await apply(target);
      // The decider runs on the new facts, as a pass would; it leaves archived and removed jobs alone.
      expect((await decide(target)).errors).toBe(0);
      expect(await listedAsWaiting(target)).toBe(stays);
    }, 180_000);

  it("a no-match verdict recorded after a restore clears the mark, an earlier one does not", async () => {
    const target = await waitingBy("a restore");
    await sql(target, `UPDATE canonical_jobs SET routing_disposition = 'POLICY_NO_MATCH' WHERE id = $1`);
    expect(await listedAsWaiting(target)).toBe(true);
    const payload = JSON.stringify({ canonical_job_id: target.canonicalJobId, job_version_id: target.jobVersionId });
    await s().db.query(
      `UPDATE pipeline_tasks SET status = 'COMPLETED', completed_at = NOW(), repair_action = NULL
        WHERE id = (SELECT id FROM pipeline_tasks WHERE task_type = 'ROUTE_LANE' AND payload->>'job_version_id' = ($1::jsonb)->>'job_version_id' LIMIT 1)`,
      [payload]);
    expect(await listedAsWaiting(target)).toBe(false);
  }, 180_000);

  it("a job archived while it did not wait does not start to wait in the archive", async () => {
    const target = await job(`row-archived-quiet-${randomUUID().slice(0, 8)}`);
    await drain(target);
    await archive(target, "JOB_OLDER_THAN_THREE_CALENDAR_MONTHS", "AUTHORITATIVE_PUBLICATION_DATE");
    await sql(target, `UPDATE canonical_jobs SET latest_match_run_id = NULL, recommendation_requirement_score = 0.9 WHERE id = $1`);
    expect(await listedAsWaiting(target)).toBe(false);
  }, 180_000);

  it("past the limit: an archived job is outside the count, a named reason is reported apart, and any other job fails", async () => {
    const check = () => jobsAwaitingRematchOverLimit(s().db, s().ctx.workspaceId);
    const target = await waitingBy("a stale match");
    await sql(target, `UPDATE job_rematch_waits SET waiting_since = NOW() - INTERVAL '8 days' WHERE canonical_job_id = $1`);
    expect((await check()).sample).toContain(target.canonicalJobId);
    const named = (await check()).reportedNotCounted?.POSTING_CONTENT_INCOMPLETE ?? 0;

    // A verification that cannot be routed, with no check put to the owner, has nothing for her to answer: still fails.
    await sql(target, `UPDATE canonical_jobs SET processing_state = 'NEEDS_VERIFICATION', processing_status = 'NEEDS_VERIFICATION',
                              rejection_reason = 'NEEDS_VERIFICATION_WORK_AUTHORIZATION, NEEDS_VERIFICATION' WHERE id = $1`);
    expect((await check()).sample).toContain(target.canonicalJobId);

    await sql(target, `UPDATE canonical_jobs SET description_quality_status = 'INCOMPLETE' WHERE id = $1`);
    const incomplete = await check();
    expect(incomplete.sample).not.toContain(target.canonicalJobId);
    expect(incomplete.reportedNotCounted).toEqual({ POSTING_CONTENT_INCOMPLETE: named + 1 });

    await sql(target, `UPDATE canonical_jobs SET description_quality_status = 'COMPLETE' WHERE id = $1`);
    await archive(target, "JOB_OLDER_THAN_THREE_CALENDAR_MONTHS", "AUTHORITATIVE_PUBLICATION_DATE");
    expect(await listedAsWaiting(target)).toBe(true);
    expect((await check()).sample).not.toContain(target.canonicalJobId);
  }, 180_000);

  /** A waiting job the gate left needing verification, past the limit, with the given codes. */
  async function needingVerification(codes: string): Promise<StackJob> {
    const target = await waitingBy("a stale match");
    await place(target, "UNKNOWN", "Singapore");
    await runHardGates(s().db, { context: s().ctx, canonicalJobIds: [target.canonicalJobId], reprocess: true });
    await s().db.query(`UPDATE canonical_jobs SET rejection_reason = $2 WHERE id = $1`, [target.canonicalJobId, codes]);
    await s().db.query(`UPDATE job_rematch_waits SET waiting_since = NOW() - INTERVAL '8 days' WHERE canonical_job_id = $1`,
      [target.canonicalJobId]);
    return target;
  }

  /** A check put to the owner on the job's latest gate decision, not yet answered. */
  async function openCheck(target: StackJob): Promise<void> {
    const question = await s().db.query<{ id: string }>(
      `INSERT INTO verification_questions (workspace_id, question_key, category, question_text)
       VALUES ($1, $2, 'WORK_AUTHORIZATION', 'Synthetic zebra question?') RETURNING id`,
      [s().ctx.workspaceId, `synthetic-${randomUUID()}`]);
    await s().db.query(
      `INSERT INTO verification_question_job_links (workspace_id, verification_question_id, canonical_job_id, job_version_id, gate_decision_id)
       SELECT $1, $2, $3, $4, id FROM gate_decisions WHERE canonical_job_id = $3 ORDER BY created_at DESC, id DESC LIMIT 1`,
      [s().ctx.workspaceId, question.rows[0]!.id, target.canonicalJobId, target.jobVersionId]);
  }

  const overLimit = () => jobsAwaitingRematchOverLimit(s().db, s().ctx.workspaceId);
  const waitingOnOwner = async () => (await overLimit()).reportedNotCounted?.AWAITING_OWNER_CHECK ?? 0;

  it("a job waiting on the owner's unanswered check is counted by name and does not fail the 7-day check", async () => {
    const target = await needingVerification("NEEDS_VERIFICATION_WORK_AUTHORIZATION, NEEDS_VERIFICATION");
    const before = await overLimit();
    expect(before.sample).toContain(target.canonicalJobId);
    const named = await waitingOnOwner();

    await openCheck(target);
    const after = await overLimit();
    expect(after.sample).not.toContain(target.canonicalJobId);
    expect(after.total).toBe(before.total - 1);
    expect(await waitingOnOwner()).toBe(named + 1);
    expect(await listedAsWaiting(target)).toBe(true);

    // Counted by name also before the limit, as every job that carries a reason is.
    await s().db.query(`UPDATE job_rematch_waits SET waiting_since = NOW() WHERE canonical_job_id = $1`, [target.canonicalJobId]);
    expect(await waitingOnOwner()).toBe(named + 1);

    // Answered, and still not re-matched: the name goes and the limit applies again.
    await s().db.query(`UPDATE job_rematch_waits SET waiting_since = NOW() - INTERVAL '8 days' WHERE canonical_job_id = $1`,
      [target.canonicalJobId]);
    await s().db.query(`UPDATE verification_question_job_links SET status = 'RESOLVED' WHERE canonical_job_id = $1`, [target.canonicalJobId]);
    expect((await overLimit()).sample).toContain(target.canonicalJobId);
    expect(await waitingOnOwner()).toBe(named);
  }, 180_000);

  it("an open check on a job that is matched anyway is no reason: it still fails the 7-day check", async () => {
    const target = await needingVerification("NEEDS_VERIFICATION_OFFICE_DAYS, NEEDS_VERIFICATION");
    await openCheck(target);
    expect((await overLimit()).sample).toContain(target.canonicalJobId);
  }, 180_000);

  it.each(["NEEDS_MANUAL_REVIEW", "PROCESSING_ERROR"])("a waiting job in %s has no named reason and fails the 7-day check", async (state) => {
    const target = await waitingBy("a stale match");
    await s().db.query(`UPDATE canonical_jobs SET processing_state = $2, processing_status = $2 WHERE id = $1`, [target.canonicalJobId, state]);
    await s().db.query(`UPDATE job_rematch_waits SET waiting_since = NOW() - INTERVAL '8 days' WHERE canonical_job_id = $1`,
      [target.canonicalJobId]);
    expect((await overLimit()).sample).toContain(target.canonicalJobId);
  }, 180_000);

  it("the view calls a verification routable exactly where the stage seeds do", async () => {
    const view = readFileSync("migrations/128_awaiting_rematch_clearing_rule.sql", "utf8");
    const listed = (pattern: RegExp) => [...pattern.exec(view)![1]!.matchAll(/'([A-Z_]+)'/g)].map((match) => match[1]);
    expect(listed(/<@ ARRAY\[([^\]]*)\]/)).toEqual([...ROUTABLE_WORKABILITY_VERIFICATION_CODES]);
    const required = ROUTABLE_WORKABILITY_VERIFICATION_CODES.filter((code) =>
      isRoutableWorkabilityVerification("NEEDS_VERIFICATION", [code]));
    expect(listed(/&& ARRAY\[([^\]]*)\]/).sort()).toEqual([...required].sort());
  });

  it("the clock of a restored job does not count the time it spent in the archive", async () => {
    const target = await waitingBy("a stale match");
    await sql(target, `UPDATE job_rematch_waits SET waiting_since = NOW() - INTERVAL '30 days' WHERE canonical_job_id = $1`);
    await archive(target, "JOB_OLDER_THAN_THREE_CALENDAR_MONTHS", "AUTHORITATIVE_PUBLICATION_DATE");
    await restoreArchivedJob(s().db, { workspaceId: s().ctx.workspaceId, canonicalJobId: target.canonicalJobId, actor: "user:test", reason: "synthetic restore", context: s().ctx });
    expect((await awaiting(target))!.getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect((await jobsAwaitingRematchOverLimit(s().db, s().ctx.workspaceId)).sample).not.toContain(target.canonicalJobId);
  }, 180_000);

  it("a real hard reject by the gate clears the stored score and ends at Skip", async () => {
    const target = await waitingJob("hard-reject");
    await s().db.query(`UPDATE canonical_jobs SET workplace_type = 'ONSITE', location = 'London', location_summary = 'London' WHERE id = $1`,
      [target.canonicalJobId]);
    expect(await runHardGates(s().db, { context: s().ctx, canonicalJobIds: [target.canonicalJobId], reprocess: true }))
      .toMatchObject({ errors: 0, hardRejected: 1 });
    expect(await stored(target)).toMatchObject({ score: null, coverage: null, completeness: null, outcome: null, eligibility: null });
    expect((await decide(target)).errors).toBe(0);
    expect(await stored(target)).toMatchObject({ score: null, coverage: null, eligibility: "INELIGIBLE", outcome: "SKIP" });
  });

  it("an old match score is never used for a new decision, whatever the gate says", async () => {
    const target = await job("old-score");
    await s().db.query(
      `UPDATE canonical_jobs SET gate_decision = 'NEEDS_VERIFICATION', deterministic_match_score = 95, deterministic_match_coverage = 90 WHERE id = $1`,
      [target.canonicalJobId],
    );
    expect((await decide(target)).errors).toBe(0);
    expect(await stored(target)).toMatchObject({ score: null, coverage: null });
    expect((await latestDecision(target))!.json.inputs).toMatchObject({ requirement_score: null, coverage_score: null });
    expect(await awaiting(target)).toBeNull();
  });

  it("a kept outcome is never queued for AI, also when the queue's own match test would accept the match", async () => {
    const target = await job("no-ai");
    await drain(target);
    // Whatever the pipeline decided, leave an AI-eligible stored result behind.
    await storeResult(target, "PRIORITY");
    await s().db.query(`DELETE FROM evaluation_queue WHERE canonical_job_id = $1`, [target.canonicalJobId]);
    // The decider treats a match without a context fingerprint as not current; the queue's query alone does not.
    await s().db.query(`UPDATE match_runs SET context_fingerprint = NULL WHERE canonical_job_id = $1`, [target.canonicalJobId]);
    expect((await decide(target)).errors).toBe(0);
    expect((await latestDecision(target))!.json.trace.notes).toContain("awaiting_rematch");
    expect(await stored(target)).toMatchObject({ eligibility: "ELIGIBLE", outcome: "PRIORITY" });
    await runExplanationQueueEnqueuer(s().db, { context: s().ctx, jobVersionIds: [target.jobVersionId] });
    expect(await queued(target)).toBe(0);

    // Positive control: with a current match, the same job in the same setup is queued.
    await s().db.query(`UPDATE match_runs SET context_fingerprint = 'current-again' WHERE canonical_job_id = $1`, [target.canonicalJobId]);
    await s().db.query(`UPDATE canonical_jobs SET deterministic_match_score = 95, deterministic_match_coverage = 100, profile_match_status = 'POSITIVE_MATCH' WHERE id = $1`,
      [target.canonicalJobId]);
    expect((await decide(target)).errors).toBe(0);
    expect((await latestDecision(target))!.json.trace.notes).not.toContain("stored_score_carried");
    expect(await stored(target)).toMatchObject({ eligibility: "ELIGIBLE", policy: TEST_SCORE_POLICY });
    expect(["PRIORITY", "REVIEW"]).toContain((await stored(target)).outcome);
    await runExplanationQueueEnqueuer(s().db, { context: s().ctx, jobVersionIds: [target.jobVersionId] });
    expect(await queued(target)).toBe(1);

    // A closing date that passes: the waiting row is not claimed, the job keeps its state, and no new row is made.
    const claimable = async () => (await selectEligibleEvaluationQueueRows(s().db, {
      workspaceId: s().ctx.workspaceId, jobVersionIds: [target.jobVersionId],
    })).length;
    expect(await claimable()).toBe(1);
    const before = await stored(target);
    await s().db.query(`UPDATE job_versions SET source_expires_at = NOW() WHERE id = $1`, [target.jobVersionId]);
    expect(await claimable()).toBe(0);
    const hiddenCheck = async () => (await closingDateJobsInListOrQueue(s().db, s().ctx.workspaceId)).sample
      .filter((id) => id === `evaluation_queue:${target.canonicalJobId}`);
    // Queued before the date: allowed. A row dated after it is a violation.
    expect(await hiddenCheck()).toEqual([]);
    await s().db.query(`UPDATE evaluation_queue SET enqueued_at = NOW() + INTERVAL '1 second' WHERE canonical_job_id = $1`, [target.canonicalJobId]);
    expect(await hiddenCheck()).toHaveLength(1);
    await s().db.query(`DELETE FROM evaluation_queue WHERE canonical_job_id = $1`, [target.canonicalJobId]);
    await runExplanationQueueEnqueuer(s().db, { context: s().ctx, jobVersionIds: [target.jobVersionId] });
    expect(await queued(target)).toBe(0);
    expect(await stored(target)).toEqual(before);
  });

  it("an enqueue task that runs while the job is hidden is reopened after a re-check opens it, and the job is queued", async () => {
    const target = await job("hidden-enqueue");
    await drain(target);
    await storeResult(target, "PRIORITY");
    await s().db.query(
      `UPDATE canonical_jobs SET deterministic_match_score = 95, deterministic_match_coverage = 100, profile_match_status = 'POSITIVE_MATCH' WHERE id = $1`,
      [target.canonicalJobId]);
    expect((await decide(target)).errors).toBe(0);
    await s().db.query(`DELETE FROM evaluation_queue WHERE canonical_job_id = $1`, [target.canonicalJobId]);
    await s().db.query(`DELETE FROM pipeline_tasks WHERE task_type = 'ENQUEUE_EXPLANATION' AND payload->>'job_version_id' = $1`,
      [target.jobVersionId]);
    await seedRecoverablePipelineTasks(s().db, {
      context: s().ctx, taskTypes: ["ENQUEUE_EXPLANATION"], jobVersionIds: [target.jobVersionId], includeTestFixtures: true,
    });
    const enqueueTasks = async () => (await tasks(target)).filter((task) => task.task_type === "ENQUEUE_EXPLANATION");
    expect(await enqueueTasks()).toMatchObject([{ status: "PENDING" }]);

    // Hide, then run.
    await s().db.query(`UPDATE job_versions SET source_expires_at = NOW() WHERE id = $1`, [target.jobVersionId]);
    await runPipelineStageTaskWorker(s().db, {
      context: s().ctx, seed: false, includeTestFixtures: true, reconcileStalePending: false, heartbeatSeconds: 0,
      minTimeToStartTaskMs: 0, maxTasks: 5, taskTypes: ["ENQUEUE_EXPLANATION"], jobVersionIds: [target.jobVersionId],
    });
    expect(await enqueueTasks()).toMatchObject([{ status: "COMPLETED", repair_action: "SKIPPED_CLOSING_DATE_PASSED" }]);
    expect(await queued(target)).toBe(0);

    // Reopen: a real re-check reads the posting open (the page read is injected).
    const recheck = await runAvailabilityRecheck(s().db as never, s().ctx,
      { canonical_job_id: target.canonicalJobId, job_version_id: target.jobVersionId, cycle_started_at: new Date().toISOString() },
      null, {
        fetchJobContent: async () => ({ kind: "COMPLETE", posting: { availability: "OPEN", workplaceType: "UNKNOWN", location: null } }) as never,
        refreshSourceEvidence: async () => { throw new Error("No feed read in this test."); },
        createFeedAdapter: () => null,
        requestsPerMinute: async () => null,
        throttle: new HostThrottle(() => 0, async () => undefined),
        now: () => new Date(),
      });
    expect(recheck).toMatchObject({ status: "RECORDED", action: "MARK_OPEN" });

    // Queued.
    await drain(target, 3, STAGES);
    expect(await queued(target)).toBe(1);
  });

  it("a terminal unmatched job already stored Skip for a passed date is no outcome conflict", async () => {
    const target = await waitingJob("terminal-no-lane", "SKIP", "UNMATCHED");
    await s().db.query(
      `UPDATE canonical_jobs SET recommendation_eligibility = 'INELIGIBLE', routing_disposition = 'POLICY_NO_MATCH',
              recommendation_requirement_score = NULL, recommendation_coverage_score = NULL WHERE id = $1`,
      [target.canonicalJobId]);
    await s().db.query(`UPDATE job_versions SET source_expires_at = NOW() - INTERVAL '1 hour' WHERE id = $1`, [target.jobVersionId]);
    expect(await decide(target, { preserveStoredOutcome: true })).toMatchObject({ errors: 0, outcomeConflicts: 0 });
    expect(await stored(target)).toMatchObject({ eligibility: "INELIGIBLE", outcome: "SKIP" });
  });

  it("the career-track cap applies to a kept outcome", async () => {
    const target = await waitingJob("track-cap");
    // A title that matches no career track cannot be a priority match.
    await s().db.query(`UPDATE canonical_jobs SET normalized_title = 'synthetic zebra keeper' WHERE id = $1`, [target.canonicalJobId]);
    expect((await decide(target)).errors).toBe(0);
    expect(await stored(target)).toMatchObject({ score: 0.9, eligibility: "ELIGIBLE", outcome: "REVIEW" });
    expect((await latestDecision(target))!.json.trace.notes).toContain("kept_outcome_override:career_track_cap");
  });

  it("a result changed by another stage gets its own decision: the pointer never names a decision with another outcome", async () => {
    const target = await waitingJob("carried-identity");
    expect(await decide(target)).toMatchObject({ errors: 0, decisionsInserted: 1 });
    // As the lane router or the matcher would, with every other input of the decision unchanged.
    await s().db.query(`UPDATE canonical_jobs SET recommendation_outcome = 'TRACK' WHERE id = $1`, [target.canonicalJobId]);
    expect(await decide(target)).toMatchObject({ errors: 0, decisionsInserted: 1 });
    expect(await stored(target)).toMatchObject({ outcome: "TRACK" });
    expect(await latestDecision(target)).toMatchObject({ outcome: "TRACK" });
  });

  it("a terminal job that waits is stamped without any result column changing", async () => {
    const target = await waitingJob("terminal", "SKIP", "UNMATCHED");
    const before = await stored(target);
    expect(await decide(target, { preserveStoredOutcome: true })).toMatchObject({ errors: 0, outcomeConflicts: 0, decisionsInserted: 1 });
    const after = await stored(target);
    expect(after).toEqual({ ...before, decision: after.decision });
    expect(after.decision).not.toBeNull();
  });

  const flagged = async (target: StackJob) =>
    (await jobsAwaitingRematchOverLimit(s().db, s().ctx.workspaceId)).sample.includes(target.canonicalJobId);
  const waitedDays = (target: StackJob, days: number) => s().db.query(
    `UPDATE job_rematch_waits SET waiting_since = NOW() - make_interval(days => $3) WHERE workspace_id = $1 AND canonical_job_id = $2`,
    [s().ctx.workspaceId, target.canonicalJobId, days],
  );

  it("the clock starts when the job begins to wait: a match that is weeks old does not count", async () => {
    const target = await waitingJob("clock-start");
    await s().db.query(
      `UPDATE canonical_jobs SET created_at = NOW() - INTERVAL '60 days', recommendation_decided_at = NOW() - INTERVAL '45 days' WHERE id = $1`,
      [target.canonicalJobId],
    );
    await s().db.query(
      `INSERT INTO match_runs (workspace_id, canonical_job_id, job_version_id, profile_version_id, requirement_set_id, job_content_hash,
                               context_fingerprint, status, requirement_count, matched_count, coverage_score, overall_match_score, started_at, completed_at)
       VALUES ($1, $2, $3, $4, $5, 'an-earlier-content', 'weeks-old', 'COMPLETED', 1, 1, 100, 90, NOW() - INTERVAL '45 days', NOW() - INTERVAL '45 days')`,
      [s().ctx.workspaceId, target.canonicalJobId, target.jobVersionId, s().profileVersionId, target.requirementSetId],
    );
    await s().db.query(
      `UPDATE canonical_jobs SET latest_match_run_id = (SELECT id FROM match_runs WHERE canonical_job_id = $1) WHERE id = $1`,
      [target.canonicalJobId],
    );
    // Waiting, but no start recorded yet: listed, not flagged.
    expect(await listedAsWaiting(target)).toBe(true);
    expect(await awaiting(target)).toBeNull();
    expect(await flagged(target)).toBe(false);

    const before = Date.now();
    expect((await decide(target)).errors).toBe(0);
    const since = (await awaiting(target))!;
    expect(since.getTime()).toBeGreaterThan(before - 60_000);
    expect(await flagged(target)).toBe(false);
  });

  it("the limit is seven days: a wait of six days is not flagged, a wait of seven is", async () => {
    expect(AWAITING_REMATCH_LIMIT_DAYS).toBe(7);
    const target = await waitingJob("clock-limit");
    expect((await decide(target)).errors).toBe(0);
    await waitedDays(target, 6);
    expect(await flagged(target)).toBe(false);
    await waitedDays(target, 7);
    expect(await flagged(target)).toBe(true);
  });

  it("a job that has waited past the limit is flagged; later passes never move its start, and leaving clears it", async () => {
    const target = await waitingJob("clock-over");
    await drainNothing(target);
    expect(await awaiting(target)).not.toBeNull();
    await waitedDays(target, 8);
    const since = (await awaiting(target))!;
    expect(await flagged(target)).toBe(true);

    expect((await decide(target)).errors).toBe(0);
    await drainNothing(target);
    expect((await awaiting(target))!.getTime()).toBe(since.getTime());
    expect(await flagged(target)).toBe(true);

    // It leaves (here: no matching lane settles it), and a later wait starts a new clock.
    await s().db.query(`UPDATE canonical_jobs SET routing_disposition = 'POLICY_NO_MATCH' WHERE id = $1`, [target.canonicalJobId]);
    await drainNothing(target);
    const rows = await s().db.query(`SELECT 1 FROM job_rematch_waits WHERE canonical_job_id = $1`, [target.canonicalJobId]);
    expect(rows.rows).toEqual([]);
    await s().db.query(`UPDATE canonical_jobs SET routing_disposition = NULL WHERE id = $1`, [target.canonicalJobId]);
    await drainNothing(target);
    expect((await awaiting(target))!.getTime()).toBeGreaterThan(since.getTime());
    expect(await flagged(target)).toBe(false);
  });

  // The four faults the reviewers found in "write nothing", each as a worker chain.
  it("fault 1: a match that compared nothing becomes Track, keeps the score and never dead-letters an AI task", async () => {
    const target = await job("nothing-compared");
    await storeResult(target, "PRIORITY", "PREQUALIFIED");
    await emptyRequirements(target);
    await drain(target);
    expect(await stored(target)).toMatchObject({ score: 0.9, coverage: 0.8, eligibility: "ELIGIBLE", outcome: "TRACK" });
    expect(await latestDecision(target)).toMatchObject({ decider_version: DECIDER_VERSION, outcome: "TRACK" });
    expect((await latestDecision(target))!.json.trace.notes).not.toContain("awaiting_rematch");
    expect((await tasks(target)).filter((task) => task.task_type === "ENQUEUE_EXPLANATION")).toEqual([]);
    await noFailures(target);
    expect(await queued(target)).toBe(0);
    expect(await awaiting(target)).toBeNull();
  }, 120_000);

  it("fault 2: a waiting job is decided once under the current decider version, not reopened every run", async () => {
    const target = await waitingJob("routing-deferred", "REVIEW", "ROUTING_DEFERRED");
    await s().db.query(`UPDATE canonical_jobs SET routing_disposition = 'TECHNICAL_DEFERRED' WHERE id = $1`, [target.canonicalJobId]);
    expect((await decide(target)).errors).toBe(0);
    // As if an earlier decider version had stamped it.
    await s().db.query(`ALTER TABLE deterministic_decisions DISABLE TRIGGER USER`);
    await s().db.query(`UPDATE deterministic_decisions SET decider_version = 'recommendation_decider_v1', context_fingerprint = $2 WHERE canonical_job_id = $1`,
      [target.canonicalJobId, `old-${randomUUID()}`]);
    await s().db.query(`ALTER TABLE deterministic_decisions ENABLE TRIGGER USER`);

    const work = async () => {
      await seedRecoverablePipelineTasks(s().db, {
        context: s().ctx, taskTypes: ["DECIDE_RECOMMENDATION"], jobVersionIds: [target.jobVersionId], includeTestFixtures: true,
      });
      await runPipelineStageTaskWorker(s().db, {
        context: s().ctx, seed: false, includeTestFixtures: true, reconcileStalePending: false, heartbeatSeconds: 0,
        minTimeToStartTaskMs: 0, maxTasks: 5, taskTypes: ["DECIDE_RECOMMENDATION"], jobVersionIds: [target.jobVersionId],
      });
    };
    await work();
    const first = await tasks(target);
    expect(first).toEqual([{ task_type: "DECIDE_RECOMMENDATION", status: "COMPLETED", repair_action: null }]);
    expect(await latestDecision(target)).toMatchObject({ decider_version: DECIDER_VERSION, outcome: "REVIEW" });
    await work();
    expect(await tasks(target)).toEqual(first);
    expect((await staleStageResults(s().db, s().ctx.workspaceId)).sample).not.toContain(target.canonicalJobId);
    expect(await stored(target)).toMatchObject({ score: 0.9, outcome: "REVIEW" });
  });

  it("fault 3: a job restored from the archive gets an outcome again", async () => {
    const target = await job("restored");
    await drain(target);
    const first = await stored(target);
    expect(first.score).not.toBeNull();
    // The recompute after the restore has no score: nothing is left to compare.
    await emptyRequirements(target);
    await archiveJobsAsPostingNotConfirmable(s().db, {
      workspaceId: s().ctx.workspaceId, canonicalJobIds: [target.canonicalJobId], actor: "test", details: { rule: AVAILABILITY_RECHECK_ARCHIVE_RULE },
    });
    expect(await restoreAvailabilityArchivedJob(s().db, {
      workspaceId: s().ctx.workspaceId, canonicalJobId: target.canonicalJobId, context: s().ctx,
    })).toMatchObject({ restored: true });
    expect(await stored(target)).toMatchObject({ outcome: first.outcome, eligibility: first.eligibility, score: first.score });
    await drain(target);
    const after = await stored(target);
    expect(after.outcome).not.toBeNull();
    expect(after.decision).not.toBeNull();
    expect(after).toMatchObject({ score: first.score, coverage: first.coverage });
    // The stages after the restore re-gate ran under their own identities, not suppressed by the first run's tasks.
    const successors = await s().db.query<{ task_type: string }>(
      `SELECT DISTINCT task_type FROM pipeline_tasks
        WHERE workspace_id = $1 AND payload->>'job_version_id' = $2 AND payload->>'repair_generation' LIKE 'ARCHIVE_RESTORE:%'
          AND status = 'COMPLETED'`,
      [s().ctx.workspaceId, target.jobVersionId],
    );
    expect(successors.rows.map((row) => row.task_type)).toEqual(expect.arrayContaining(["ROUTE_LANE", "MATCH_PROFILE_EVIDENCE"]));
    const end = await s().db.query<{ matched: boolean }>(`SELECT latest_match_run_id IS NOT NULL AS matched FROM canonical_jobs WHERE id = $1`, [target.canonicalJobId]);
    expect(end.rows[0]!.matched).toBe(true);
    await noFailures(target);
  }, 120_000);

  it("fault 4: a fact that now needs verification is written by the re-gate chain, not left as the old priority", async () => {
    const target = await waitingJob("needs-verification");
    await s().db.query(`UPDATE canonical_jobs SET workplace_type = 'UNKNOWN', location = 'Singapore', location_summary = 'Singapore' WHERE id = $1`,
      [target.canonicalJobId]);
    await enqueueRerun(target, "APPLY_HARD_GATES", { force_policy_recalculation: true, reassessment_reason: "AVAILABILITY_RECHECK:1" });
    await runPipelineStageTaskWorker(s().db, {
      context: s().ctx, seed: false, includeTestFixtures: true, reconcileStalePending: false, heartbeatSeconds: 0,
      minTimeToStartTaskMs: 0, maxTasks: 1, taskTypes: ["APPLY_HARD_GATES"], jobVersionIds: [target.jobVersionId],
    });
    expect(await stored(target)).toMatchObject({ score: 0.9, coverage: 0.8 });
    expect((await decide(target)).errors).toBe(0);
    expect(await stored(target)).toMatchObject({ score: 0.9, coverage: 0.8, eligibility: "VERIFY", outcome: "REVIEW" });
  });

  it.each([
    ["the forced re-gate an availability re-check queues", "forced-regate"],
    ["a re-extraction the seed forces because the extractor version is stale", "stale-extractor"],
  ])("%s never leaves the job without its score and outcome on its way through the worker", async (_label, key) => {
    const target = await job(`chain-${key}`);
    await drain(target);
    const first = await stored(target);
    expect(first.score).not.toBeNull();

    if (key === "forced-regate") {
      await enqueueRerun(target, "APPLY_HARD_GATES", { force_policy_recalculation: true, reassessment_reason: "AVAILABILITY_RECHECK:1" });
    } else {
      // The fixture's requirement set was made by an old extractor version: the real seed adds `reprocess`. A job past
      // routing that cannot be re-matched directly goes back through the gate with that flag.
      await s().db.query(`UPDATE canonical_jobs SET processing_state = 'ROUTING_DEFERRED', processing_status = 'ROUTING_DEFERRED' WHERE id = $1`, [target.canonicalJobId]);
      await seedRecoverablePipelineTasks(s().db, {
        context: s().ctx, taskTypes: ["EXTRACT_DETERMINISTIC_REQUIREMENTS"], jobVersionIds: [target.jobVersionId], includeTestFixtures: true,
      });
    }
    let gateReset = false;
    const seen: unknown[] = [];
    for (let step = 0; step < 12; step += 1) {
      await runPipelineStageTaskWorker(s().db, {
        context: s().ctx, seed: false, includeTestFixtures: true, reconcileStalePending: false, heartbeatSeconds: 0,
        minTimeToStartTaskMs: 0, maxTasks: 1, taskTypes: [...STAGES], jobVersionIds: [target.jobVersionId],
      });
      await s().publishEmbeddings();
      const now = await stored(target);
      const pointers = await s().db.query<{ reset: boolean }>(`SELECT latest_match_run_id IS NULL AS reset FROM canonical_jobs WHERE id = $1`, [target.canonicalJobId]);
      gateReset ||= pointers.rows[0]!.reset;
      seen.push({ score: now.score !== null, coverage: now.coverage !== null, outcome: now.outcome !== null });
    }
    expect(seen).toEqual(seen.map(() => ({ score: true, coverage: true, outcome: true })));
    // The gate that ran was the forced one: it removed the match pointer.
    const gate = await s().db.query<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM pipeline_tasks WHERE task_type = 'APPLY_HARD_GATES' AND payload->>'job_version_id' = $1`, [target.jobVersionId]);
    expect(gate.rows.some((row) => row.payload.reprocess === true || row.payload.force_policy_recalculation === true)).toBe(true);
    expect(gateReset).toBe(true);
    await drain(target, 2);
    expect((await stored(target)).score).not.toBeNull();
    await noFailures(target);
  }, 120_000);

  async function archive(target: StackJob, reason: string, basis: string): Promise<void> {
    const run = await s().db.query<{ id: string }>(
      `INSERT INTO job_archive_runs (run_started_at, cutoff_at, mode, status) VALUES (NOW(), NOW() - INTERVAL '1 second', 'APPLY', 'RUNNING') RETURNING id::text`,
    );
    await s().db.query(
      `UPDATE canonical_jobs SET archived_at = NOW(), archive_reason = $2, archive_age_basis = $3,
              archive_reference_at = NOW() - INTERVAL '200 days', archive_run_id = $4 WHERE id = $1`,
      [target.canonicalJobId, reason, basis, run.rows[0]!.id],
    );
  }

  const RESTORE_PATHS: Array<[string, (target: StackJob) => Promise<void>]> = [
    ["the owner's manual restore", async (target) => {
      await archive(target, "JOB_OLDER_THAN_THREE_CALENDAR_MONTHS", "AUTHORITATIVE_PUBLICATION_DATE");
      await restoreArchivedJob(s().db, { workspaceId: s().ctx.workspaceId, canonicalJobId: target.canonicalJobId, actor: "user:test", reason: "synthetic restore", context: s().ctx });
    }],
    ["the availability re-check seeing the posting open again", async (target) => {
      await archiveJobsAsPostingNotConfirmable(s().db, {
        workspaceId: s().ctx.workspaceId, canonicalJobIds: [target.canonicalJobId], actor: "test", details: { rule: AVAILABILITY_RECHECK_ARCHIVE_RULE },
      });
      await restoreAvailabilityArchivedJob(s().db, { workspaceId: s().ctx.workspaceId, canonicalJobId: target.canonicalJobId, context: s().ctx });
    }],
    ["the owner saving a hard-rejected job again", async (target) => {
      await archive(target, "HARD_REJECTED_PERMANENT", "HARD_REJECTED_DECISION");
      await restoreHardRejectedArchiveForOwnerSavedObservation(s().db, {
        workspaceId: s().ctx.workspaceId, canonicalJobId: target.canonicalJobId, observationId: null, sourceName: "LINKEDIN_SAVED", context: s().ctx,
      });
    }],
    ["a genuine repost", async (target) => {
      await archive(target, "JOB_OLDER_THAN_THREE_CALENDAR_MONTHS", "AUTHORITATIVE_PUBLICATION_DATE");
      await reactivateGenuineRepost(s().db, {
        workspaceId: s().ctx.workspaceId, canonicalJobId: target.canonicalJobId, actor: "test", repostedAt: new Date(),
        repostEvidenceHash: "synthetic-repost", evidenceType: "GENUINE_REPOST_DATE", context: s().ctx,
      });
    }],
  ];

  /** One worker pass that claims only the decision: nothing else has to run first. */
  const decidePass = (target: StackJob) => runPipelineStageTaskWorker(s().db, {
    context: s().ctx, seed: false, includeTestFixtures: true, reconcileStalePending: false, heartbeatSeconds: 0,
    minTimeToStartTaskMs: 0, maxTasks: 5, taskTypes: ["DECIDE_RECOMMENDATION"], jobVersionIds: [target.jobVersionId],
  });

  it.each(RESTORE_PATHS.flatMap(([label, restore]) => [
    [label, "with a current match", restore] as const,
    [label, "with no current match", restore] as const,
  ]))("a job restored by %s, %s, gets its old result back and is decided on the next worker pass", async (label, match, restore) => {
    const target = await job(`restore-${randomUUID().slice(0, 8)}`);
    await drain(target);
    if (match === "with no current match") {
      await s().db.query(`UPDATE canonical_jobs SET latest_match_run_id = NULL WHERE id = $1`, [target.canonicalJobId]);
    }
    const first = await stored(target);
    await restore(target);
    // The result is the old one; the decision from before the archive is no longer current, so nothing can act on it.
    expect(await stored(target), label).toMatchObject({ outcome: first.outcome, eligibility: first.eligibility, score: first.score, decision: null });
    const readiness = await s().db.query<{ decision: string | null }>(
      `SELECT deterministic_decision_id AS decision FROM v_application_readiness_current WHERE canonical_job_id = $1`, [target.canonicalJobId]);
    expect(readiness.rows[0]?.decision ?? null).toBeNull();
    // Marked as waiting at once, also where the match from before the archive still looks current.
    expect(await restoredAwaiting(target)).toBe(true);
    expect(await listedAsWaiting(target)).toBe(true);

    expect(await decidePass(target)).toMatchObject({ completed: 1, failed: 0, blocked: 0 });
    const after = await stored(target);
    expect(after).toMatchObject({ outcome: first.outcome, eligibility: first.eligibility, score: first.score, coverage: first.coverage });
    const decision = (await latestDecision(target))!;
    expect(decision).toMatchObject({ decider_version: DECIDER_VERSION, outcome: after.outcome });
    expect(decision.json.inputs).toMatchObject({ requirement_score: null });
    expect(decision.json.trace.notes).toEqual(expect.arrayContaining(["awaiting_rematch", "restored_from_archive"]));
    // The decider recorded the start of the wait.
    expect(await listedAsWaiting(target)).toBe(true);
    expect(await awaiting(target)).not.toBeNull();
  });

  it.each(RESTORE_PATHS.flatMap(([label, restore]) => [
    [label, "with a score", restore] as const,
    [label, "with no score", restore] as const,
  ]))("a skipped, ineligible job restored by %s, %s, does not come back as Track before it is re-matched", async (_label, score, restore) => {
    const target = await job(`restore-skip-${randomUUID().slice(0, 8)}`);
    await drain(target);
    await storeResult(target, "SKIP");
    await s().db.query(`UPDATE canonical_jobs SET recommendation_eligibility = 'INELIGIBLE' WHERE id = $1`, [target.canonicalJobId]);
    if (score === "with no score") {
      await s().db.query(
        `UPDATE canonical_jobs SET recommendation_requirement_score = NULL, recommendation_coverage_score = NULL, recommendation_score_policy = NULL WHERE id = $1`,
        [target.canonicalJobId]);
    }
    await restore(target);
    expect(await decidePass(target)).toMatchObject({ completed: 1, failed: 0 });
    expect(await stored(target)).toMatchObject({ eligibility: "INELIGIBLE", outcome: "SKIP" });
    // The stages after the restore, short of the re-match, and every decision on the way leave it as it was.
    await drain(target, 3, ["APPLY_HARD_GATES", "PUBLISH_EMBEDDING", "ROUTE_LANE", "DECIDE_RECOMMENDATION"]);
    expect((await decide(target)).errors).toBe(0);
    expect(await stored(target)).toMatchObject({ eligibility: "INELIGIBLE", outcome: "SKIP" });
    // A skipped job without a score is marked too while it waits.
    expect(await listedAsWaiting(target)).toBe(await restoredAwaiting(target));
  });

  // "A result is never cleared": a re-gate that lifts a job out of rejection keeps what it holds, marks it as waiting
  // and gives it its next step.
  const place = (target: StackJob, mode: string, where: string) => s().db.query(
    `UPDATE canonical_jobs SET workplace_type = $2, location = $3, location_summary = $3 WHERE id = $1`,
    [target.canonicalJobId, mode, where]);

  /** A job that was matched, then really rejected by the gate, and still holds a stored score and outcome. */
  async function rejectedHoldingAResult(result: "stored" | "nothing" = "stored"): Promise<StackJob> {
    const target = await job(`lift-${randomUUID().slice(0, 8)}`);
    await drain(target);
    await place(target, "ONSITE", "London");
    expect(await runHardGates(s().db, { context: s().ctx, canonicalJobIds: [target.canonicalJobId], reprocess: true }))
      .toMatchObject({ errors: 0, hardRejected: 1 });
    if (result === "stored") {
      await storeResult(target, "SKIP", "HARD_REJECTED");
      await s().db.query(`UPDATE canonical_jobs SET recommendation_eligibility = 'INELIGIBLE' WHERE id = $1`, [target.canonicalJobId]);
    } else {
      await s().db.query(`UPDATE canonical_jobs SET recommendation_eligibility = NULL, recommendation_outcome = NULL WHERE id = $1`,
        [target.canonicalJobId]);
    }
    return target;
  }

  const pass = (target: StackJob, taskTypes: readonly string[]) => runPipelineStageTaskWorker(s().db, {
    context: s().ctx, seed: true, includeTestFixtures: true, reconcileStalePending: false, heartbeatSeconds: 0,
    minTimeToStartTaskMs: 0, maxTasks: 30, taskTypes: [...taskTypes] as never, jobVersionIds: [target.jobVersionId],
  });

  const openTasks = async (target: StackJob) =>
    (await tasks(target)).filter((task) => task.status === "PENDING").map((task) => task.task_type);

  /** A worker pass that seeds nothing: only what is already queued can run. */
  const unseededPass = (target: StackJob, taskTypes: readonly string[]) => runPipelineStageTaskWorker(s().db, {
    context: s().ctx, seed: false, includeTestFixtures: true, reconcileStalePending: false, heartbeatSeconds: 0,
    minTimeToStartTaskMs: 0, maxTasks: 30, taskTypes: [...taskTypes] as never, jobVersionIds: [target.jobVersionId],
  });

  it("the script's own queued step takes the job through its re-match, without any seeding", async () => {
    const target = await rejectedHoldingAResult();
    await place(target, "REMOTE", "Singapore");
    expect(await regateJobIds(s().db, s().ctx, [target.canonicalJobId])).toMatchObject({ ok: true, nextStepsQueued: 1 });
    const gate = await latestGate(target);
    await unseededPass(target, STAGES);
    expect(await matchedSince(target, gate.created_at)).toBeGreaterThanOrEqual(1);
    expect(await listedAsWaiting(target)).toBe(false);
    await noFailures(target);
  }, 180_000);

  // The job already has completed successors from an earlier lift, under the identity a plain gate task would reuse.
  it.each([
    ["a forced recalculation", { force_policy_recalculation: true, reprocess: true }],
    ["a gate version refresh", { version_refresh: true }],
  ] as const)("the gate task of %s queues the re-match in its own pass, also after an earlier lift", async (_label, flags) => {
    const target = await job(`lift-gate-task-${randomUUID().slice(0, 8)}`);
    await drain(target);
    for (let round = 1; round <= 2; round += 1) {
      await place(target, "ONSITE", "London");
      await runHardGates(s().db, { context: s().ctx, canonicalJobIds: [target.canonicalJobId], reprocess: true });
      await place(target, "REMOTE", "Singapore");
      await enqueueRerun(target, "APPLY_HARD_GATES", { ...flags });
      await unseededPass(target, ["APPLY_HARD_GATES"]);
      const gate = await latestGate(target);
      expect(gate.decision, `lift ${round}`).toBe("PASS");
      expect(await openTasks(target), `lift ${round}`).toContain("PUBLISH_EMBEDDING");
      await unseededPass(target, STAGES);
      expect(await matchedSince(target, gate.created_at), `lift ${round}`).toBeGreaterThanOrEqual(1);
    }
    await noFailures(target);
  }, 180_000);

  const REGATES: Array<[string, (target: StackJob) => Promise<void>]> = [
    ["the forced re-gate (scripts/regate_job_ids.ts)", async (target) => {
      expect(await regateJobIds(s().db, s().ctx, [target.canonicalJobId])).toMatchObject({ ok: true, regated: 1 });
    }],
    ["the seeded gate refresh", async (target) => {
      await s().db.query(`UPDATE gate_decisions SET gate_version = 'gate-2000.1' WHERE canonical_job_id = $1`, [target.canonicalJobId]);
      await pass(target, ["APPLY_HARD_GATES"]);
    }],
  ];

  const latestGate = async (target: StackJob) => (await s().db.query<{ decision: string; created_at: Date }>(
    `SELECT decision, created_at FROM gate_decisions WHERE canonical_job_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
    [target.canonicalJobId])).rows[0]!;

  /** The decider's own test of "lifted and not re-matched". */
  const liftedAwaiting = async (target: StackJob) => (await s().db.query<{ waiting: boolean }>(
    `SELECT ${liftedAwaitingRematchSql("c")} AS waiting FROM canonical_jobs c WHERE c.id = $1`,
    [target.canonicalJobId])).rows[0]!.waiting;

  const matchedSince = async (target: StackJob, since: Date) => (await s().db.query<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM match_runs WHERE canonical_job_id = $1 AND status = 'COMPLETED' AND started_at > $2`,
    [target.canonicalJobId, since])).rows[0]!.n;

  const LIFTS = [
    // The case seen on a real re-gate: the work mode is unknown, so the job needs verification and is still routable.
    ["rejected -> NEEDS_VERIFICATION (unknown work mode)", "UNKNOWN", "NEEDS_VERIFICATION"],
    ["rejected -> pass", "REMOTE", "PASS"],
  ] as const;

  it.each(LIFTS.flatMap(([lift, mode, decision]) => REGATES.map(([path, regate]) => [lift, path, mode, decision, regate] as const)))(
    "%s by %s keeps the stored result, marks the job as waiting and runs its next step", async (_lift, _path, mode, decision, regate) => {
      const target = await rejectedHoldingAResult();
      const held = { score: 0.9, coverage: 0.8, eligibility: "INELIGIBLE", outcome: "SKIP" };

      // The first run of the job queued it for AI once: only what the lifted job adds counts below.
      const queuedBefore = await queued(target);
      await place(target, mode, "Singapore");
      await regate(target);
      const gate = await latestGate(target);
      expect(gate.decision).toBe(decision);
      // The re-match is queued by whatever changed the gate outcome, before any further seeding: the gate task in its own
      // pass, or the script itself right after its re-gate.
      expect(await openTasks(target), _path).toContain("PUBLISH_EMBEDDING");

      // 1. The stored result is kept, by the re-gate and by a decision made before the re-match.
      expect(await stored(target)).toMatchObject(held);
      expect((await decide(target)).errors).toBe(0);
      expect(await stored(target)).toMatchObject(held);
      // 2. The job is marked as waiting, and nothing of it goes to AI.
      expect(await listedAsWaiting(target)).toBe(true);
      expect(await liftedAwaiting(target)).toBe(true);
      await runExplanationQueueEnqueuer(s().db, { context: s().ctx });
      expect(await queued(target)).toBe(queuedBefore);
      expect(await matchedSince(target, gate.created_at)).toBe(0);

      // 3. One seeded pass queues the next step and runs it through to a fresh match.
      await pass(target, STAGES);
      expect(await matchedSince(target, gate.created_at)).toBeGreaterThanOrEqual(1);
      expect(await listedAsWaiting(target)).toBe(false);
      expect((await stored(target)).eligibility).not.toBe("INELIGIBLE");
      await noFailures(target);
    }, 180_000);

  it.each(REGATES)("a lifted job with nothing stored still gets its next step, by %s", async (_path, regate) => {
    const target = await rejectedHoldingAResult("nothing");
    await place(target, "REMOTE", "Singapore");
    await regate(target);
    const gate = await latestGate(target);
    expect(await listedAsWaiting(target)).toBe(false);
    await pass(target, STAGES);
    expect(await matchedSince(target, gate.created_at)).toBeGreaterThanOrEqual(1);
    await noFailures(target);
  }, 180_000);

  // The usual history: the real reject cleared the score and its decision left Skip. That Skip is kept until the re-match.
  it.each(REGATES)("the Skip a real rejection left is kept and marked until the re-match, after a lift by %s", async (_path, regate) => {
    const target = await job(`lift-skip-${randomUUID().slice(0, 8)}`);
    await drain(target);
    await place(target, "ONSITE", "London");
    await runHardGates(s().db, { context: s().ctx, canonicalJobIds: [target.canonicalJobId], reprocess: true });
    expect((await decide(target)).errors).toBe(0);
    const held = { score: null, coverage: null, eligibility: "INELIGIBLE", outcome: "SKIP" };
    expect(await stored(target)).toMatchObject(held);

    await place(target, "REMOTE", "Singapore");
    await regate(target);
    const gate = await latestGate(target);
    expect(gate.decision).toBe("PASS");
    expect((await decide(target)).errors).toBe(0);
    expect(await stored(target)).toMatchObject(held);
    expect((await latestDecision(target))!.json.trace.notes).toEqual(expect.arrayContaining(["awaiting_rematch", "lifted_from_rejection"]));
    expect(await listedAsWaiting(target)).toBe(true);

    await pass(target, STAGES);
    expect(await matchedSince(target, gate.created_at)).toBeGreaterThanOrEqual(1);
    expect(await listedAsWaiting(target)).toBe(false);
    expect(await stored(target)).toMatchObject({ eligibility: "ELIGIBLE" });
    await noFailures(target);
  }, 180_000);

  // Other re-gate scripts call runHardGates directly and queue nothing. The tasks of an earlier lift are complete, under
  // the identities the ordinary seeds use.
  it("a job lifted a second time by a re-gate that queues nothing gets its next step from the seed", async () => {
    const target = await job(`lift-twice-${randomUUID().slice(0, 8)}`);
    await drain(target);
    for (let round = 1; round <= 2; round += 1) {
      await place(target, "ONSITE", "London");
      await runHardGates(s().db, { context: s().ctx, canonicalJobIds: [target.canonicalJobId], reprocess: true });
      await place(target, "REMOTE", "Singapore");
      await runHardGates(s().db, { context: s().ctx, canonicalJobIds: [target.canonicalJobId], reprocess: true });
      const gate = await latestGate(target);
      await pass(target, STAGES);
      expect(await matchedSince(target, gate.created_at), `lift ${round}`).toBeGreaterThanOrEqual(1);
      expect(await liftedAwaiting(target)).toBe(false);
    }
    await noFailures(target);
  }, 180_000);

  // No re-match can be queued here: routing this verification code would change a routing rule. The job waits for the
  // owner's answer.
  it("a job waiting on an unanswered check keeps its result and stays marked until the check is answered", async () => {
    const target = await rejectedHoldingAResult();
    await place(target, "UNKNOWN", "Singapore");
    await runHardGates(s().db, { context: s().ctx, canonicalJobIds: [target.canonicalJobId], reprocess: true });
    await s().db.query(
      `UPDATE canonical_jobs SET rejection_reason = 'NEEDS_VERIFICATION_WORK_AUTHORIZATION, NEEDS_VERIFICATION' WHERE id = $1`,
      [target.canonicalJobId]);
    const gate = await latestGate(target);
    for (let run = 0; run < 3; run += 1) await pass(target, STAGES);
    expect(await latestDecision(target)).toMatchObject({ eligibility: "INELIGIBLE", outcome: "SKIP" });
    expect((await latestDecision(target))!.json.trace.notes).toContain("lifted_from_rejection");
    expect(await stored(target)).toMatchObject({ score: 0.9, eligibility: "INELIGIBLE", outcome: "SKIP" });
    expect(await matchedSince(target, gate.created_at)).toBe(0);
    expect(await listedAsWaiting(target)).toBe(true);
    await noFailures(target);

    // The answer settles the fact and the job is gated again: now it is re-matched and the mark goes.
    await place(target, "REMOTE", "Singapore");
    await runHardGates(s().db, { context: s().ctx, canonicalJobIds: [target.canonicalJobId], reprocess: true });
    await pass(target, STAGES);
    expect(await matchedSince(target, gate.created_at)).toBeGreaterThanOrEqual(1);
    expect(await listedAsWaiting(target)).toBe(false);
    await noFailures(target);
  }, 180_000);

  // The re-queueing gap (#310): a task that will not move the job on must not hold back the lift's own step. A first lift
  // is re-matched by the ordinary seeds either way, so each of these is a SECOND lift of the same job.
  async function liftedOnce(): Promise<StackJob> {
    const target = await job(`lift-again-${randomUUID().slice(0, 8)}`);
    await drain(target);
    await place(target, "ONSITE", "London");
    await runHardGates(s().db, { context: s().ctx, canonicalJobIds: [target.canonicalJobId], reprocess: true });
    await place(target, "REMOTE", "Singapore");
    expect(await regateJobIds(s().db, s().ctx, [target.canonicalJobId])).toMatchObject({ ok: true, nextStepsQueued: 1 });
    await pass(target, STAGES);
    expect(await liftedAwaiting(target)).toBe(false);
    return target;
  }

  async function rejectAgain(target: StackJob): Promise<void> {
    await place(target, "ONSITE", "London");
    expect(await runHardGates(s().db, { context: s().ctx, canonicalJobIds: [target.canonicalJobId], reprocess: true }))
      .toMatchObject({ errors: 0, hardRejected: 1 });
    await place(target, "REMOTE", "Singapore");
  }

  const taskStates = async (target: StackJob, taskType: string) =>
    (await tasks(target)).filter((task) => task.task_type === taskType).map((task) => task.status);

  const HOLDERS: Array<[string, string, (target: StackJob) => Promise<void>]> = [
    ["an availability read that is not due yet", "RECHECK_AVAILABILITY", async (target) => {
      expect(await enqueueAvailabilityRecheck(s().db, s().ctx, {
        canonicalJobId: target.canonicalJobId, jobVersionId: target.jobVersionId, cycleStartedAt: new Date(),
        availableAt: new Date(Date.now() + 7 * 24 * 3_600_000),
      })).toBe(true);
    }],
    ["an AI step the real handler left blocked", "ENQUEUE_EXPLANATION", async (target) => {
      // Not above the cut-off: the handler blocks the step and waits for the owner.
      await storeResult(target, "PRIORITY");
      await s().db.query(`UPDATE canonical_jobs SET recommendation_requirement_score = 0 WHERE id = $1`, [target.canonicalJobId]);
      const payload = { canonical_job_id: target.canonicalJobId, job_version_id: target.jobVersionId };
      const taskKey = `ENQUEUE_EXPLANATION:${target.jobVersionId}:blocked:${randomUUID()}`;
      const intent = createTaskIntentV2({
        workspaceId: s().ctx.workspaceId, taskType: "ENQUEUE_EXPLANATION", stageVersion: pipelineTaskStageVersion("ENQUEUE_EXPLANATION")!,
        producer: "rerunKeepsResultsTest", requestId: taskKey, mode: "ENSURE_CURRENT", payload,
      });
      await enqueuePipelineTask({ taskType: "ENQUEUE_EXPLANATION", taskKey, payload, maxAttempts: 8, intent }, s().db, { context: s().ctx });
      await unseededPass(target, ["ENQUEUE_EXPLANATION"]);
      expect(await taskStates(target, "ENQUEUE_EXPLANATION")).toContain("BLOCKED_DEPENDENCY");
    }],
  ];

  it.each(HOLDERS)("on a second lift, %s does not hold the next step back", async (_label, holderType, leave) => {
    const target = await liftedOnce();
    await leave(target);
    await rejectAgain(target);
    expect((await taskStates(target, holderType)).filter((status) => status !== "COMPLETED")).not.toEqual([]);

    expect(await regateJobIds(s().db, s().ctx, [target.canonicalJobId])).toMatchObject({ ok: true, nextStepsQueued: 1 });
    const gate = await latestGate(target);
    await pass(target, STAGES);
    expect(await matchedSince(target, gate.created_at)).toBeGreaterThanOrEqual(1);
    expect(await liftedAwaiting(target)).toBe(false);
    expect(await listedAsWaiting(target)).toBe(false);
  }, 180_000);

  it("on a second lift, a task that will itself move the job on keeps a second copy of the step from being queued", async () => {
    const target = await liftedOnce();
    await rejectAgain(target);
    await enqueueRerun(target, "APPLY_HARD_GATES", { force_policy_recalculation: true });
    expect(await regateJobIds(s().db, s().ctx, [target.canonicalJobId])).toMatchObject({ ok: true, nextStepsQueued: 0 });
    expect((await taskStates(target, "PUBLISH_EMBEDDING")).filter((status) => status !== "COMPLETED")).toEqual([]);
  }, 180_000);

  it.each(RESTORE_PATHS.slice(0, 3))("one seeded pass re-matches a job restored by %s", async (_label, restore) => {
    const target = await job(`restore-one-pass-${randomUUID().slice(0, 8)}`);
    await drain(target);
    await restore(target);
    expect(await listedAsWaiting(target)).toBe(true);
    await pass(target, STAGES);
    expect(await matchesSinceRestore(target)).toBeGreaterThanOrEqual(1);
    expect(await listedAsWaiting(target)).toBe(false);
    await noFailures(target);
  }, 180_000);

  /** A job the gate lifted out of rejection, holding the Skip and the score it had. */
  async function lifted(): Promise<StackJob> {
    const target = await rejectedHoldingAResult();
    await place(target, "REMOTE", "Singapore");
    await runHardGates(s().db, { context: s().ctx, canonicalJobIds: [target.canonicalJobId], reprocess: true });
    expect(await liftedAwaiting(target)).toBe(true);
    expect(await listedAsWaiting(target)).toBe(true);
    return target;
  }

  it("no matching lane ends the wait of a lifted job, for the decider and for the list", async () => {
    const target = await lifted();
    await s().db.query(
      `UPDATE canonical_jobs SET processing_state = 'UNMATCHED', processing_status = 'UNMATCHED', routing_disposition = 'POLICY_NO_MATCH' WHERE id = $1`,
      [target.canonicalJobId]);
    expect(await liftedAwaiting(target)).toBe(false);
    expect(await listedAsWaiting(target)).toBe(false);
  }, 180_000);

  it("a job rejected again after a lift is neither held nor listed as waiting", async () => {
    const target = await lifted();
    await place(target, "ONSITE", "London");
    expect(await runHardGates(s().db, { context: s().ctx, canonicalJobIds: [target.canonicalJobId], reprocess: true }))
      .toMatchObject({ errors: 0, hardRejected: 1 });
    await storeResult(target, "SKIP", "HARD_REJECTED");
    await s().db.query(`UPDATE canonical_jobs SET recommendation_eligibility = 'INELIGIBLE' WHERE id = $1`, [target.canonicalJobId]);
    expect(await liftedAwaiting(target)).toBe(false);
    expect(await listedAsWaiting(target)).toBe(false);
  }, 180_000);

  it("the AI queue leaves out a lifted job even with a current match and an eligible result", async () => {
    const target = await job(`lift-no-ai-${randomUUID().slice(0, 8)}`);
    // The fixture writes no gate record; a real gate pass gives the hand-written rows below one to copy.
    await runHardGates(s().db, { context: s().ctx, canonicalJobIds: [target.canonicalJobId], reprocess: true });
    await drain(target);
    await storeResult(target, "PRIORITY");
    const offer = async () => {
      await s().db.query(`DELETE FROM evaluation_queue WHERE canonical_job_id = $1`, [target.canonicalJobId]);
      await runExplanationQueueEnqueuer(s().db, { context: s().ctx, jobVersionIds: [target.jobVersionId] });
      return queued(target);
    };
    // Positive control: as it stands, with its match current, the job is queued.
    expect(await offer()).toBe(1);

    // Written by hand: a rejection and a lift after the match, with the match and the decision left as they were.
    for (const [decision, secondsAhead] of [["HARD_REJECT", 1], ["PASS", 2]] as const) {
      await s().db.query(
        `INSERT INTO gate_decisions
         SELECT (jsonb_populate_record(gate, jsonb_build_object(
                   'id', gen_random_uuid(), 'decision', $2::text, 'created_at', NOW() + make_interval(secs => $3)))).*
           FROM gate_decisions gate WHERE gate.canonical_job_id = $1 ORDER BY gate.created_at DESC, gate.id DESC LIMIT 1`,
        [target.canonicalJobId, decision, secondsAhead]);
    }
    expect(await liftedAwaiting(target)).toBe(true);
    expect(await offer()).toBe(0);
  }, 180_000);

  const latestGateId = async (target: StackJob) => (await s().db.query<{ id: string }>(
    `SELECT id::text AS id FROM gate_decisions WHERE canonical_job_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
    [target.canonicalJobId])).rows[0]!.id;

  it("a lifted job on an unanswered check gets its decision from the lift's own step", async () => {
    const target = await liftedOnce();
    await rejectAgain(target);
    await place(target, "UNKNOWN", "Singapore");
    await runHardGates(s().db, { context: s().ctx, canonicalJobIds: [target.canonicalJobId], reprocess: true });
    await s().db.query(
      `UPDATE canonical_jobs SET rejection_reason = 'NEEDS_VERIFICATION_WORK_AUTHORIZATION, NEEDS_VERIFICATION',
              recommendation_eligibility = 'INELIGIBLE', recommendation_outcome = 'SKIP' WHERE id = $1`,
      [target.canonicalJobId]);
    await pass(target, STAGES);
    const { rows } = await s().db.query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM pipeline_tasks
        WHERE payload->>'job_version_id' = $1 AND task_type = 'DECIDE_RECOMMENDATION'
          AND payload->>'repair_generation' = $2 AND status = 'COMPLETED'`,
      [target.jobVersionId, `GATE_LIFT:${(await latestGateId(target))}`]);
    expect(rows[0]!.n).toBeGreaterThanOrEqual(1);
    expect((await latestDecision(target))!.json.trace.notes).toContain("lifted_from_rejection");
    expect(await listedAsWaiting(target)).toBe(true);
  }, 180_000);

  it.each(RESTORE_PATHS)("the re-match after a restore gives a fresh result: %s", async (_label, restore) => {
    const target = await job(`restore-rematch-${randomUUID().slice(0, 8)}`);
    await drain(target);
    await storeResult(target, "SKIP");
    await s().db.query(`UPDATE canonical_jobs SET recommendation_eligibility = 'INELIGIBLE' WHERE id = $1`, [target.canonicalJobId]);
    await restore(target);
    expect(await listedAsWaiting(target)).toBe(true);
    expect(await matchesSinceRestore(target)).toBe(0);

    await drain(target);
    expect(await matchesSinceRestore(target)).toBeGreaterThanOrEqual(1);
    expect(await restoredAwaiting(target)).toBe(false);
    expect(await listedAsWaiting(target)).toBe(false);
    expect(await stored(target)).toMatchObject({ eligibility: "ELIGIBLE" });
    expect((await latestDecision(target))!.json.trace.notes).not.toContain("restored_from_archive");
    await noFailures(target);
  }, 120_000);

  it("a reposted job with unchanged content gets its old result back, is marked as waiting, and is re-matched on the next pass", async () => {
    const key = randomUUID().slice(0, 8);
    const url = `https://example.test/zebra-repost-${key}`;
    const description = [
      `About the role: zebra telemetry platform engineer (${key}) at a synthetic fixture employer.`,
      "Responsibilities: build and operate zebra telemetry ingestion services, review designs and support releases.",
      "Requirements: five years of production platform engineering experience with streaming telemetry systems.",
    ].join(" ").repeat(2);
    const observe = async (payload: Record<string, unknown>) => {
      const id = randomUUID();
      const retrievedAt = new Date().toISOString();
      const hash = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
      const evidence = buildJobSourceEvidence({
        sourceName: "GREENHOUSE", sourcePluginKey: "greenhouse", sourcePluginRevisionId: null, sourceExternalId: key,
        sourceUrl: url, canonicalApplyUrl: url, retrievedAt, rawPayloadHash: hash, rawPayload: payload,
        companyName: "Synthetic Zebra Repost Employer", title: "Zebra Telemetry Platform Engineer", locationRaw: "Singapore",
        workplaceTypeRaw: "REMOTE", employmentTypeRaw: "FULL_TIME", compensationRaw: "UNKNOWN", descriptionText: description,
      });
      await s().db.query(
        `INSERT INTO raw_job_observations (
           id, workspace_id, source_name, source_external_id, source_url, retrieved_at, company_name, title, description_raw,
           location_raw, workplace_type_raw, employment_type_raw, raw_payload, raw_payload_hash, processing_status,
           normalized_evidence, evidence_schema_version
         ) VALUES ($1, $2, 'GREENHOUSE', $3, $4, $5, 'Synthetic Zebra Repost Employer', 'Zebra Telemetry Platform Engineer', $6,
                   'Singapore', 'REMOTE', 'FULL_TIME', $7::jsonb, $8, 'PENDING', $9::jsonb, $9::jsonb->>'schema_version')`,
        [id, s().ctx.workspaceId, key, url, retrievedAt, description, JSON.stringify(payload), hash, JSON.stringify(evidence)],
      );
      const summary = await runNormalization(s().db, { context: s().ctx, observationIds: [id], limit: 1 });
      expect(summary.totalProcessed).toBe(1);
      return summary.details[0]!;
    };
    const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 3_600_000).toISOString();

    const first = await observe({ posted_at: daysAgo(20), updated_at: daysAgo(20) });
    const target: StackJob = { canonicalJobId: first.canonicalJobId!, jobVersionId: first.versionId!, requirementSetId: "", contentHash: "" };
    await drain(target, 6, STAGES);
    const matched = await stored(target);
    expect(matched.score).not.toBeNull();
    await archive(target, "JOB_OLDER_THAN_THREE_CALENDAR_MONTHS", "AUTHORITATIVE_PUBLICATION_DATE");

    const repost = await observe({ posted_at: daysAgo(20), reposted_at: daysAgo(1) });
    expect(repost.versionId).toBe(first.versionId);
    const events = await s().db.query<{ action: string }>(
      `SELECT action FROM job_archive_events WHERE canonical_job_id = $1 ORDER BY event_at DESC, id DESC LIMIT 1`, [target.canonicalJobId]);
    expect(events.rows[0]).toMatchObject({ action: "REPOST_REACTIVATED" });
    // 1. The old result is back: every stored result column, with only the pre-archive decision pointer dropped.
    expect(await stored(target)).toEqual({ ...matched, decision: null });
    // 2. It is marked as waiting, although its match from before the archive still looks current.
    expect(await restoredAwaiting(target)).toBe(true);
    expect(await listedAsWaiting(target)).toBe(true);
    expect(await matchesSinceRestore(target)).toBe(0);

    // 3. One seeded worker pass, as a scheduled run makes it, re-matches it.
    await runPipelineStageTaskWorker(s().db, {
      context: s().ctx, seed: true, includeTestFixtures: true, reconcileStalePending: false, heartbeatSeconds: 0,
      minTimeToStartTaskMs: 0, maxTasks: 30, taskTypes: [...STAGES] as never, jobVersionIds: [target.jobVersionId],
    });
    expect(await matchesSinceRestore(target)).toBeGreaterThanOrEqual(1);
    expect(await restoredAwaiting(target)).toBe(false);
    expect(await listedAsWaiting(target)).toBe(false);
    expect((await latestDecision(target))!.json.trace.notes).not.toContain("restored_from_archive");
    await noFailures(target);
  }, 180_000);

  it("a restore recorded before restores queued a re-match is not treated as waiting", async () => {
    const target = await job("restore-before-flag");
    await drain(target);
    await s().db.query(
      `INSERT INTO job_archive_events (workspace_id, canonical_job_id, action, actor, reason, details)
       VALUES ($1, $2, 'REPOST_REACTIVATED', 'test', 'synthetic earlier repost', '{}'::jsonb)`,
      [s().ctx.workspaceId, target.canonicalJobId],
    );
    expect(await restoredAwaiting(target)).toBe(false);
    expect(await listedAsWaiting(target)).toBe(false);
    expect((await decide(target)).errors).toBe(0);
    expect((await latestDecision(target))!.json.trace.notes).not.toContain("restored_from_archive");
  });

  it.each([["SKIP", "INELIGIBLE"], ["REVIEW", "VERIFY"]])(
    "a restored job with an outcome %s and no stored eligibility keeps the outcome, as %s", async (outcome, eligibility) => {
      const target = await waitingJob(`restore-no-eligibility-${outcome.toLowerCase()}`, outcome);
      await s().db.query(`UPDATE canonical_jobs SET recommendation_eligibility = NULL WHERE id = $1`, [target.canonicalJobId]);
      await RESTORE_PATHS[0]![1](target);
      expect((await decide(target)).errors).toBe(0);
      expect(await stored(target)).toMatchObject({ outcome, eligibility, score: 0.9 });
    });

  it("a decision marked only as waiting for a re-match is also kept from AI", async () => {
    const { rows } = await s().db.query<{ note: string; blocked: boolean }>(
      `SELECT d.note, ${carriedScoreDecisionSql("d")} AS blocked
         FROM (VALUES ('awaiting_rematch', '{"trace":{"notes":["awaiting_rematch"]}}'::jsonb),
                      ('stored_score_carried', '{"trace":{"notes":["stored_score_carried"]}}'::jsonb),
                      ('other', '{"trace":{"notes":["career_track:synthetic"]}}'::jsonb)) AS d(note, decision_json)`,
    );
    expect(Object.fromEntries(rows.map((row) => [row.note, row.blocked]))).toEqual({
      awaiting_rematch: true, stored_score_carried: true, other: false,
    });
  });

  it("a restored job is not sent to AI on its old result, before or after its decision", async () => {
    const target = await job("restore-no-ai");
    await drain(target);
    await storeResult(target, "PRIORITY");
    const offer = async () => {
      await s().db.query(`DELETE FROM evaluation_queue WHERE canonical_job_id = $1`, [target.canonicalJobId]);
      await runExplanationQueueEnqueuer(s().db, { context: s().ctx, jobVersionIds: [target.jobVersionId] });
      return queued(target);
    };
    // Positive control: as it stands, with its match current, the job is queued.
    expect(await offer()).toBe(1);

    const before = (await stored(target)).decision;
    await RESTORE_PATHS[0]![1](target);
    expect(await stored(target)).toMatchObject({ eligibility: "ELIGIBLE", outcome: "PRIORITY", decision: null });
    expect(await offer()).toBe(0);
    // Also if the earlier decision were named again: the queue itself leaves a restored job out.
    await s().db.query(`UPDATE canonical_jobs SET latest_deterministic_decision_id = $2 WHERE id = $1`, [target.canonicalJobId, before]);
    expect(await offer()).toBe(0);
    expect(await decidePass(target)).toMatchObject({ completed: 1, failed: 0 });
    expect(await stored(target)).toMatchObject({ eligibility: "ELIGIBLE", outcome: "PRIORITY" });
    expect(await offer()).toBe(0);
  });

  it("a restored job that cannot be decided yet keeps its result and queues no AI step", async () => {
    const target = await waitingJob("restore-undecidable", "REVIEW");
    await s().db.query(`UPDATE canonical_jobs SET description_quality_status = 'INCOMPLETE' WHERE id = $1`, [target.canonicalJobId]);
    await RESTORE_PATHS[0]![1](target);
    expect((await stored(target)).outcome).toBe("REVIEW");
    expect(await decidePass(target)).toMatchObject({ completed: 1, failed: 0 });
    expect((await stored(target)).outcome).toBe("REVIEW");
    expect((await tasks(target)).filter((task) => task.task_type === "ENQUEUE_EXPLANATION")).toEqual([]);
  });

  it.each([
    ["the direct matcher and decider calls of the re-route script", "direct"],
    ["the worker's match task", "worker"],
  ])("after a profile import, a match with a missing profile embedding keeps the stored result: %s", async (_label, path) => {
    const target = await job(`import-${path}`);
    await drain(target);
    await storeResult(target, "PRIORITY", "LANE_ROUTED");
    const before = await stored(target);
    // A newly imported profile whose facts have no embedding yet.
    const profile = await s().db.query<{ id: string }>(
      `INSERT INTO profile_versions (workspace_id, candidate_profile_id, version_number, schema_version, source_hash, status, effective_at)
       SELECT workspace_id, candidate_profile_id, version_number + 10 + (SELECT COUNT(*) FROM profile_versions), schema_version, $1, 'DRAFT', NOW()
         FROM profile_versions WHERE status = 'ACTIVE' LIMIT 1 RETURNING id`,
      [`synthetic-import-${path}`],
    );
    await s().db.query(`UPDATE profile_versions SET status = 'RETIRED' WHERE status = 'ACTIVE'`);
    await s().db.query(`UPDATE profile_versions SET status = 'ACTIVE' WHERE id = $1`, [profile.rows[0]!.id]);
    await s().db.query(
      `INSERT INTO profile_facts (workspace_id, profile_version_id, fact_key, fact_type, statement, structured_value, evidence_tier, verification_status)
       VALUES ($1, $2, $3, 'SKILL', 'Synthetic unembedded skill for the import case', '{}'::jsonb, 'PROFESSIONAL_PRODUCTION', 'VERIFIED')`,
      [s().ctx.workspaceId, profile.rows[0]!.id, `unembedded-${path}`],
    );

    if (path === "direct") {
      const summary = await runDeterministicMatcher(s().db, { context: s().ctx, canonicalJobIds: [target.canonicalJobId] });
      expect(summary).toMatchObject({ errors: 0, matchedJobs: 0, skippedJobs: 1 });
      expect((await decide(target)).errors).toBe(0);
    } else {
      await seedRecoverablePipelineTasks(s().db, {
        context: s().ctx, taskTypes: ["MATCH_PROFILE_EVIDENCE"], jobVersionIds: [target.jobVersionId], includeTestFixtures: true,
      });
      await runPipelineStageTaskWorker(s().db, {
        context: s().ctx, seed: false, includeTestFixtures: true, reconcileStalePending: false, heartbeatSeconds: 0,
        minTimeToStartTaskMs: 0, maxTasks: 1, taskTypes: ["MATCH_PROFILE_EVIDENCE"], jobVersionIds: [target.jobVersionId],
      });
    }
    const run = await s().db.query<{ status: string; error_message: string }>(
      `SELECT mr.status, mr.error_message FROM canonical_jobs c JOIN match_runs mr ON mr.id = c.latest_match_run_id WHERE c.id = $1`,
      [target.canonicalJobId],
    );
    expect(run.rows[0]).toMatchObject({ status: "FAILED", error_message: "EMBEDDING_DEPENDENCY_INCOMPLETE" });
    expect(await stored(target)).toMatchObject({ score: before.score, coverage: before.coverage, outcome: "PRIORITY", eligibility: "ELIGIBLE" });
  }, 120_000);

  it.each(["a restore", "a lift"] as const)("waiting through %s: the old Skip given back replaces nothing", async (way) => {
    const target = await waitingBy(way);
    await sql(target, `UPDATE canonical_jobs SET recommendation_eligibility = 'INELIGIBLE', recommendation_outcome = 'SKIP' WHERE id = $1`);
    expect((await decide(target)).errors).toBe(0);
    expect(await stored(target)).toMatchObject({ eligibility: "INELIGIBLE", outcome: "SKIP" });
    expect(await listedAsWaiting(target)).toBe(true);
  }, 180_000);

  it.each(["a restore", "a lift"] as const)(
    "waiting through %s: a new ineligible verdict clears the mark", async (way) => {
      const target = await waitingBy(way);
      // A synthetic pay floor the posting's pay misses: a new fact that lowers the stored result.
      await saveWorkspacePreferenceRevision(s().db, s().ctx, {
        preferenceDomain: "stage3",
        schemaVersion: STAGE3_SCHEMA_VERSION,
        preferenceValue: { compensation: { target_salary_basis: "GROSS", commercial_min_annual_sgd: 240000, university_research_min_annual_sgd: 240000, disposition_below_floor: "HARD_REJECT" } },
        activate: true,
      });
      await sql(target, `UPDATE canonical_jobs SET company_name = 'Synthetic Zebra University' WHERE id = $1`);
      await s().db.query(
        `UPDATE raw_job_observations SET compensation_raw = 'SGD 5,000 - 6,000 per month gross base salary' WHERE job_version_id = $1`,
        [target.jobVersionId]);
      expect((await decide(target)).errors).toBe(0);
      expect(await stored(target)).toMatchObject({ eligibility: "INELIGIBLE", outcome: "SKIP" });
      expect(await listedAsWaiting(target)).toBe(false);
    }, 180_000);
});

// Its own schema: an active pay floor would change what the cases above decide.
describe.skipIf(skipReal)("a kept outcome and the owner's pay floor (PostgreSQL)", { timeout: 120_000 }, () => {
  beforeAll(async () => {
    stack = await openPipelineStack(databaseUrl, "rerun_pay");
    await saveWorkspacePreferenceRevision(s().db, s().ctx, {
      preferenceDomain: "stage3",
      schemaVersion: STAGE3_SCHEMA_VERSION,
      preferenceValue: { compensation: { target_salary_basis: "GROSS", commercial_min_annual_sgd: 240000, university_research_min_annual_sgd: 240000, disposition_below_floor: "PREVENT_APPLY_NOW" } },
      activate: true,
    });
  }, 180_000);
  afterAll(async () => { await stack?.close(); });

  const floor = (disposition: string) => saveWorkspacePreferenceRevision(s().db, s().ctx, {
    preferenceDomain: "stage3",
    schemaVersion: STAGE3_SCHEMA_VERSION,
    preferenceValue: { compensation: { target_salary_basis: "GROSS", commercial_min_annual_sgd: 240000, university_research_min_annual_sgd: 240000, disposition_below_floor: disposition } },
    activate: true,
  });

  it.each(["HARD_REJECT", "PREVENT_APPLY_NOW", "WARN"])("pay below the floor ends at Skip with the disposition %s, and keeps the score", async (disposition) => {
    await floor(disposition);
    const target = await waitingJob(`pay-below-${disposition.toLowerCase().replaceAll("_", "-")}`);
    // An employer whose category is known, so the floor can be confirmed as missed.
    await s().db.query(`UPDATE canonical_jobs SET company_name = 'Synthetic Zebra University' WHERE id = $1`, [target.canonicalJobId]);
    await s().db.query(
      `UPDATE raw_job_observations SET compensation_raw = 'SGD 5,000 - 6,000 per month gross base salary' WHERE job_version_id = $1`,
      [target.jobVersionId],
    );
    expect((await decide(target)).errors).toBe(0);
    expect(await stored(target)).toMatchObject({ score: 0.9, eligibility: "INELIGIBLE", outcome: "SKIP" });
  });

  it("pay that cannot be confirmed lowers a kept top priority to review", async () => {
    await floor("PREVENT_APPLY_NOW");
    const target = await waitingJob("pay-unverified");
    // A synthetic range that straddles the floor: neither below it nor confirmed above it.
    await s().db.query(
      `UPDATE raw_job_observations SET compensation_raw = 'SGD 18,000 - 24,000 per month gross base salary' WHERE job_version_id = $1`,
      [target.jobVersionId],
    );
    expect((await decide(target)).errors).toBe(0);
    expect((await latestDecision(target))!.json.trace.notes).toContain("kept_outcome_override:pay_needs_verification");
    expect(await stored(target)).toMatchObject({ score: 0.9, eligibility: "ELIGIBLE", outcome: "REVIEW" });
  });
});
