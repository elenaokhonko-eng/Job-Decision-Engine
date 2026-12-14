import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { isLocalPostgresConnectionString } from "../../db/pgSsl.js";
import {
  describeZeroCheck, jobsAwaitingRematchOverLimit, REMATCH_WAIT_NO_ROUTE_A, REMATCH_WAIT_NO_ROUTE_B, reportedNotCountedLine, runZeroChecks,
} from "../../tasks/integrityZeroChecks.js";
import { openPipelineStack, type PipelineStack, type StackJob } from "../fixtures/pipelineStackFixture.js";

// The named lines of awaiting_rematch_over_limit: a job that waited past the limit for a re-match and has no route to
// content (no FETCH_JOB_CONTENT task of any status, description quality not COMPLETE) is reported, not counted, in two
// separate counts: A (the latest match task is blocked on JOB_CONTENT) and B (PREQUALIFIED, no match task). Real
// PostgreSQL; synthetic jobs only.
const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "";
const skipReal = !databaseUrl || !isLocalPostgresConnectionString(databaseUrl);
if (process.env.REQUIRE_POSTGRES_INTEGRATION === "true" && skipReal) {
  throw new Error("CI must run the rematch wait named line tests against its PostgreSQL service.");
}

const A = REMATCH_WAIT_NO_ROUTE_A;
const B = REMATCH_WAIT_NO_ROUTE_B;

let stack: PipelineStack | undefined;
const s = (): PipelineStack => { if (!stack) throw new Error("not initialised"); return stack; };
const q = async <T extends Record<string, unknown> = Record<string, any>>(sql: string, params: unknown[] = []) =>
  (await s().db.query(sql, params)).rows as T[];

const KEYS = [
  "a", "b", "c", "d", "withFetch", "young", "aNullQuality", "aOtherBlock",
  "aProcessingError", "aManualReview", "bNullVersion", "bOlderVersionTask",
] as const;
type Key = (typeof KEYS)[number];
const jobs = {} as Record<Key, StackJob>;
const id = (key: Key): string => jobs[key].canonicalJobId;

interface Setup {
  state: string; quality: string | null; waitedDays: number;
  /** blocked_content: blocked_on is "JOB_CONTENT:<version id>"; blocked_content_plain is the plain "JOB_CONTENT" production writes. */
  matchTask: "none" | "blocked_content" | "blocked_content_plain" | "blocked_other" | "blocked_content_older_version";
  nullVersion?: boolean;
}
const setups: Record<Key, Setup> = {
  a: { state: "MATCHED", quality: "INCOMPLETE", matchTask: "blocked_content", waitedDays: 8 },
  b: { state: "PREQUALIFIED", quality: "INCOMPLETE", matchTask: "none", waitedDays: 8 },
  c: { state: "MATCHED", quality: "COMPLETE", matchTask: "blocked_content", waitedDays: 8 },
  d: { state: "PROCESSING_ERROR", quality: "INCOMPLETE", matchTask: "none", waitedDays: 8 },
  withFetch: { state: "MATCHED", quality: "INCOMPLETE", matchTask: "blocked_content", waitedDays: 8 },
  young: { state: "MATCHED", quality: "INCOMPLETE", matchTask: "blocked_content", waitedDays: 3 },
  // Plain blocked_on, the form production writes (the suffixed form is kept for the others).
  aNullQuality: { state: "AI_EVALUATED", quality: null, matchTask: "blocked_content_plain", waitedDays: 8 },
  aOtherBlock: { state: "MATCHED", quality: "INCOMPLETE", matchTask: "blocked_other", waitedDays: 8 },
  // A failure or support state stays counted even when the match is blocked on content with no route to it.
  aProcessingError: { state: "PROCESSING_ERROR", quality: "INCOMPLETE", matchTask: "blocked_content_plain", waitedDays: 8 },
  aManualReview: { state: "NEEDS_MANUAL_REVIEW", quality: "INCOMPLETE", matchTask: "blocked_content", waitedDays: 8 },
  // The view lists a job with no latest version (it LEFT JOINs the version); with nothing to judge it stays counted.
  bNullVersion: { state: "PREQUALIFIED", quality: "INCOMPLETE", matchTask: "none", waitedDays: 8, nullVersion: true },
  // A blocked match task of an OLDER version does not make the latest version group A; with PREQUALIFIED it is group B.
  bOlderVersionTask: { state: "PREQUALIFIED", quality: "INCOMPLETE", matchTask: "blocked_content_older_version", waitedDays: 8 },
};
const COUNTED_KEYS: readonly Key[] = ["c", "d", "withFetch", "aOtherBlock", "aProcessingError", "aManualReview", "bNullVersion"];

let n = 0;
async function insertTask(taskType: string, status: string, blockedOn: string | null, payload: Record<string, string>): Promise<string> {
  n += 1;
  const [row] = await q<{ id: string }>(
    `INSERT INTO pipeline_tasks (workspace_id, task_type, task_key, payload, status, blocked_on)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6) RETURNING id::text AS id`,
    [s().ctx.workspaceId, taskType, `synthetic-rematch-wait-${n}`, JSON.stringify(payload), status, blockedOn],
  );
  return row!.id;
}
const clearFetch = () => s().db.query(`DELETE FROM pipeline_tasks WHERE task_key LIKE 'synthetic-rematch-wait-fetch-%'`);
const fetchTask = async (key: Key, status: string, by: "canonical_job_id" | "job_version_id" | "observation_id") => {
  const [obs] = await q<{ id: string }>(`SELECT id::text AS id FROM raw_job_observations WHERE job_version_id = $1 LIMIT 1`, [jobs[key].jobVersionId]);
  const value = { canonical_job_id: jobs[key].canonicalJobId, job_version_id: jobs[key].jobVersionId, observation_id: obs!.id }[by];
  n += 1;
  await s().db.query(
    `INSERT INTO pipeline_tasks (workspace_id, task_type, task_key, payload, status) VALUES ($1, 'FETCH_JOB_CONTENT', $2, $3::jsonb, $4)`,
    [s().ctx.workspaceId, `synthetic-rematch-wait-fetch-${n}`, JSON.stringify({ [by]: value }), status],
  );
};
const check = () => jobsAwaitingRematchOverLimit(s().db, s().ctx.workspaceId);
const sorted = (ids: readonly string[]) => [...ids].sort();

describe.skipIf(skipReal)("awaiting_rematch_over_limit: waits with no route to content on named lines (real PostgreSQL)", () => {
  beforeAll(async () => {
    stack = await openPipelineStack(databaseUrl, "rematch_wait");
    for (const key of KEYS) jobs[key] = await s().seedRoutableJob(`rematch-wait-${key}`);
    for (const key of KEYS) {
      const setup = setups[key];
      await s().db.query(
        `UPDATE canonical_jobs
            SET processing_state = $3, processing_status = $3, description_quality_status = $4,
                recommendation_requirement_score = 0.5, recommendation_eligibility = 'ELIGIBLE', recommendation_outcome = 'TRACK'
          WHERE workspace_id = $1 AND id = $2`,
        [s().ctx.workspaceId, id(key), setup.state, setup.quality],
      );
      await s().db.query(
        `INSERT INTO job_rematch_waits (workspace_id, canonical_job_id, waiting_since) VALUES ($1, $2, NOW() - make_interval(days => $3))`,
        [s().ctx.workspaceId, id(key), setup.waitedDays],
      );
      if (setup.matchTask === "blocked_content_older_version") {
        const [older] = await q<{ id: string }>(
          `INSERT INTO job_versions (workspace_id, canonical_job_id, version_number, content_hash, description_text)
           VALUES ($1, $2, 0, $3, 'Synthetic earlier posting.') RETURNING id::text AS id`,
          [s().ctx.workspaceId, id(key), `synthetic-older-rematch-wait-${key}`],
        );
        await insertTask("MATCH_PROFILE_EVIDENCE", "BLOCKED_DEPENDENCY", "JOB_CONTENT", { canonical_job_id: id(key), job_version_id: older!.id });
      } else if (setup.matchTask !== "none") {
        const blockedOn = { blocked_content: `JOB_CONTENT:${jobs[key].jobVersionId}`, blocked_content_plain: "JOB_CONTENT", blocked_other: "PROFILE_VERSION_ACTIVE" }[setup.matchTask];
        await insertTask("MATCH_PROFILE_EVIDENCE", "BLOCKED_DEPENDENCY", blockedOn, { canonical_job_id: id(key), job_version_id: jobs[key].jobVersionId });
      }
      if (setup.nullVersion) {
        await s().db.query(`UPDATE canonical_jobs SET latest_job_version_id = NULL WHERE workspace_id = $1 AND id = $2`, [s().ctx.workspaceId, id(key)]);
      }
    }
    // Kept for the whole suite (clearFetch removes only the fetch tasks the tests add).
    await insertTask("FETCH_JOB_CONTENT", "PENDING", null, { canonical_job_id: id("withFetch") });
    // Other tests' jobs are not part of this schema; the view must list exactly these jobs.
    const waiting = await q<{ id: string }>(`SELECT canonical_job_id::text AS id FROM v_job_awaiting_rematch`);
    expect(sorted(waiting.map((row) => row.id))).toEqual(sorted(KEYS.map(id)));
  }, 180_000);
  afterAll(async () => { await stack?.close(); });

  it("excludes exactly A and B from the count, in two separate counts; C, D, a job with a fetch task and the rest stay counted", async () => {
    const result = await check();
    // young waited three days: in neither the count nor the lines. aNullQuality is group A (null is not COMPLETE).
    expect(sorted(result.sample)).toEqual(sorted(COUNTED_KEYS.map(id)));
    expect(result.total).toBe(COUNTED_KEYS.length);
    expect(result.reportedNotCounted).toEqual({ [A]: 2, [B]: 2 });
    expect(sorted(result.reportedNotCountedSample![A]!)).toEqual(sorted([id("a"), id("aNullQuality")]));
    expect(sorted(result.reportedNotCountedSample![B]!)).toEqual(sorted([id("b"), id("bOlderVersionTask")]));
    // A job is on at most one line, and no job is dropped: counted + A + B is every job over the limit.
    const named = [...result.reportedNotCountedSample![A]!, ...result.reportedNotCountedSample![B]!];
    expect(named.filter((job) => result.sample.includes(job))).toEqual([]);
    expect(sorted([...result.sample, ...named])).toEqual(sorted(KEYS.filter((key) => key !== "young").map(id)));
  });

  it("prints the two counts on one named line with 8-character id prefixes and no other text", async () => {
    const result = await check();
    const line = reportedNotCountedLine(result);
    expect(line).toContain(`${A}=2 (first ids: `);
    expect(line).toContain(`${B}=2 (first ids: `);
    expect(line).toContain(id("b").slice(0, 8));
    expect(line).not.toContain(id("b"));
    const described = describeZeroCheck(result);
    expect(described.status).toBe("FAILED");
    expect(described.line).toContain(line);
  });

  it("with only A and B over the limit the check is zero and the whole post phase reports no failure for it", async () => {
    const counted = COUNTED_KEYS.map(id);
    await s().db.query(`DELETE FROM job_rematch_waits WHERE canonical_job_id = ANY($1::uuid[])`, [counted]);
    try {
      const result = await check();
      expect(result.total).toBe(0);
      expect(result.reportedNotCounted).toEqual({ [A]: 2, [B]: 2 });
      const described = describeZeroCheck(result);
      expect(described.status).toBe("OK");
      expect(described.line).toContain(`${A}=2`);
      const all = await runZeroChecks(s().db, s().ctx.workspaceId);
      expect(all.find((c) => c.name === "awaiting_rematch_over_limit")).toMatchObject({ total: 0, reportedNotCounted: { [A]: 2, [B]: 2 } });
    } finally {
      for (const key of COUNTED_KEYS) {
        await s().db.query(
          `INSERT INTO job_rematch_waits (workspace_id, canonical_job_id, waiting_since) VALUES ($1, $2, NOW() - make_interval(days => $3))
           ON CONFLICT (workspace_id, canonical_job_id) DO NOTHING`,
          [s().ctx.workspaceId, id(key), setups[key].waitedDays],
        );
      }
    }
  });

  it("a fetch task of any status, found by any key, or a later enqueued fetch, moves A and B back to counted", async () => {
    for (const status of ["PENDING", "RUNNING", "RETRY_WAIT", "BLOCKED_DEPENDENCY", "COMPLETED", "DEAD_LETTER"]) {
      for (const by of ["canonical_job_id", "job_version_id", "observation_id"] as const) {
        await fetchTask("a", status, by);
        await fetchTask("b", status, by);
        const result = await check();
        expect([status, by, result.sample.includes(id("a")), result.sample.includes(id("b"))]).toEqual([status, by, true, true]);
        expect(result.reportedNotCounted).toEqual({ [A]: 1, [B]: 1 });
        await clearFetch();
      }
    }
    // Before any fetch: both on their lines. After one is enqueued: counted. After it is removed: on the line again.
    expect((await check()).reportedNotCounted).toEqual({ [A]: 2, [B]: 2 });
    await fetchTask("b", "PENDING", "canonical_job_id");
    const after = await check();
    expect(after.sample).toContain(id("b"));
    expect(after.reportedNotCounted).toEqual({ [A]: 2, [B]: 1 });
    await clearFetch();
    expect((await check()).reportedNotCounted).toEqual({ [A]: 2, [B]: 2 });
    // A fetch task of another job does not matter.
    await fetchTask("young", "PENDING", "canonical_job_id");
    expect((await check()).reportedNotCounted).toEqual({ [A]: 2, [B]: 2 });
    await clearFetch();
  });

  it("a complete description, or a match task that is not blocked on content, or another state, keeps the job counted", async () => {
    const original = setups.a.quality;
    await s().db.query(`UPDATE canonical_jobs SET description_quality_status = 'COMPLETE' WHERE id = ANY($1::uuid[])`, [[id("a"), id("b")]]);
    let result = await check();
    expect(result.sample).toEqual(expect.arrayContaining([id("a"), id("b")]));
    expect(result.reportedNotCounted).toEqual({ [A]: 1, [B]: 1 });
    await s().db.query(`UPDATE canonical_jobs SET description_quality_status = $2 WHERE id = ANY($1::uuid[])`, [[id("a"), id("b")], original]);
    await s().db.query(`UPDATE canonical_jobs SET processing_state = 'MATCHED', processing_status = 'MATCHED' WHERE id = $1`, [id("b")]);
    result = await check();
    expect(result.sample).toContain(id("b"));
    expect(result.reportedNotCounted).toEqual({ [A]: 2, [B]: 1 });
    await s().db.query(`UPDATE canonical_jobs SET processing_state = 'PREQUALIFIED', processing_status = 'PREQUALIFIED' WHERE id = $1`, [id("b")]);
    // Only the LATEST match task counts: a newer one that is not blocked on content takes the job off line A.
    await insertTask("MATCH_PROFILE_EVIDENCE", "COMPLETED", null, { canonical_job_id: id("a"), job_version_id: jobs.a.jobVersionId });
    result = await check();
    expect(result.sample).toContain(id("a"));
    expect(result.reportedNotCounted).toEqual({ [A]: 1, [B]: 2 });
  });
});
