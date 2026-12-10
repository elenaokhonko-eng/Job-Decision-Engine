import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";

import pg from "pg";

import { runMigrations } from "../../db/migrate.js";
import { isLocalPostgresConnectionString, pgConnectionConfig } from "../../db/pgSsl.js";
import { fetchJobContent, resetProcessHostBreakerForTests, type JobContentResult } from "../../ingestion/jobContentFetcher.js";
import { refreshCanonicalJobSourceEvidence } from "../../ingestion/sourceEvidenceRefresh.js";
import { generateContentHash } from "../../services/criteria.js";
import { buildJobSourceEvidence } from "../../ingestion/jobSourceEvidence.js";
import { runNormalization } from "../../pipeline/normalize.js";
import {
  AVAILABILITY_RECHECK_ARCHIVE_RULE,
  archiveJobsAsPostingNotConfirmable,
  restoreAvailabilityArchivedJob,
} from "../../services/jobArchive.js";
import { WorkdayAdapter } from "../../ingestion/adapters/workdayAdapter.js";
import {
  HostThrottle,
  createWorkdayListingAdapter,
  compareFacts,
  createFeedAdapterForPosting,
  outcomeFromFeedRefresh,
  outcomeFromPageRead,
  runAvailabilityRecheck,
  seedAvailabilityRechecks,
  type AvailabilityRecheckDependencies,
} from "../../tasks/availabilityRecheck.js";
import { runPipelineStageTaskWorker, type PipelineStageWorkerDependencies } from "../../tasks/stageTaskWorker.js";
import { resolveWorkspaceContext, type WorkspaceContext } from "../../workspace/context.js";

// RECHECK_AVAILABILITY against real PostgreSQL. Every job, employer and posting below is synthetic.
const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "";
const skipReal = !databaseUrl || !isLocalPostgresConnectionString(databaseUrl);

const DAY = 24 * 3_600_000;
const T0 = new Date();
const at = (days: number) => new Date(T0.getTime() + days * DAY);

let pool: pg.Pool | undefined;
let client: pg.PoolClient | undefined;
let schemaName = "";
let context: WorkspaceContext | undefined;

function db(): pg.PoolClient {
  if (!client) throw new Error("The availability re-check test client is not initialized.");
  return client;
}
function ctx(): WorkspaceContext {
  if (!context) throw new Error("The availability re-check test workspace is not initialized.");
  return context;
}

interface Fixture {
  canonicalJobId: string;
  jobVersionId: string;
  observationId: string;
  postingUrl: string;
  record: Record<string, unknown>;
}

interface FixtureOptions {
  sourceName?: string;
  pluginKey?: string;
  board?: string;
  workplaceType?: string;
  location?: string;
  rawPayload?: Record<string, unknown>;
  /** Window ended this many days before T0; null leaves the job never verified. */
  windowEndedDaysAgo?: number | null;
  processingState?: string;
}

async function createJob(options: FixtureOptions = {}): Promise<Fixture> {
  const canonicalJobId = randomUUID();
  const jobVersionId = randomUUID();
  const observationId = randomUUID();
  const board = options.board ?? "recheck-board";
  const sourceName = options.sourceName ?? "GREENHOUSE";
  const pluginKey = options.pluginKey ?? "greenhouse";
  const postingUrl = `https://boards.greenhouse.io/${board}/jobs/${observationId}`;
  const title = "Synthetic Platform Engineer";
  const description = "Build and operate synthetic data pipelines for an imaginary engineering organisation, end to end.";
  const record = options.rawPayload ?? {
    id: observationId, title, location: { name: options.location ?? "Singapore" },
    absolute_url: postingUrl, content: description, status: "active", published_at: "2026-10-20T00:00:00.000Z",
  };
  const rawPayloadHash = createHash("sha256").update(JSON.stringify(record)).digest("hex");
  const company = board.toUpperCase();
  const contentHash = generateContentHash(company, title, description);
  const workspaceId = ctx().workspaceId;
  await db().query(
    `INSERT INTO canonical_jobs (id, workspace_id, company_name, normalized_title, canonical_url, location,
       workplace_type, processing_state, processing_status, description_quality_status, version_count)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, 'COMPLETE', 1)`,
    [canonicalJobId, workspaceId, company, title.toLowerCase(), postingUrl, options.location ?? "Singapore",
      options.workplaceType ?? "UNKNOWN", options.processingState ?? "NEEDS_VERIFICATION"],
  );
  const ended = options.windowEndedDaysAgo === undefined ? 1 : options.windowEndedDaysAgo;
  await db().query(
    `INSERT INTO job_versions (id, workspace_id, canonical_job_id, content_hash, description_text, observed_at,
       availability_status, availability_verified_at, availability_recheck_at)
     VALUES ($1, $2, $3, $4, $5, NOW(), $6,
       CASE WHEN $7::int IS NULL THEN NULL ELSE NOW() - make_interval(days => $7::int + 7) END,
       CASE WHEN $7::int IS NULL THEN NULL ELSE NOW() - make_interval(days => $7::int) END)`,
    [jobVersionId, workspaceId, canonicalJobId, contentHash, description, ended === null ? null : "OPEN", ended],
  );
  await db().query(`UPDATE canonical_jobs SET latest_job_version_id = $1 WHERE workspace_id = $2 AND id = $3`,
    [jobVersionId, workspaceId, canonicalJobId]);
  await db().query(
    `INSERT INTO raw_job_observations (id, workspace_id, source_name, source_plugin_key, source_external_id, source_url,
       retrieved_at, company_name, title, description_raw, location_raw, workplace_type_raw, employment_type_raw,
       compensation_raw, canonical_apply_url, raw_payload, raw_payload_hash, processing_status, job_version_id)
     VALUES ($1, $2, $3, $4, $5, $6, NOW() - INTERVAL '8 days', $7, $8, $9, $10, $11, 'FULL_TIME', 'UNKNOWN',
       $6, $12::jsonb, $13, 'PROCESSED', $14)`,
    [observationId, workspaceId, sourceName, pluginKey, observationId, postingUrl, company, title, description,
      options.location ?? "Singapore", options.workplaceType ?? "UNKNOWN", JSON.stringify(record), rawPayloadHash, jobVersionId],
  );
  return { canonicalJobId, jobVersionId, observationId, postingUrl, record };
}

async function archiveAsAged(job: Fixture): Promise<void> {
  const run = await db().query<{ id: string }>(
    `INSERT INTO job_archive_runs (run_started_at, cutoff_at, mode, status) VALUES (NOW(), NOW() - INTERVAL '1 second', 'APPLY', 'RUNNING') RETURNING id::text`,
  );
  await db().query(
    `UPDATE canonical_jobs SET archived_at = NOW(), archive_reason = 'JOB_OLDER_THAN_THREE_CALENDAR_MONTHS',
            archive_age_basis = 'AUTHORITATIVE_PUBLICATION_DATE', archive_reference_at = NOW(), archive_run_id = $2
      WHERE id = $1`,
    [job.canonicalJobId, run.rows[0]!.id],
  );
}

/** A successful read of ANOTHER host: the health signal that lets failed reads archive a job. */
async function healthSignal(when: Date, host = "healthy.example"): Promise<void> {
  const other = await createJob({ windowEndedDaysAgo: 1, board: `health-${randomUUID().slice(0, 8)}` });
  await db().query(
    `INSERT INTO job_availability_recheck_events (workspace_id, canonical_job_id, job_version_id, read_kind, outcome, decision, reason_code,
       consecutive_absent_reads_after, cannot_tell_attempts_after, details, occurred_at)
     VALUES ($1, $2, $3, 'PAGE', 'OPEN', 'MARK_OPEN', 'HEALTH_FIXTURE', 0, 0, $4::jsonb, $5)`,
    [ctx().workspaceId, other.canonicalJobId, other.jobVersionId, JSON.stringify({ host }), new Date(when.getTime() - 3_600_000)]);
}

function payload(job: Fixture, cycleStart: Date = at(-1)) {
  return { canonical_job_id: job.canonicalJobId, job_version_id: job.jobVersionId, cycle_started_at: cycleStart.toISOString() };
}

async function availabilityState(job: Fixture): Promise<string> {
  const { rows } = await db().query<{ availability_state: string }>(
    `SELECT availability_state FROM v_job_availability_current WHERE workspace_id = $1 AND canonical_job_id = $2`,
    [ctx().workspaceId, job.canonicalJobId],
  );
  return rows[0]?.availability_state ?? "MISSING";
}

async function archiveInfo(job: Fixture): Promise<{ archived: boolean; reason: string | null; basis: string | null }> {
  const { rows } = await db().query<{ archived_at: Date | null; archive_reason: string | null; archive_age_basis: string | null }>(
    `SELECT archived_at, archive_reason, archive_age_basis FROM canonical_jobs WHERE workspace_id = $1 AND id = $2`,
    [ctx().workspaceId, job.canonicalJobId],
  );
  return { archived: rows[0]?.archived_at != null, reason: rows[0]?.archive_reason ?? null, basis: rows[0]?.archive_age_basis ?? null };
}

async function events(job: Fixture): Promise<Array<{ outcome: string; decision: string; absent: number; attempts: number; reason_code: string }>> {
  const { rows } = await db().query(
    `SELECT outcome, decision, consecutive_absent_reads_after AS absent, cannot_tell_attempts_after AS attempts, reason_code
       FROM job_availability_recheck_events WHERE workspace_id = $1 AND canonical_job_id = $2 ORDER BY id`,
    [ctx().workspaceId, job.canonicalJobId],
  );
  return rows;
}

async function pendingTasks(job: Fixture, taskType: string): Promise<Array<{ task_key: string; available_at: Date; payload: Record<string, unknown> }>> {
  const { rows } = await db().query(
    `SELECT task_key, available_at, payload FROM pipeline_tasks
      WHERE workspace_id = $1 AND task_type = $2 AND payload->>'canonical_job_id' = $3 AND status = 'PENDING' ORDER BY created_at`,
    [ctx().workspaceId, taskType, job.canonicalJobId],
  );
  return rows;
}

function throttle(): HostThrottle {
  return new HostThrottle(() => 0, async () => undefined);
}

function deps(overrides: Partial<Omit<AvailabilityRecheckDependencies, "now">> & { now: Date }): AvailabilityRecheckDependencies {
  const { now, ...rest } = overrides;
  return {
    fetchJobContent: async () => { throw new Error("The page reader must not be called in this test."); },
    refreshSourceEvidence: async () => { throw new Error("The feed reader must not be called in this test."); },
    createFeedAdapter: () => null,
    requestsPerMinute: async () => null,
    throttle: throttle(),
    now: () => now,
    ...rest,
  };
}

const pageComplete = (availability: "OPEN" | "CLOSED" | "UNKNOWN", workplaceType = "UNKNOWN", location: string | null = null): JobContentResult =>
  ({ kind: "COMPLETE", posting: { availability, workplaceType, location } } as unknown as JobContentResult);

function stubFeed(jobs: Array<Record<string, unknown>> | "ERROR"): void {
  vi.stubGlobal("fetch", vi.fn(async () => {
    if (jobs === "ERROR") return new Response("upstream error", { status: 503 });
    return new Response(JSON.stringify({ jobs }), { status: 200, headers: { "Content-Type": "application/json" } });
  }));
}

describe("pure mappings", () => {
  it("maps page reads: gone is closed, unreadable is never closed", () => {
    expect(outcomeFromPageRead({ kind: "UNAVAILABLE", reason: "The exact posting URL returned HTTP 404.", evidence: {} as never }))
      .toEqual({ kind: "CLOSED_BY_PAGE", reasonCode: "PAGE_NOT_FOUND" });
    expect(outcomeFromPageRead({ kind: "UNAVAILABLE", reason: "Page says it is no longer accepting applications.", evidence: {} as never }))
      .toEqual({ kind: "CLOSED_BY_PAGE", reasonCode: "PAGE_NO_LONGER_ACCEPTING" });
    expect(outcomeFromPageRead({ kind: "BLOCKED", reason: "AUTH_REQUIRED" })).toEqual({ kind: "CANNOT_TELL", reason: "PAYWALL_OR_LOGIN" });
    expect(outcomeFromPageRead({ kind: "BLOCKED", reason: "BOT_BLOCKED" })).toEqual({ kind: "CANNOT_TELL", reason: "BOT_BLOCKED" });
    expect(outcomeFromPageRead({ kind: "RETRYABLE_FAILURE", reason: "Posting provider returned HTTP 503." })).toEqual({ kind: "CANNOT_TELL", reason: "SERVER_ERROR" });
    expect(outcomeFromPageRead({ kind: "RETRYABLE_FAILURE", reason: "Posting provider rate limited the request." })).toEqual({ kind: "CANNOT_TELL", reason: "RATE_LIMITED" });
    expect(outcomeFromPageRead({ kind: "RETRYABLE_FAILURE", reason: "socket hang up" })).toEqual({ kind: "CANNOT_TELL", reason: "TIMEOUT_OR_NETWORK" });
    expect(outcomeFromPageRead(pageComplete("CLOSED"))).toEqual({ kind: "CLOSED_BY_PAGE", reasonCode: "PAGE_STATES_POSTING_CLOSED" });
    expect(outcomeFromPageRead(pageComplete("OPEN"))).toEqual({ kind: "OPEN" });
  });

  it("maps feed refreshes: only a complete snapshot without the posting is absence", () => {
    const base = { canonicalJobId: "a", jobVersionId: "b", observationId: "c" };
    expect(outcomeFromFeedRefresh({ ...base, status: "UNAVAILABLE" })).toEqual({ kind: "FEED_ABSENT" });
    expect(outcomeFromFeedRefresh({ ...base, status: "FETCH_FAILED" })).toEqual({ kind: "CANNOT_TELL", reason: "TIMEOUT_OR_NETWORK" });
    expect(outcomeFromFeedRefresh({ ...base, status: "UNSUPPORTED", reasonCode: "SOURCE_DATA_UNSUPPORTED" })).toEqual({ kind: "CANNOT_TELL", reason: "INCOMPLETE_FEED" });
    expect(outcomeFromFeedRefresh({ ...base, status: "CONFLICT" })).toEqual({ kind: "CANNOT_TELL", reason: "FEED_RECORD_CONFLICT" });
    expect(outcomeFromFeedRefresh({ ...base, status: "REFRESHED" })).toEqual({ kind: "OPEN" });
    expect(outcomeFromFeedRefresh({ ...base, status: "STALE_VERSION" })).toBe("STALE");
  });

  it("builds a feed adapter only for an official board link", () => {
    expect(createFeedAdapterForPosting("greenhouse", "https://boards.greenhouse.io/acme/jobs/1")?.sourceName).toBeTruthy();
    expect(createFeedAdapterForPosting("greenhouse", "http://boards.greenhouse.io/acme/jobs/1")).toBeNull();
    expect(createFeedAdapterForPosting("greenhouse", "https://evil.example/acme/jobs/1")).toBeNull();
    expect(createFeedAdapterForPosting("gmail_alert", "https://boards.greenhouse.io/acme/jobs/1")).toBeNull();
  });

  it("an unknown fact never counts as a change; a known different one does", () => {
    expect(compareFacts({ workplaceTypeRaw: "HYBRID", locationRaw: "Singapore" }, { workplaceTypeRaw: "UNKNOWN", locationRaw: "" })).toEqual({ workMode: null, territory: null });
    expect(compareFacts({ workplaceTypeRaw: "HYBRID", locationRaw: "Singapore" }, { workplaceTypeRaw: "REMOTE", locationRaw: "Singapore" }).workMode).toEqual({ before: "HYBRID", after: "REMOTE" });
    expect(compareFacts({ workplaceTypeRaw: "UNKNOWN", locationRaw: "Singapore" }, { workplaceTypeRaw: "HYBRID", locationRaw: "singapore " }).workMode).toEqual({ before: "UNKNOWN", after: "HYBRID" });
    expect(compareFacts({ workplaceTypeRaw: "HYBRID", locationRaw: "Singapore" }, { workplaceTypeRaw: "HYBRID", locationRaw: "London" }).territory).toEqual({ before: "singapore", after: "london" });
  });

  it("spaces reads of one host by the interval and leaves other hosts alone", async () => {
    let clock = 0;
    const slept: number[] = [];
    const gate = new HostThrottle(() => clock, async (ms) => { slept.push(ms); clock += ms; });
    await gate.acquire("a.example", 1000);
    await gate.acquire("a.example", 1000);
    await gate.acquire("a.example", 1000);
    await gate.acquire("b.example", 1000);
    expect(slept).toEqual([1000, 1000]);
  });
});

describe.skipIf(skipReal)("RECHECK_AVAILABILITY (PostgreSQL)", () => {
  beforeEach(() => resetProcessHostBreakerForTests());
  beforeAll(async () => {
    pool = new pg.Pool(pgConnectionConfig(databaseUrl));
    client = await pool.connect();
    schemaName = `availability_recheck_${randomUUID().replaceAll("-", "")}`;
    await client.query(`CREATE SCHEMA ${schemaName}`);
    await client.query(`SET search_path TO ${schemaName}, public`);
    await runMigrations(client);
    context = await resolveWorkspaceContext(client);
  }, 60_000);

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(async () => {
    if (client) {
      await client.query("RESET search_path").catch(() => undefined);
      if (schemaName) await client.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`).catch(() => undefined);
      client.release();
    }
    await pool?.end();
  });

  it("queues one re-check for a live job whose window ran out, and for no other job", async () => {
    const expired = await createJob({ windowEndedDaysAgo: 1 });
    const stillOpen = await createJob({ windowEndedDaysAgo: -3 });
    const neverVerified = await createJob({ windowEndedDaysAgo: null });
    const rejected = await createJob({ windowEndedDaysAgo: 2, processingState: "HARD_REJECTED" });
    const archived = await createJob({ windowEndedDaysAgo: 2 });
    await archiveAsAged(archived);
    const first = await seedAvailabilityRechecks(db(), ctx(), { jobVersionIds: [expired.jobVersionId, stillOpen.jobVersionId, neverVerified.jobVersionId, rejected.jobVersionId, archived.jobVersionId] });
    expect(first).toMatchObject({ candidates: 1, inserted: 1, existing: 0 });
    expect(await pendingTasks(expired, "RECHECK_AVAILABILITY")).toHaveLength(1);
    for (const other of [stillOpen, neverVerified, rejected, archived]) {
      expect(await pendingTasks(other, "RECHECK_AVAILABILITY")).toHaveLength(0);
    }
    const again = await seedAvailabilityRechecks(db(), ctx(), { jobVersionIds: [expired.jobVersionId] });
    expect(again).toMatchObject({ candidates: 1, inserted: 0, existing: 1 });
  });

  it("a passed closing date queues a re-check, closes nothing, and an open read after the date supersedes it", async () => {
    const stillOpen = await createJob({ windowEndedDaysAgo: -3 });
    const neverVerified = await createJob({ windowEndedDaysAgo: null });
    const closed = await createJob({ windowEndedDaysAgo: 1 });
    await db().query(`UPDATE job_versions SET availability_status = 'CLOSED' WHERE id = $1`, [closed.jobVersionId]);
    const all = [stillOpen, neverVerified, closed];
    for (const job of all) {
      await db().query(`UPDATE job_versions SET source_expires_at = NOW() - INTERVAL '2 hours' WHERE id = $1`, [job.jobVersionId]);
    }
    const scope = { jobVersionIds: all.map((job) => job.jobVersionId) };

    expect(await availabilityState(stillOpen)).toBe("UNKNOWN");
    expect(await seedAvailabilityRechecks(db(), ctx(), scope)).toMatchObject({ candidates: 2, inserted: 2 });
    expect(await pendingTasks(closed, "RECHECK_AVAILABILITY")).toHaveLength(0);
    expect(await seedAvailabilityRechecks(db(), ctx(), scope)).toMatchObject({ inserted: 0, existing: 2 });

    const page = (result: JobContentResult) => deps({ now: new Date(), fetchJobContent: async () => result });
    // A read that cannot tell neither closes the job nor supersedes the date.
    await runAvailabilityRecheck(db(), ctx(), payload(neverVerified), null, page({ kind: "BLOCKED", reason: "BOT_BLOCKED" }));
    expect(await availabilityState(neverVerified)).toBe("UNKNOWN");
    // Seeding again finds the retry already queued under the same key and payload.
    await seedAvailabilityRechecks(db(), ctx(), { jobVersionIds: [neverVerified.jobVersionId] });
    expect(new Set((await pendingTasks(neverVerified, "RECHECK_AVAILABILITY")).map((task) => task.task_key)).size)
      .toBe((await pendingTasks(neverVerified, "RECHECK_AVAILABILITY")).length);

    await runAvailabilityRecheck(db(), ctx(), payload(stillOpen), null, page(pageComplete("OPEN")));
    expect(await availabilityState(stillOpen)).toBe("OPEN");
    // The decision recompute that follows the stored event sees the date superseded.
    const decided = await db().query<{ reason: string | null; status: string }>(
      `SELECT item->>'reason_code' AS reason, item->>'status' AS status
         FROM canonical_jobs job JOIN deterministic_decisions decision ON decision.id = job.latest_deterministic_decision_id
        CROSS JOIN LATERAL jsonb_array_elements(decision.readiness_json->'checks') AS item
        WHERE job.id = $1 AND item->>'key' = 'AVAILABILITY'`,
      [stillOpen.canonicalJobId],
    );
    expect(decided.rows).toEqual([{ reason: null, status: "MET" }]);
    expect(await seedAvailabilityRechecks(db(), ctx(), { jobVersionIds: [stillOpen.jobVersionId] })).toMatchObject({ candidates: 0 });
  });

  it("the cycle of a passed date starts when the job became due, the earlier of the date and a lapsed window", async () => {
    const dateOnly = await createJob({ windowEndedDaysAgo: null });
    const windowFirst = await createJob({ windowEndedDaysAgo: 3 });
    for (const job of [dateOnly, windowFirst]) {
      await db().query(`UPDATE job_versions SET source_expires_at = NOW() - INTERVAL '1 day' WHERE id = $1`, [job.jobVersionId]);
    }
    await seedAvailabilityRechecks(db(), ctx(), { jobVersionIds: [dateOnly.jobVersionId, windowFirst.jobVersionId] });
    const stored = async (job: Fixture) => (await db().query<{ source_expires_at: Date; availability_recheck_at: Date | null }>(
      `SELECT source_expires_at, availability_recheck_at FROM job_versions WHERE id = $1`, [job.jobVersionId])).rows[0]!;
    const cycle = async (job: Fixture) => (await pendingTasks(job, "RECHECK_AVAILABILITY"))[0]!.payload.cycle_started_at;
    expect(await cycle(dateOnly)).toBe((await stored(dateOnly)).source_expires_at.toISOString());
    expect(await cycle(windowFirst)).toBe((await stored(windowFirst)).availability_recheck_at!.toISOString());
  });

  it.each([
    ["LinkedIn", "https://www.linkedin.com/jobs/view/4900000101"],
    ["MyCareersFuture", "https://www.mycareersfuture.gov.sg/job/information-technology/synthetic-0000"],
    ["a wrapped LinkedIn link", "https://www.google.com/url?q=https%3A%2F%2Fsg.linkedin.com%2Fjobs%2Fview%2F1"],
    ["an email tracking link", "https://0123abcd.r.ap-southeast-1.awstrack.me/L0/synthetic"],
    ["a wrapped email tracking link", "https://www.google.com/url?q=https%3A%2F%2Fclick.synthetic.list-manage.com%2Ftrack%2Fclick%3Fu%3D1"],
  ])("%s is never queued and never requested, and counts as no failed read", async (_label, link) => {
    const job = await createJob({ windowEndedDaysAgo: 2, pluginKey: "manual_import", sourceName: "MANUAL_IMPORT" });
    await db().query(`UPDATE raw_job_observations SET source_url = $2, canonical_apply_url = $2 WHERE id = $1`, [job.observationId, link]);
    await db().query(`UPDATE job_versions SET source_expires_at = NOW() - INTERVAL '1 day' WHERE id = $1`, [job.jobVersionId]);
    expect(await seedAvailabilityRechecks(db(), ctx(), { jobVersionIds: [job.jobVersionId] })).toMatchObject({ candidates: 0, inserted: 0 });

    // A task queued before this rule: no request (the reader would throw), no event, no next read.
    expect(await runAvailabilityRecheck(db(), ctx(), payload(job), null, deps({ now: new Date() })))
      .toEqual({ status: "SKIPPED", reason: "LINK_NOT_READ" });
    expect(await events(job)).toEqual([]);
    expect(await pendingTasks(job, "RECHECK_AVAILABILITY")).toHaveLength(0);
    expect((await archiveInfo(job)).archived).toBe(false);
    expect(await availabilityState(job)).toBe("UNKNOWN");
  });

  it("a redirect to LinkedIn is not followed, and counts as no failed read", async () => {
    const job = await createJob({ windowEndedDaysAgo: 2, pluginKey: "manual_import", sourceName: "MANUAL_IMPORT" });
    const link = `https://careers.example.com/jobs/${job.observationId}`;
    await db().query(`UPDATE raw_job_observations SET source_url = $2, canonical_apply_url = $2 WHERE id = $1`, [job.observationId, link]);
    const requested: string[] = [];
    const result = await runAvailabilityRecheck(db(), ctx(), payload(job), null, deps({
      now: new Date(),
      fetchJobContent,
      pageFetcherDependencies: {
        resolveAddresses: async () => [{ address: "93.184.216.34", family: 4 }],
        fetchOnce: async (url) => {
          requested.push(url.toString());
          return { status: 302, headers: { location: "https://www.linkedin.com/jobs/view/4900000102" }, body: Buffer.from(""), url: url.toString() };
        },
      },
    }));
    expect(result).toEqual({ status: "SKIPPED", reason: "LINK_NOT_READ" });
    expect(requested).toEqual([link]);
    expect(await events(job)).toEqual([]);
  });

  it("a link the fetcher itself refuses (tracking, LinkedIn) counts as no failed read, never as cannot-tell", async () => {
    for (const reason of ["TRACKING_LINK_NOT_REQUESTED", "LINKEDIN_NOT_REQUESTED"] as const) {
      const job = await createJob({ windowEndedDaysAgo: 2, pluginKey: "manual_import", sourceName: "MANUAL_IMPORT" });
      const link = `https://careers.example.com/jobs/${job.observationId}`;
      await db().query(`UPDATE raw_job_observations SET source_url = $2, canonical_apply_url = $2 WHERE id = $1`, [job.observationId, link]);
      const result = await runAvailabilityRecheck(db(), ctx(), payload(job), null, deps({
        now: new Date(),
        fetchJobContent: async () => ({ kind: "BLOCKED", reason }),
      }));
      expect(result, reason).toEqual({ status: "SKIPPED", reason: "LINK_NOT_READ" });
      expect(await events(job)).toEqual([]);
      expect((await archiveInfo(job)).archived).toBe(false);
    }
  });

  it("a LinkedIn job is never requested and never archived, however long it stays unread", async () => {
    const job = await createJob({ windowEndedDaysAgo: 20, pluginKey: "greenhouse", sourceName: "GMAIL_ALERT" });
    const link = "https://www.linkedin.com/jobs/view/4900000103";
    await db().query(`UPDATE raw_job_observations SET source_url = $2, canonical_apply_url = $2 WHERE id = $1`, [job.observationId, link]);
    for (let day = 0; day < 5; day += 1) {
      await healthSignal(at(day));
      // The page and feed readers of these dependencies throw if called.
      expect(await runAvailabilityRecheck(db(), ctx(), payload(job, at(-20)), null, deps({ now: at(day), createFeedAdapter: createFeedAdapterForPosting })))
        .toEqual({ status: "SKIPPED", reason: "LINK_NOT_READ" });
    }
    expect(await events(job)).toEqual([]);
    expect((await archiveInfo(job)).archived).toBe(false);
  });

  it("a board feed that redirects into LinkedIn is not followed, counts as no failed read and never archives", async () => {
    const job = await createJob({ windowEndedDaysAgo: 2 });
    const requested: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      requested.push(String(input));
      return new Response(null, { status: 302, headers: { location: "https://www.linkedin.com/jobs/view/4900000104" } });
    }));
    try {
      const result = await runAvailabilityRecheck(db(), ctx(), payload(job), null, deps({
        now: new Date(), createFeedAdapter: createFeedAdapterForPosting, refreshSourceEvidence: refreshCanonicalJobSourceEvidence,
      }));
      expect(result).toEqual({ status: "SKIPPED", reason: "LINK_NOT_READ" });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(requested.length).toBeGreaterThan(0);
    expect(requested.filter((url) => url.includes("linkedin"))).toEqual([]);
    expect(await events(job)).toEqual([]);
    expect((await archiveInfo(job)).archived).toBe(false);
  });

  it("a passed closing date never archives for being unreadable: the job stays hidden and is read again later", async () => {
    const job = await createJob({ windowEndedDaysAgo: 1 });
    const control = await createJob({ windowEndedDaysAgo: 1 });
    await db().query(`UPDATE job_versions SET source_expires_at = $2 WHERE id = $1`, [job.jobVersionId, at(-1)]);
    const unreadable = (day: number) => deps({ now: at(day), fetchJobContent: async () => ({ kind: "BLOCKED", reason: "BOT_BLOCKED" }) });
    const last: Array<Awaited<ReturnType<typeof runAvailabilityRecheck>>> = [];
    for (const target of [job, control]) {
      let result: Awaited<ReturnType<typeof runAvailabilityRecheck>> | null = null;
      for (let day = 0; day < 4; day += 1) {
        await healthSignal(at(day));
        result = await runAvailabilityRecheck(db(), ctx(), payload(target), null, unreadable(day));
      }
      last.push(result!);
    }
    expect(last[0]).toMatchObject({ action: "RETRY_LATER", nextTaskQueued: true });
    expect((last[0] as { reasonCode: string }).reasonCode).toContain("KEPT:CLOSING_DATE_PASSED");
    expect((await archiveInfo(job)).archived).toBe(false);
    expect(await availabilityState(job)).toBe("UNKNOWN");
    // Positive control: the same reads archive a job with no closing date.
    expect(last[1]).toMatchObject({ action: "ARCHIVE_NOT_CONFIRMABLE" });
    expect((await archiveInfo(control)).archived).toBe(true);
  });

  it("feed read: absent once waits a day; absent twice in a row closes; the job is hidden, not archived", async () => {
    const job = await createJob({ windowEndedDaysAgo: 1 });
    const other = { id: "someone-else", title: "Another Role", location: { name: "Singapore" }, absolute_url: "https://boards.greenhouse.io/recheck-board/jobs/other", content: "Another synthetic posting with enough text to be valid.", status: "active" };
    stubFeed([other]);
    const feedDeps = (now: Date) => deps({
      now,
      createFeedAdapter: createFeedAdapterForPosting,
      refreshSourceEvidence: refreshCanonicalJobSourceEvidence,
    });
    const first = await runAvailabilityRecheck(db(), ctx(), payload(job), null, feedDeps(at(0)));
    expect(first).toMatchObject({ status: "RECORDED", readKind: "FEED", outcome: "FEED_ABSENT", action: "WAIT_NEXT_READ", nextTaskQueued: true });
    expect(await availabilityState(job)).toBe("UNKNOWN");
    const queued = await pendingTasks(job, "RECHECK_AVAILABILITY");
    expect(queued).toHaveLength(1);
    expect(new Date(queued[0]!.available_at).getTime()).toBe(at(1).getTime());

    const second = await runAvailabilityRecheck(db(), ctx(), payload(job), null, feedDeps(at(1)));
    expect(second).toMatchObject({ outcome: "FEED_ABSENT", action: "MARK_CLOSED", nextTaskQueued: false });
    expect(await availabilityState(job)).toBe("CLOSED");
    expect((await archiveInfo(job)).archived).toBe(false);
    expect(await events(job)).toMatchObject([
      { outcome: "FEED_ABSENT", decision: "WAIT_NEXT_READ", absent: 1 },
      { outcome: "FEED_ABSENT", decision: "MARK_CLOSED", absent: 2 },
    ]);
  });

  it("feed read: a failed read is cannot-tell; it neither closes nor counts as absence", async () => {
    const job = await createJob({ windowEndedDaysAgo: 1 });
    stubFeed("ERROR");
    const result = await runAvailabilityRecheck(db(), ctx(), payload(job), null, deps({
      now: at(0), createFeedAdapter: createFeedAdapterForPosting, refreshSourceEvidence: refreshCanonicalJobSourceEvidence,
    }));
    expect(result).toMatchObject({ outcome: "CANNOT_TELL", action: "RETRY_LATER", nextTaskQueued: true });
    expect(await availabilityState(job)).toBe("UNKNOWN");
    expect((await events(job))[0]).toMatchObject({ absent: 0, attempts: 1 });
  });

  it("feed read: the posting present refreshes it open and restarts the 7-day window", async () => {
    const job = await createJob({ windowEndedDaysAgo: 1 });
    stubFeed([job.record]);
    const result = await runAvailabilityRecheck(db(), ctx(), payload(job), null, deps({
      now: new Date(), createFeedAdapter: createFeedAdapterForPosting, refreshSourceEvidence: refreshCanonicalJobSourceEvidence,
    }));
    expect(result).toMatchObject({ outcome: "OPEN", action: "MARK_OPEN", nextTaskQueued: false });
    expect(await availabilityState(job)).toBe("OPEN");
  });

  it("cannot tell three times archives as POSTING_NOT_CONFIRMABLE by day 3 of the cycle, and keeps every record", async () => {
    const job = await createJob({ windowEndedDaysAgo: 1 });
    const login = deps({ now: at(0), fetchJobContent: async () => ({ kind: "BLOCKED", reason: "AUTH_REQUIRED" }) });
    const cycle = at(0);
    const outcomes: string[] = [];
    for (let day = 0; day <= 3; day += 1) {
      await healthSignal(at(day));
      const result = await runAvailabilityRecheck(db(), ctx(), payload(job, cycle), null, { ...login, now: () => at(day) });
      if (result.status === "RECORDED") outcomes.push(result.action);
      expect((await availabilityState(job))).not.toBe("CLOSED");
    }
    expect(outcomes).toEqual(["RETRY_LATER", "RETRY_LATER", "RETRY_LATER", "ARCHIVE_NOT_CONFIRMABLE"]);
    expect(await archiveInfo(job)).toEqual({ archived: true, reason: "POSTING_NOT_CONFIRMABLE", basis: "POSTING_LINK_UNVERIFIABLE" });
    expect((await events(job)).map((event) => event.decision)).toEqual(["RETRY_LATER", "RETRY_LATER", "RETRY_LATER", "ARCHIVE_NOT_CONFIRMABLE"]);
    const marker = await db().query(
      `SELECT details->>'rule' AS rule FROM job_archive_events WHERE canonical_job_id = $1 AND action = 'ARCHIVED'`, [job.canonicalJobId]);
    expect(marker.rows[0]?.rule).toBe("availability-recheck");
    const observations = await db().query(`SELECT COUNT(*)::int AS n FROM raw_job_observations WHERE job_version_id = $1`, [job.jobVersionId]);
    expect(observations.rows[0]?.n).toBe(1);
  });

  it("never auto-archives a saved, applied or held job; the reason is on record", async () => {
    const saved = await createJob({ windowEndedDaysAgo: 1 });
    await db().query(
      `INSERT INTO raw_job_observations (workspace_id, source_name, source_external_id, source_url, retrieved_at, company_name, title,
         description_raw, location_raw, workplace_type_raw, employment_type_raw, compensation_raw, raw_payload, raw_payload_hash,
         processing_status, job_version_id)
       VALUES ($1, 'LINKEDIN_SAVED', $2, $3, NOW() - INTERVAL '9 days', 'SAVED-CO', 'Synthetic Platform Engineer', 'x', 'Singapore',
         'UNKNOWN', 'FULL_TIME', 'UNKNOWN', '{}'::jsonb, $4, 'PROCESSED', $5)`,
      [ctx().workspaceId, `saved-${randomUUID()}`, `https://example.test/saved/${randomUUID()}`, randomUUID().replaceAll("-", "").padEnd(64, "0"), saved.jobVersionId],
    );
    const held = await createJob({ windowEndedDaysAgo: 1 });
    await db().query(
      `INSERT INTO job_archive_holds (workspace_id, canonical_job_id, hold_reason, hold_type, created_by, expires_at)
       VALUES ($1, $2, 'owner keeps it', 'USER_PRESERVE', 'test', NOW() + INTERVAL '30 days')`,
      [ctx().workspaceId, held.canonicalJobId],
    );
    for (const job of [saved, held]) {
      const cycle = at(0);
      const blocked = deps({ now: at(0), fetchJobContent: async () => ({ kind: "RETRYABLE_FAILURE", reason: "Posting provider returned HTTP 503." }) });
      for (let day = 0; day <= 3; day += 1) { await healthSignal(at(day)); await runAvailabilityRecheck(db(), ctx(), payload(job, cycle), null, { ...blocked, now: () => at(day) }); }
      expect((await archiveInfo(job)).archived).toBe(false);
      const last = (await events(job)).at(-1);
      expect(last?.decision).toBe("KEPT_PROTECTED");
      expect(last?.reason_code).toMatch(/PROTECTED:/);
      const state = await db().query(`SELECT next_check_at, last_decision FROM job_availability_recheck_state WHERE canonical_job_id = $1`, [job.canonicalJobId]);
      expect(state.rows[0]).toMatchObject({ last_decision: "KEPT_PROTECTED" });
      // A protected job is read again in 7 days; it is not abandoned.
      expect(new Date(state.rows[0]!.next_check_at).getTime()).toBeGreaterThan(at(6).getTime());
      expect((await pendingTasks(job, "RECHECK_AVAILABILITY")).some((task) => new Date(task.available_at).getTime() > at(6).getTime())).toBe(true);
    }
  });

  it("the re-check's own running task does not protect the job; another live lease does", async () => {
    const claimed = async (job: Fixture, key: string): Promise<string> => {
      const id = randomUUID();
      await db().query(
        `INSERT INTO pipeline_tasks (id, workspace_id, task_type, task_key, payload, status, lease_id, lease_expires_at)
         VALUES ($1, $2, 'RECHECK_AVAILABILITY', $3, $4::jsonb, 'RUNNING', $5, NOW() + INTERVAL '30 days')`,
        [id, ctx().workspaceId, key, JSON.stringify(payload(job)), randomUUID()]);
      return id;
    };
    const unreadable = (now: Date) => deps({ now, fetchJobContent: async () => ({ kind: "BLOCKED", reason: "AUTH_REQUIRED" }) });

    const own = await createJob({ windowEndedDaysAgo: 1, board: "own-lease" });
    const ownTask = await claimed(own, `RECHECK_AVAILABILITY:${own.jobVersionId}:own`);
    const cycle = at(0);
    for (let day = 0; day <= 3; day += 1) { await healthSignal(at(day)); await runAvailabilityRecheck(db(), ctx(), payload(own, cycle), ownTask, unreadable(at(day))); }
    expect((await archiveInfo(own)).archived).toBe(true);

    const other = await createJob({ windowEndedDaysAgo: 1, board: "other-lease" });
    const otherTask = await claimed(other, `RECHECK_AVAILABILITY:${other.jobVersionId}:mine`);
    await claimed(other, `APPLY_HARD_GATES:${other.jobVersionId}:someone-else`);
    for (let day = 0; day <= 3; day += 1) { await healthSignal(at(day)); await runAvailabilityRecheck(db(), ctx(), payload(other, cycle), otherTask, unreadable(at(day))); }
    expect((await archiveInfo(other)).archived).toBe(false);
    expect((await events(other)).at(-1)?.decision).toBe("KEPT_PROTECTED");
  });

  it("outage rule: a host-wide outage of five days never archives; an isolated dead page with other hosts healthy does; a mixture waits for the health signal", async () => {
    const dead = (now: Date) => deps({ now, fetchJobContent: async () => ({ kind: "RETRYABLE_FAILURE", reason: "Posting provider returned HTTP 503." }) });
    // The whole timeline is 100 days after the other tests' events, so their health fixtures are outside the 24 h window.
    const t = (days: number) => at(100 + days);
    const cycle = t(0);

    // Host-wide outage: every read fails, no other host succeeds. Five days of reads: never archived,
    // the job is read again in 7 days, and the host is on every event.
    const outage = await createJob({ windowEndedDaysAgo: 1, board: "outage-host" });
    for (let day = 0; day <= 5; day += 1) await runAvailabilityRecheck(db(), ctx(), payload(outage, cycle), null, dead(t(day)));
    expect((await archiveInfo(outage)).archived).toBe(false);
    const outageEvents = await db().query(`SELECT details, reason_code FROM job_availability_recheck_events WHERE canonical_job_id = $1 ORDER BY id`, [outage.canonicalJobId]);
    expect(outageEvents.rows.at(-1)!.reason_code).toContain("DEFERRED:NO_HEALTH_SIGNAL");
    expect(outageEvents.rows.every((row) => row.details.host === "boards.greenhouse.io")).toBe(true);
    const outageState = await db().query(`SELECT next_check_at FROM job_availability_recheck_state WHERE canonical_job_id = $1`, [outage.canonicalJobId]);
    expect(new Date(outageState.rows[0]!.next_check_at).getTime()).toBeGreaterThan(t(5).getTime() + 6 * 24 * 3_600_000);

    // Isolated dead page, other hosts healthy on each day: archived after four reads on four days.
    const isolated = await createJob({ windowEndedDaysAgo: 1, board: "isolated-dead" });
    for (let day = 0; day <= 3; day += 1) { await healthSignal(t(day)); await runAvailabilityRecheck(db(), ctx(), payload(isolated, cycle), null, dead(t(day))); }
    expect((await archiveInfo(isolated)).archived).toBe(true);

    // Mixture: three failed days with no health signal, then health appears on the fourth: archived then, not before.
    const mixed = await createJob({ windowEndedDaysAgo: 1, board: "mixed-host" });
    for (let day = 0; day <= 2; day += 1) await runAvailabilityRecheck(db(), ctx(), payload(mixed, cycle), null, dead(t(day)));
    expect((await archiveInfo(mixed)).archived).toBe(false);
    await healthSignal(t(3));
    await runAvailabilityRecheck(db(), ctx(), payload(mixed, cycle), null, dead(t(3)));
    expect((await archiveInfo(mixed)).archived).toBe(true);

    // Healthy elsewhere but all failures on one calendar day: not archived.
    const oneDay = await createJob({ windowEndedDaysAgo: 1, board: "one-day" });
    await healthSignal(t(0));
    for (let n = 0; n < 5; n += 1) await runAvailabilityRecheck(db(), ctx(), payload(oneDay, cycle), null, dead(new Date(t(0).getTime() + n * 60_000)));
    expect((await archiveInfo(oneDay)).archived).toBe(false);
  });

  it("page read: gone closes at once; open renews the window; login is cannot-tell", async () => {
    const gone = await createJob({ windowEndedDaysAgo: 1, board: "page-board" });
    const closed = await runAvailabilityRecheck(db(), ctx(), payload(gone), null, deps({
      now: at(0), fetchJobContent: async () => ({ kind: "UNAVAILABLE", reason: "The exact posting URL returned HTTP 404.", evidence: {} as never }),
    }));
    expect(closed).toMatchObject({ outcome: "CLOSED_BY_PAGE", action: "MARK_CLOSED" });
    expect(await availabilityState(gone)).toBe("CLOSED");
    expect((await archiveInfo(gone)).archived).toBe(false);

    const open = await createJob({ windowEndedDaysAgo: 1, board: "page-board" });
    const reopened = await runAvailabilityRecheck(db(), ctx(), payload(open), null, deps({ now: new Date(), fetchJobContent: async () => pageComplete("OPEN") }));
    expect(reopened).toMatchObject({ outcome: "OPEN", action: "MARK_OPEN" });
    expect(await availabilityState(open)).toBe("OPEN");

    const login = await createJob({ windowEndedDaysAgo: 1, board: "page-board" });
    const unreadable = await runAvailabilityRecheck(db(), ctx(), payload(login), null, deps({ now: at(0), fetchJobContent: async () => ({ kind: "BLOCKED", reason: "AUTH_REQUIRED" }) }));
    expect(unreadable).toMatchObject({ outcome: "CANNOT_TELL", action: "RETRY_LATER" });
    expect(await availabilityState(login)).toBe("UNKNOWN");
  });

  it("fault 4: the automatic re-check writes a closing posting of a waiting job through the worker, and keeps the score", async () => {
    const withScore = async (board: string) => {
      const job = await createJob({ windowEndedDaysAgo: 1, board });
      await db().query(
        `UPDATE canonical_jobs SET gate_decision = 'PASS', processing_state = 'MATCHED', processing_status = 'MATCHED',
                recommendation_requirement_score = 0.75, recommendation_coverage_score = 0.6, recommendation_evidence_completeness = 0.5,
                recommendation_outcome = 'PRIORITY', recommendation_eligibility = 'ELIGIBLE'
          WHERE id = $1`, [job.canonicalJobId]);
      return job;
    };
    const stored = async (job: Fixture) => (await db().query(
      `SELECT recommendation_requirement_score::float AS score, recommendation_coverage_score::float AS coverage,
              recommendation_outcome AS outcome, recommendation_eligibility AS eligibility,
              latest_deterministic_decision_id IS NOT NULL AS decided
         FROM canonical_jobs WHERE id = $1`, [job.canonicalJobId])).rows[0];
    const run = async (job: Fixture, read: () => Promise<JobContentResult>) => {
      const summary = await runPipelineStageTaskWorker(db(), {
        context: ctx(), taskTypes: ["RECHECK_AVAILABILITY"], jobVersionIds: [job.jobVersionId], seed: true,
        maxTasks: 1, reconcileStalePending: false, wallClockMs: 60_000, minTimeToStartTaskMs: 1,
      }, { availabilityRecheck: deps({ now: new Date(), fetchJobContent: read }) } as unknown as PipelineStageWorkerDependencies);
      expect(summary).toMatchObject({ completed: 1, failed: 0 });
    };

    const closed = await withScore("kept-page-board");
    await run(closed, async () => ({ kind: "UNAVAILABLE", reason: "The exact posting URL returned HTTP 404.", evidence: {} as never }));
    expect(await availabilityState(closed)).toBe("CLOSED");
    expect(await stored(closed)).toEqual({ score: 0.75, coverage: 0.6, outcome: "SKIP", eligibility: "INELIGIBLE", decided: true });

    const open = await withScore("kept-page-board");
    await run(open, async () => pageComplete("OPEN"));
    expect(await stored(open)).toEqual({ score: 0.75, coverage: 0.6, outcome: "PRIORITY", eligibility: "ELIGIBLE", decided: true });

    const feed = await withScore("recheck-board");
    stubFeed([feed.record]);
    const refreshed = await refreshCanonicalJobSourceEvidence(db(), {
      canonicalJobId: feed.canonicalJobId, jobVersionId: feed.jobVersionId, observationId: feed.observationId,
    }, { adapter: createFeedAdapterForPosting("greenhouse", feed.postingUrl), context: ctx(), now: () => new Date() });
    expect(refreshed).toMatchObject({ status: "REFRESHED", readinessRecomputed: true });
    expect(await stored(feed)).toEqual({ score: 0.75, coverage: 0.6, outcome: "PRIORITY", eligibility: "ELIGIBLE", decided: true });
  });

  it("restores a job this rule archived when the posting is seen open again, and leaves other archives alone", async () => {
    const job = await createJob({ windowEndedDaysAgo: 1, board: "restore-board" });
    const cycle = at(0);
    const unreadable = deps({ now: at(0), fetchJobContent: async () => ({ kind: "RETRYABLE_FAILURE", reason: "timeout" }) });
    for (let day = 0; day <= 3; day += 1) { await healthSignal(at(day)); await runAvailabilityRecheck(db(), ctx(), payload(job, cycle), null, { ...unreadable, now: () => at(day) }); }
    expect((await archiveInfo(job)).archived).toBe(true);

    await db().query("BEGIN");
    const restored = await restoreAvailabilityArchivedJob(db(), { workspaceId: ctx().workspaceId, canonicalJobId: job.canonicalJobId, context: ctx() });
    await db().query("COMMIT");
    expect(restored).toMatchObject({ restored: true, reasonCode: "RESTORED" });
    expect((await archiveInfo(job)).archived).toBe(false);

    const aged = await createJob({ windowEndedDaysAgo: 1, board: "restore-board" });
    await archiveAsAged(aged);
    expect(await restoreAvailabilityArchivedJob(db(), { workspaceId: ctx().workspaceId, canonicalJobId: aged.canonicalJobId, context: ctx() })).toBeNull();
    expect((await archiveInfo(aged)).archived).toBe(true);
  });

  it("normalizing a new OPEN observation restores a job this rule archived, and not one archived for another reason", async () => {
    const longText = "A hands-on role building and maintaining production systems for a synthetic company. ".repeat(6);
    const stage = async (externalId: string, retrievedAt: string, hashSuffix: string) => {
      const id = randomUUID();
      const url = `https://boards.greenhouse.io/reappear-board/jobs/${externalId}`;
      const payload = { id: externalId, seen: hashSuffix };
      const rawHash = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
      const evidence = buildJobSourceEvidence({
        sourceName: "GREENHOUSE", sourcePluginKey: "greenhouse", sourcePluginRevisionId: null, sourceExternalId: externalId,
        sourceUrl: url, canonicalApplyUrl: url, retrievedAt, rawPayloadHash: rawHash, rawPayload: payload,
        companyName: "Reappear Co", title: "Synthetic Analyst", locationRaw: "Singapore", workplaceTypeRaw: "REMOTE",
        employmentTypeRaw: "FULL_TIME", compensationRaw: "UNKNOWN", descriptionText: longText,
      });
      await db().query(
        `INSERT INTO raw_job_observations (id, workspace_id, source_name, source_plugin_key, source_external_id, source_url, retrieved_at,
           company_name, title, description_raw, raw_payload, raw_payload_hash, processing_status, normalized_evidence, evidence_schema_version)
         VALUES ($1, $2, 'GREENHOUSE', 'greenhouse', $3, $4, $5, 'Reappear Co', 'Synthetic Analyst', $6, $7::jsonb, $8, 'PENDING', $9::jsonb, $9::jsonb->>'schema_version')`,
        [id, ctx().workspaceId, externalId, url, retrievedAt, longText, JSON.stringify(payload), rawHash, JSON.stringify(evidence)],
      );
      return id;
    };
    const archive = async (canonicalJobId: string, details: Record<string, unknown>) => {
      await db().query("BEGIN");
      await archiveJobsAsPostingNotConfirmable(db(), { workspaceId: ctx().workspaceId, canonicalJobIds: [canonicalJobId], actor: "test", details });
      await db().query("COMMIT");
    };
    const ours = `reappear-${randomUUID()}`;
    const first = await runNormalization(db(), { context: ctx(), observationIds: [await stage(ours, new Date(Date.now() - 20 * DAY).toISOString(), "a")], limit: 1 });
    const jobId = first.details[0]?.canonicalJobId;
    if (!jobId) throw new Error("Normalization did not create the job.");
    await archive(jobId, { rule: AVAILABILITY_RECHECK_ARCHIVE_RULE });
    expect((await archiveInfo({ canonicalJobId: jobId } as Fixture)).archived).toBe(true);
    const again = await runNormalization(db(), { context: ctx(), observationIds: [await stage(ours, new Date().toISOString(), "b")], limit: 1 });
    expect(again.totalErrors).toBe(0);
    expect((await archiveInfo({ canonicalJobId: jobId } as Fixture)).archived).toBe(false);

    const other = `reappear-${randomUUID()}`;
    const second = await runNormalization(db(), { context: ctx(), observationIds: [await stage(other, new Date(Date.now() - 20 * DAY).toISOString(), "a")], limit: 1 });
    const otherId = second.details[0]?.canonicalJobId;
    if (!otherId) throw new Error("Normalization did not create the second job.");
    await archive(otherId, {});
    await runNormalization(db(), { context: ctx(), observationIds: [await stage(other, new Date().toISOString(), "b")], limit: 1 });
    expect((await archiveInfo({ canonicalJobId: otherId } as Fixture)).archived).toBe(true);
  });

  it("fills a work mode the older ingest left unknown from the Workday structured field, and queues a re-gate", async () => {
    const stored = (remoteType: string) => ({ workday: { tenant: "synthco" }, detail: { jobPostingInfo: { remoteType } } });
    const clear = await createJob({ windowEndedDaysAgo: 1, board: "wd-clear", sourceName: "WORKDAY", pluginKey: "workday", rawPayload: stored("Fully Onsite") });
    const ambiguous = await createJob({ windowEndedDaysAgo: 1, board: "wd-ambiguous", sourceName: "WORKDAY", pluginKey: "workday", rawPayload: stored("Office - Flexible") });
    const readOpen = (now: Date) => deps({ now, fetchJobContent: async () => pageComplete("OPEN") });

    const filled = await runAvailabilityRecheck(db(), ctx(), payload(clear), null, readOpen(new Date()));
    expect(filled).toMatchObject({ action: "MARK_OPEN", factsChanged: true });
    const mode = await db().query(`SELECT workplace_type FROM canonical_jobs WHERE id = $1`, [clear.canonicalJobId]);
    expect(mode.rows[0]?.workplace_type).toBe("ONSITE");
    const regate = await pendingTasks(clear, "APPLY_HARD_GATES");
    expect(regate).toHaveLength(1);
    expect(regate[0]!.payload).toMatchObject({ force_policy_recalculation: true });
    const provenance = await db().query(`SELECT details FROM job_availability_recheck_events WHERE canonical_job_id = $1`, [clear.canonicalJobId]);
    expect(provenance.rows[0]?.details.work_mode_from_structured_field).toMatchObject({
      value: "ONSITE", source_name: "WORKDAY", observation_id: clear.observationId, remote_type_raw: "Fully Onsite", replaced: "UNKNOWN",
    });

    const kept = await runAvailabilityRecheck(db(), ctx(), payload(ambiguous), null, readOpen(new Date()));
    expect(kept).toMatchObject({ action: "MARK_OPEN", factsChanged: false });
    const unknown = await db().query(`SELECT workplace_type FROM canonical_jobs WHERE id = $1`, [ambiguous.canonicalJobId]);
    expect(unknown.rows[0]?.workplace_type).toBe("UNKNOWN");
    expect(await pendingTasks(ambiguous, "APPLY_HARD_GATES")).toHaveLength(0);
  });

  it("a page fills an UNKNOWN work mode and location from an explicit statement and queues a re-gate; it never overwrites a known value", async () => {
    const eventDetails = async (job: Fixture) =>
      (await db().query(`SELECT details FROM job_availability_recheck_events WHERE canonical_job_id = $1`, [job.canonicalJobId])).rows[0]?.details;
    const state = async (job: Fixture) =>
      (await db().query(`SELECT workplace_type, location FROM canonical_jobs WHERE id = $1`, [job.canonicalJobId])).rows[0];

    const unknown = await createJob({ windowEndedDaysAgo: 1, board: "facts-unknown", workplaceType: "UNKNOWN", location: "Unknown" });
    const filled = await runAvailabilityRecheck(db(), ctx(), payload(unknown), null, deps({
      now: new Date(), fetchJobContent: async () => pageComplete("OPEN", "HYBRID", "London, United Kingdom"),
    }));
    expect(filled).toMatchObject({ action: "MARK_OPEN", factsChanged: true });
    expect(await state(unknown)).toMatchObject({ workplace_type: "HYBRID", location: "London, United Kingdom" });
    expect(await pendingTasks(unknown, "APPLY_HARD_GATES")).toHaveLength(1);
    expect((await eventDetails(unknown)).facts_applied_from_page).toMatchObject({ work_mode: { before: "UNKNOWN", after: "HYBRID" } });

    // A known value is never overwritten; a contradiction is stored with both values and nothing is re-gated.
    const known = await createJob({ windowEndedDaysAgo: 1, board: "facts-known", workplaceType: "ONSITE", location: "Singapore", processingState: "MATCHED" });
    const contradicted = await runAvailabilityRecheck(db(), ctx(), payload(known), null, deps({
      now: new Date(), fetchJobContent: async () => pageComplete("OPEN", "HYBRID", "London"),
    }));
    expect(contradicted).toMatchObject({ action: "MARK_OPEN", factsChanged: false });
    expect(await state(known)).toMatchObject({ workplace_type: "ONSITE", location: "Singapore" });
    expect(await pendingTasks(known, "APPLY_HARD_GATES")).toHaveLength(0);
    // The conflict is on the event only: the re-check writes no job status column.
    expect((await db().query(`SELECT processing_state FROM canonical_jobs WHERE id = $1`, [known.canonicalJobId])).rows[0]?.processing_state).toBe("MATCHED");
    expect((await eventDetails(known)).facts_conflict).toMatchObject({
      work_mode: { known: "ONSITE", page: "HYBRID" }, territory: { known: "singapore", page: "london" }, source_name: "GREENHOUSE",
    });

    const rejected = await createJob({ windowEndedDaysAgo: 1, board: "facts-rejected", workplaceType: "ONSITE", location: "Singapore", processingState: "HARD_REJECTED" });
    await runAvailabilityRecheck(db(), ctx(), payload(rejected), null, deps({ now: new Date(), fetchJobContent: async () => pageComplete("OPEN", "HYBRID", "Singapore") }));
    expect((await state(rejected)).workplace_type).toBe("ONSITE");
    expect((await db().query(`SELECT processing_state FROM canonical_jobs WHERE id = $1`, [rejected.canonicalJobId])).rows[0]?.processing_state).toBe("HARD_REJECTED");

    // The same place written differently is not a conflict.
    const same = await createJob({ windowEndedDaysAgo: 1, board: "facts-same", workplaceType: "HYBRID", location: "Singapore" });
    await runAvailabilityRecheck(db(), ctx(), payload(same), null, deps({ now: new Date(), fetchJobContent: async () => pageComplete("OPEN", "HYBRID", "Singapore, SG") }));
    expect((await eventDetails(same)).facts_conflict).toBeUndefined();

    // Hostile or ambiguous page text is ignored: only the closed list REMOTE / HYBRID / ONSITE fills a fact.
    const hostile = await createJob({ windowEndedDaysAgo: 1, board: "facts-hostile", workplaceType: "UNKNOWN", location: "Singapore" });
    const ignored = await runAvailabilityRecheck(db(), ctx(), payload(hostile), null, deps({
      now: new Date(), fetchJobContent: async () => pageComplete("OPEN", "remote work possible for some roles", null),
    }));
    expect(ignored).toMatchObject({ action: "MARK_OPEN", factsChanged: false });
    expect(await state(hostile)).toMatchObject({ workplace_type: "UNKNOWN" });
    expect(await pendingTasks(hostile, "APPLY_HARD_GATES")).toHaveLength(0);
  });

  it("Workday: the employer listing is the feed reading; absence counts only from a complete listing, twice in a row", async () => {
    const stored = { workday: { host: "synth.wd5.myworkdayjobs.com", tenant: "synth", site: "ext", external_path: "/job/X_R1" } };
    const job = await createJob({ windowEndedDaysAgo: 1, board: "wd-feed", sourceName: "WORKDAY", pluginKey: "workday", rawPayload: stored });
    const built = createWorkdayListingAdapter({ rawPayload: stored, companyName: "SYNTH", title: "synthetic platform engineer" });
    expect(built?.sourceName).toBe("WORKDAY");
    expect(createWorkdayListingAdapter({ rawPayload: {}, companyName: "SYNTH", title: "t" })).toBeNull();

    const listing = new WorkdayAdapter({ config: { host: "synth.wd5.myworkdayjobs.com", tenant: "synth", site: "ext", companyName: "SYNTH" }, searchTerms: ["synthetic platform engineer"] });
    const stats = (over: Partial<NonNullable<WorkdayAdapter["lastRunStats"]>>) => ({
      facet: null, searchRequests: 1, detailRequests: 0, termsCompleted: 1, truncatedTerms: [], hitsSeen: 0, notSingapore: 0, detailsGone: 0, stoppedForBudget: false, ...over,
    });
    const absentDeps = (now: Date) => deps({
      now,
      createFeedAdapter: () => listing,
      refreshSourceEvidence: async (_c, request) => ({ ...request, status: "UNAVAILABLE" as const }),
    });

    listing.lastRunStats = stats({ stoppedForBudget: true });
    const cut = await runAvailabilityRecheck(db(), ctx(), payload(job), null, absentDeps(at(0)));
    expect(cut).toMatchObject({ outcome: "CANNOT_TELL", action: "RETRY_LATER" });
    expect((await events(job)).at(-1)).toMatchObject({ absent: 0 });

    listing.lastRunStats = stats({});
    const first = await runAvailabilityRecheck(db(), ctx(), payload(job), null, absentDeps(at(1)));
    expect(first).toMatchObject({ readKind: "FEED", outcome: "FEED_ABSENT", action: "WAIT_NEXT_READ" });
    const second = await runAvailabilityRecheck(db(), ctx(), payload(job), null, absentDeps(at(2)));
    expect(second).toMatchObject({ outcome: "FEED_ABSENT", action: "MARK_CLOSED" });
    expect(await availabilityState(job)).toBe("CLOSED");
  });

  it("records the public error on the event when the readiness recompute throws, and keeps the verdict", async () => {
    const decider = await import("../../pipeline/recommendationDecider.js");
    const spy = vi.spyOn(decider, "runRecommendationDecider").mockRejectedValueOnce(new Error("synthetic decider failure"));
    try {
      const job = await createJob({ windowEndedDaysAgo: 1, board: "decider-fails" });
      const result = await runAvailabilityRecheck(db(), ctx(), payload(job), null, deps({
        now: at(0), fetchJobContent: async () => ({ kind: "UNAVAILABLE", reason: "The exact posting URL returned HTTP 404.", evidence: {} as never }),
      }));
      expect(result).toMatchObject({ action: "MARK_CLOSED" });
      expect(await availabilityState(job)).toBe("CLOSED");
      const event = await db().query(`SELECT details FROM job_availability_recheck_events WHERE canonical_job_id = $1`, [job.canonicalJobId]);
      expect(event.rows[0]?.details).toMatchObject({ readiness_recomputed: false });
      expect(typeof event.rows[0]?.details.readiness_error).toBe("string");
      expect(event.rows[0]?.details.readiness_error.length).toBeGreaterThan(0);
    } finally {
      spy.mockRestore();
    }
  });

  it("a failure while recording rolls back the fact change, the event and the re-gate together", async () => {
    const job = await createJob({ windowEndedDaysAgo: 1, board: "atomic", workplaceType: "UNKNOWN" });
    // Make the event insert fail after the fact update has run.
    await db().query(`ALTER TABLE job_availability_recheck_events ADD CONSTRAINT fail_for_test CHECK (reason_code <> 'POSTING_CONFIRMED_OPEN') NOT VALID`);
    try {
      await expect(runAvailabilityRecheck(db(), ctx(), payload(job), null, deps({
        now: new Date(), fetchJobContent: async () => pageComplete("OPEN", "HYBRID", null),
      }))).rejects.toThrow();
    } finally {
      await db().query(`ALTER TABLE job_availability_recheck_events DROP CONSTRAINT fail_for_test`);
    }
    const row = await db().query(`SELECT workplace_type FROM canonical_jobs WHERE id = $1`, [job.canonicalJobId]);
    expect(row.rows[0]?.workplace_type).toBe("UNKNOWN");
    expect(await events(job)).toHaveLength(0);
    expect(await pendingTasks(job, "APPLY_HARD_GATES")).toHaveLength(0);
  });

  it("is skipped, not recorded, for a job that is archived or whose version moved on", async () => {
    const job = await createJob({ windowEndedDaysAgo: 1, board: "skip-board" });
    const stale = await runAvailabilityRecheck(db(), ctx(), { ...payload(job), job_version_id: randomUUID() }, null, deps({ now: at(0) }));
    expect(stale).toEqual({ status: "SKIPPED", reason: "STALE_VERSION" });
    await archiveAsAged(job);
    expect(await runAvailabilityRecheck(db(), ctx(), payload(job), null, deps({ now: at(0) }))).toEqual({ status: "SKIPPED", reason: "JOB_ARCHIVED" });
    expect(await events(job)).toHaveLength(0);
  });

  it("the normal worker seeds the due job, reads it and completes the task with a recorded result", async () => {
    const job = await createJob({ windowEndedDaysAgo: 1, board: "worker-board" });
    const fakeDeps = {
      availabilityRecheck: deps({ now: new Date(), fetchJobContent: async () => pageComplete("OPEN") }),
    } as unknown as PipelineStageWorkerDependencies;
    const summary = await runPipelineStageTaskWorker(db(), {
      context: ctx(), taskTypes: ["RECHECK_AVAILABILITY"], jobVersionIds: [job.jobVersionId], seed: true,
      maxTasks: 5, reconcileStalePending: false, wallClockMs: 60_000, minTimeToStartTaskMs: 1,
    }, fakeDeps);
    expect(summary.seeded?.byType.RECHECK_AVAILABILITY).toEqual({ inserted: 1, existing: 0 });
    expect(summary.completed).toBe(1);
    expect(summary.failed).toBe(0);
    expect(await availabilityState(job)).toBe("OPEN");
    expect(await events(job)).toHaveLength(1);
  });
});
