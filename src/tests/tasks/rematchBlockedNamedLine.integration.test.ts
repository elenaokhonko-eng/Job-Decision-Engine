import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { isLocalPostgresConnectionString } from "../../db/pgSsl.js";
import { insertCompletePostingEvidence } from "../fixtures/completePostingEvidence.js";
import { runLaneRouter } from "../../pipeline/laneRouter.js";
import { DETERMINISTIC_MATCHER_POLICY_VERSION } from "../../pipeline/profileMatchCurrency.js";
import { describeZeroCheck, reportedNotCountedLine, staleStageResults, zeroChecksExitCode } from "../../tasks/integrityZeroChecks.js";
import { runPipelineStageTaskWorker, seedRecoverablePipelineTasks, supersededProfileMatchSql } from "../../tasks/stageTaskWorker.js";
import { openPipelineStack, type PipelineStack, type StackJob } from "../fixtures/pipelineStackFixture.js";

// Real PostgreSQL, real lane router and matcher; synthetic jobs only. The matcher stale-stage check leaves out a re-match
// blocked on JOB_CONTENT while the job's content is incomplete. That exclusion must stay visible on a named line, in two
// disjoint keys (description not COMPLETE; COMPLETE description but no source content evidence), and the named set must be
// exactly the excluded set: no job is left out of the count without being listed. The line is information, never a stop.
const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "";
const skipReal = !databaseUrl || !isLocalPostgresConnectionString(databaseUrl);
if (process.env.REQUIRE_POSTGRES_INTEGRATION === "true" && skipReal) {
  throw new Error("CI must run the named-line tests against its PostgreSQL service.");
}

const KEY_DESCRIPTION = "rematch_blocked_on_incomplete_content";
const KEY_NO_EVIDENCE = "rematch_blocked_complete_description_no_source_evidence";

let stack: PipelineStack | undefined;
const s = (): PipelineStack => { if (!stack) throw new Error("not initialised"); return stack; };
const jobs: Record<"shortText" | "noEvidence" | "counted" | "otherBlock", StackJob> = {} as never;
let retiredProfileVersionId = "";

async function matchUnderRetiredProfile(job: StackJob): Promise<void> {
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
}

async function rematchTasks(job: StackJob) {
  const { rows } = await s().db.query<{ status: string; blocked_on: string | null; task_key: string; updated_at: string }>(
    `SELECT status, blocked_on, task_key, updated_at::text AS updated_at FROM pipeline_tasks
      WHERE workspace_id = $1 AND task_type = 'MATCH_PROFILE_EVIDENCE' AND payload->>'job_version_id' = $2 ORDER BY created_at, id`,
    [s().ctx.workspaceId, job.jobVersionId],
  );
  return rows;
}

const idOf = (job: StackJob): string => job.canonicalJobId;
const countedMatcherIds = (check: { sample: readonly string[] }): string[] =>
  check.sample.filter((id) => id.startsWith("matcher:")).map((id) => id.slice("matcher:".length)).sort();

/** Every job the matcher arm would select with no exclusion at all (the seed's own set), independent of the check's SQL. */
async function matcherArmWithoutExclusion(): Promise<string[]> {
  const { rows } = await s().db.query<{ id: string }>(
    `SELECT c.id::text AS id FROM canonical_jobs c
       JOIN match_runs mr ON mr.workspace_id = c.workspace_id AND mr.id = c.latest_match_run_id
      WHERE c.workspace_id = $1::uuid AND NOT c.is_test_fixture AND ${supersededProfileMatchSql()}`,
    [s().ctx.workspaceId],
  );
  return rows.map((row) => row.id).sort();
}

const seedMatch = () => seedRecoverablePipelineTasks(s().db, {
  context: s().ctx, taskTypes: ["MATCH_PROFILE_EVIDENCE"], includeTestFixtures: true,
});
const drain = (jobVersionIds: string[]) => runPipelineStageTaskWorker(s().db, {
  context: s().ctx, seed: false, includeTestFixtures: true, reconcileStalePending: false, heartbeatSeconds: 0,
  minTimeToStartTaskMs: 0, maxTasks: 20, taskTypes: ["MATCH_PROFILE_EVIDENCE", "DECIDE_RECOMMENDATION"], jobVersionIds,
});

describe.skipIf(skipReal)("the matcher stale-stage check lists every job it leaves out, on a named line (PostgreSQL)", () => {
  beforeAll(async () => {
    stack = await openPipelineStack(databaseUrl, "rematch_named_line");
    for (const key of ["shortText", "noEvidence", "counted", "otherBlock"] as const) jobs[key] = await s().seedRoutableJob(key);
    await s().publishEmbeddings();
    await runLaneRouter(s().db, { context: s().ctx, jobVersionIds: Object.values(jobs).map((job) => job.jobVersionId) });
    const profile = await s().db.query<{ candidate_profile_id: string }>(
      `SELECT candidate_profile_id FROM profile_versions WHERE workspace_id = $1 AND id = $2`,
      [s().ctx.workspaceId, s().profileVersionId],
    );
    const retired = await s().db.query<{ id: string }>(
      `INSERT INTO profile_versions (workspace_id, candidate_profile_id, version_number, schema_version, source_hash, status, effective_at)
       VALUES ($1, $2, 2, '2.2.0', 'zebra-stack-profile-retired-named-line', 'RETIRED', NOW()) RETURNING id`,
      [s().ctx.workspaceId, profile.rows[0]!.candidate_profile_id],
    );
    retiredProfileVersionId = retired.rows[0]!.id;
    for (const key of ["shortText", "noEvidence", "counted", "otherBlock"] as const) await matchUnderRetiredProfile(jobs[key]);

    // shortText: description not COMPLETE. noEvidence: description COMPLETE, but the latest version has no source content
    // evidence (no observation for it), so v_job_content_state calls it complete and no other line lists it.
    await s().db.query(`UPDATE job_versions SET description_text = 'Too short.' WHERE workspace_id = $1 AND id = $2`,
      [s().ctx.workspaceId, jobs.shortText.jobVersionId]);
    await s().db.query(`UPDATE canonical_jobs SET description_quality_status = 'INCOMPLETE' WHERE workspace_id = $1 AND id = $2`,
      [s().ctx.workspaceId, jobs.shortText.canonicalJobId]);
    await s().db.query(`UPDATE canonical_jobs SET description_quality_status = 'COMPLETE' WHERE workspace_id = $1 AND id = $2`,
      [s().ctx.workspaceId, jobs.noEvidence.canonicalJobId]);
    await s().db.query(`DELETE FROM raw_job_observations WHERE workspace_id = $1 AND job_version_id = $2`,
      [s().ctx.workspaceId, jobs.noEvidence.jobVersionId]);
  }, 180_000);
  afterAll(async () => { await stack?.close(); });

  it("lists both excluded groups under their own keys, counts only the rest, and the excluded set equals the named set", async () => {
    expect((await seedMatch()).supersededProfileMatch).toBe(4);
    const drained = await drain([jobs.shortText.jobVersionId, jobs.noEvidence.jobVersionId]);
    expect(drained.failed + drained.deadLettered).toBe(0);
    expect(drained.blocked).toBe(2);
    for (const key of ["shortText", "noEvidence"] as const) {
      expect(await rematchTasks(jobs[key])).toEqual([expect.objectContaining({ status: "BLOCKED_DEPENDENCY", blocked_on: "JOB_CONTENT" })]);
    }
    // The task of the fourth job is blocked on something that is not job content: it stays counted.
    await s().db.query(
      `UPDATE pipeline_tasks SET status = 'BLOCKED_DEPENDENCY', blocked_on = 'PROFILE_VERSION_ACTIVE'
        WHERE workspace_id = $1 AND task_type = 'MATCH_PROFILE_EVIDENCE' AND payload->>'job_version_id' = $2`,
      [s().ctx.workspaceId, jobs.otherBlock.jobVersionId],
    );

    const check = await staleStageResults(s().db, s().ctx.workspaceId);
    const counted = countedMatcherIds(check);
    expect(counted).toEqual([idOf(jobs.counted), idOf(jobs.otherBlock)].sort());
    expect(check.detail?.matcher).toBe(2);

    // Both named keys, one job each, with the job's id in the sample.
    expect(check.reportedNotCounted).toEqual({ [KEY_DESCRIPTION]: 1, [KEY_NO_EVIDENCE]: 1 });
    expect(check.reportedNotCountedSample).toEqual({
      [KEY_DESCRIPTION]: [idOf(jobs.shortText)],
      [KEY_NO_EVIDENCE]: [idOf(jobs.noEvidence)],
    });

    // No job is excluded without being listed: counted + named is exactly the matcher arm with no exclusion, with no overlap.
    const named = [idOf(jobs.shortText), idOf(jobs.noEvidence)];
    expect([...counted, ...named].sort()).toEqual(await matcherArmWithoutExclusion());
    expect(counted.filter((id) => named.includes(id))).toEqual([]);

    // The line the integrity script and the reconcile warn print, and describeZeroCheck output, carry both keys, counts, short ids.
    const line = reportedNotCountedLine(check);
    expect(line).toContain(`${KEY_DESCRIPTION}=1 (first ids: ${idOf(jobs.shortText).slice(0, 8)})`);
    expect(line).toContain(`${KEY_NO_EVIDENCE}=1 (first ids: ${idOf(jobs.noEvidence).slice(0, 8)})`);
    const described = describeZeroCheck(check);
    expect(described.status).toBe("FAILED");
    expect(described.line).toContain(line);
    // The named line is not added to the total: it is the sum of the per-stage counts only (matcher counts just the two jobs).
    expect(check.total).toBe(Object.values(check.detail ?? {}).reduce((sum, n) => sum + n, 0));
    expect(described.line).toContain(`matcher:${idOf(jobs.counted)}`);
    expect(described.line).not.toContain(`matcher:${idOf(jobs.shortText)}`);
    expect(described.line).not.toContain(`matcher:${idOf(jobs.noEvidence)}`);
  }, 120_000);

  it("the seed does not reopen the complete-description, no-evidence re-match; it stays blocked and listed", async () => {
    const before = { noEvidence: await rematchTasks(jobs.noEvidence), shortText: await rematchTasks(jobs.shortText) };
    await seedMatch(); // the counted job's open task takes a slot; neither excluded job does
    expect({ noEvidence: await rematchTasks(jobs.noEvidence), shortText: await rematchTasks(jobs.shortText) }).toEqual(before);
    const check = await staleStageResults(s().db, s().ctx.workspaceId);
    expect(check.reportedNotCounted?.[KEY_NO_EVIDENCE]).toBe(1);
  }, 120_000);

  it("is information, never a stop: with every counted job settled the check is zero and OK though the named line is not", async () => {
    await s().db.query(
      `UPDATE pipeline_tasks SET status = 'PENDING', blocked_on = NULL
        WHERE workspace_id = $1 AND task_type = 'MATCH_PROFILE_EVIDENCE' AND payload->>'job_version_id' = $2`,
      [s().ctx.workspaceId, jobs.otherBlock.jobVersionId],
    );
    await seedMatch();
    const drained = await drain([jobs.counted.jobVersionId, jobs.otherBlock.jobVersionId]);
    expect(drained.failed + drained.blocked + drained.deadLettered).toBe(0);

    const check = await staleStageResults(s().db, s().ctx.workspaceId);
    // The fixture's extractor version is stale by design (other arm); the matcher arm is settled.
    expect(check.detail?.matcher).toBe(0);
    expect(countedMatcherIds(check)).toEqual([]);
    expect(check.reportedNotCounted).toEqual({ [KEY_DESCRIPTION]: 1, [KEY_NO_EVIDENCE]: 1 });
    // The check as it would read with only the matcher arm counted: the named line adds nothing to the total or to the exit code.
    const matcherOnly = { ...check, total: check.detail!.matcher!, sample: [] as string[] };
    expect(zeroChecksExitCode([matcherOnly])).toBe(0);
    const described = describeZeroCheck(matcherOnly);
    expect(described.status).toBe("OK");
    expect(described.line).toContain(KEY_DESCRIPTION);
    expect(described.line).toContain(KEY_NO_EVIDENCE);
  }, 120_000);

  it("once the no-evidence version gets source evidence the seed reopens it and it leaves the named line", async () => {
    const text = await s().db.query<{ description_text: string }>(
      `SELECT description_text FROM job_versions WHERE workspace_id = $1 AND id = $2`, [s().ctx.workspaceId, jobs.noEvidence.jobVersionId]);
    await insertCompletePostingEvidence(s().db, {
      workspaceId: s().ctx.workspaceId, jobVersionId: jobs.noEvidence.jobVersionId, companyName: "Synthetic Zebra Stack Fixture noEvidence",
      title: "Zebra Telemetry Platform Engineer noEvidence", sourceUrl: "https://example.test/zebra-stack-named-line-noEvidence",
      description: text.rows[0]!.description_text,
    });
    const check = await staleStageResults(s().db, s().ctx.workspaceId);
    expect(check.reportedNotCounted?.[KEY_NO_EVIDENCE]).toBe(0);
    expect(countedMatcherIds(check)).toEqual([idOf(jobs.noEvidence)]);
    expect((await seedMatch()).supersededProfileMatch).toBe(1);
    expect((await rematchTasks(jobs.noEvidence))[0]).toMatchObject({ status: "PENDING", blocked_on: null });
  }, 120_000);
});
