/**
 * RECHECK_AVAILABILITY: one posting read when a job's availability window has run out.
 *
 * The read re-evaluates three facts of the posting: open or closed, work mode, hiring territory.
 * What the read means is decided by the pure rule in src/decision/availabilityRecheck.ts; this module
 * performs the read, stores the verdict and acts on it:
 *
 *   OPEN     -> evidence refreshed (feed: refreshCanonicalJobSourceEvidence; page: a new evidence event),
 *               the 7-day window starts again; a job archived by this rule is restored.
 *   CLOSED   -> availability CLOSED is stored as evidence; the lists hide the job through
 *               v_job_availability_current. Nothing is archived or deleted.
 *
 * A passed closing date is not a closure: it hides the job and queues a read here, and only that read
 * can close it. A read that confirms the posting open after the date supersedes the date. While the date
 * stands, a posting that cannot be read is never archived for it: it stays hidden and is read again later.
 *
 * The automatic read never requests a link the manual check never requests (src/ingestion/availabilityCheckLinks.ts:
 * LinkedIn, MyCareersFuture and the other aggregators, job boards), redirects included. Such a job is not queued; a
 * task already queued ends without an event, so it counts as no read and no failure, and the job stays hidden.
 *   CANNOT TELL / WAIT -> the next read is queued (one day later); after 3 retries, or at day 10 of the
 *               cycle, the job is archived as POSTING_NOT_CONFIRMABLE through the archive service.
 *               A job the owner saved or applied to, or that a hold covers, is never auto-archived.
 *
 * A MANUAL check (src/tasks/manualAvailabilityCheck.ts) reads the posting page once and stores availability
 * evidence only. It never queues a retry or a re-gate, changes no job fact, never archives, adds nothing to the
 * cannot-tell or absence counters, and its events are ignored by the archive gate and by the task-key sequence.
 *
 * No read, manual or automatic, clears a stored result: the decision recompute carries a stored score forward.
 *
 * Reads are rate-limited per host, using the source plugin manifest's requests_per_minute when the
 * source has one. A job whose work mode or territory changed is queued for a forced re-gate through
 * the hook the stage worker supplies, so the normal tasks carry it on.
 */
import crypto from "node:crypto";
import path from "node:path";

import pg from "pg";
import { z } from "zod";

import { loadStructuredFile } from "../config/structuredLoader.js";
import { SourcePluginSchema } from "../contracts/index.js";
import { AvailabilityEvidenceSchema, JobSourceEvidenceSchema, type JobSourceEvidence } from "../contracts/jobSourceEvidence.js";
import {
  decideRecheck,
  EMPTY_RECHECK_COUNTERS,
  type CannotTellReason,
  type RecheckAction,
  type RecheckCounters,
  type RecheckDecision,
  type RecheckReadKind,
  type RecheckReadOutcome,
} from "../decision/availabilityRecheck.js";
import { assessAvailability } from "../decision/availability.js";
import { structuredWorkModeFromObservation, workdayRemoteTypeFromPayload } from "../decision/structuredWorkMode.js";
import { blockedLinkReason, loadJobBoardHosts } from "../ingestion/availabilityCheckLinks.js";
import { AshbyAdapter } from "../ingestion/adapters/ashbyAdapter.js";
import type { BaseSourceAdapter } from "../ingestion/adapters/baseAdapter.js";
import { GreenhouseAdapter } from "../ingestion/adapters/greenhouseAdapter.js";
import { LeverAdapter } from "../ingestion/adapters/leverAdapter.js";
import { WorkdayAdapter } from "../ingestion/adapters/workdayAdapter.js";
import {
  fetchJobContent,
  type JobContentResult,
  type PostingFetcherDependencies,
} from "../ingestion/jobContentFetcher.js";
import { buildEvidenceRevisionHash } from "../ingestion/jobSourceEvidence.js";
import {
  refreshCanonicalJobSourceEvidence,
  type SourceEvidenceRefreshResult,
} from "../ingestion/sourceEvidenceRefresh.js";
import { SourceBroker } from "../ingestion/sourceBroker.js";
import { normalizeWorkMode } from "../pipeline/workModeNormalizer.js";
import { runRecommendationDecider } from "../pipeline/recommendationDecider.js";
import {
  AVAILABILITY_RECHECK_ARCHIVE_RULE,
  archiveJobsAsPostingNotConfirmable,
  readAutomaticArchiveProtection,
} from "../services/jobArchive.js";
import { publicErrorSummary } from "../security/publicErrorSummary.js";
import type { WorkspaceContext } from "../workspace/context.js";
import { pipelineTaskStageVersion } from "./pipelineTaskCurrentness.js";
import { enqueuePipelineTask, enqueuePipelineTasks, type EnqueuePipelineTaskInput } from "./pipelineTasks.js";
import { seedPastQueuedWork } from "./seedQueryScope.js";
import { createTaskIntentV2 } from "./taskIntent.js";

export const RECHECK_AVAILABILITY_TASK_TYPE = "RECHECK_AVAILABILITY" as const;
export const RECHECK_AVAILABILITY_STAGE_VERSION = "availability_recheck_v2" as const;

/** OPEN lasts 7 days when the posting itself was read (same rule as the source-evidence builder). */
const OPEN_WINDOW_MS = 7 * 24 * 3_600_000;
const CLOSED_WINDOW_MS = 24 * 3_600_000;
const DEFAULT_PAGE_INTERVAL_MS = 2_000;
const PROTECTED_RECHECK_MS = 7 * 24 * 3_600_000;
const OUTAGE_RECHECK_MS = 7 * 24 * 3_600_000;
const HEALTH_WINDOW_MS = 24 * 3_600_000;

type Queryable = Pick<pg.PoolClient, "query">;

export const RecheckTaskPayloadSchema = z.object({
  canonical_job_id: z.string().uuid(),
  job_version_id: z.string().uuid(),
  /** End of the expired window; anchors the day-10 limit. */
  cycle_started_at: z.string().datetime(),
}).passthrough();
export type RecheckTaskPayload = z.infer<typeof RecheckTaskPayloadSchema>;

export interface FactsChange {
  readonly workMode: { readonly before: string; readonly after: string } | null;
  readonly territory: { readonly before: string; readonly after: string } | null;
}

export interface AvailabilityRecheckDependencies {
  readonly fetchJobContent: typeof fetchJobContent;
  readonly pageFetcherDependencies?: PostingFetcherDependencies;
  readonly refreshSourceEvidence: typeof refreshCanonicalJobSourceEvidence;
  readonly createFeedAdapter: (sourcePluginKey: string, sourceUrl: string, posting?: FeedPostingContext) => BaseSourceAdapter | null;
  readonly requestsPerMinute: (sourcePluginKey: string | null) => Promise<number | null>;
  /** Job-board hosts of the link rule; read from the source manifests when not given. */
  readonly jobBoardHosts?: readonly string[];
  readonly throttle: HostThrottle;
  readonly now: () => Date;
}

export type AvailabilityRecheckResult =
  | { readonly status: "SKIPPED"; readonly reason: "JOB_ARCHIVED" | "JOB_NOT_FOUND" | "STALE_VERSION" | "NOT_ELIGIBLE" | "LINK_NOT_READ" }
  | {
      readonly status: "RECORDED";
      readonly readKind: RecheckReadKind;
      readonly outcome: RecheckReadOutcome["kind"];
      readonly action: RecheckAction | "KEPT_PROTECTED";
      readonly reasonCode: string;
      readonly nextTaskQueued: boolean;
      readonly factsChanged: boolean;
    };

/** Minimum gap between two reads of one host, in this process. Injected clock and sleep for tests. */
export class HostThrottle {
  private readonly nextAllowedAt = new Map<string, number>();

  constructor(
    private readonly clock: () => number = () => Date.now(),
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {}

  async acquire(host: string, intervalMs: number): Promise<void> {
    const key = host.toLowerCase();
    const now = this.clock();
    const allowedAt = Math.max(now, this.nextAllowedAt.get(key) ?? 0);
    this.nextAllowedAt.set(key, allowedAt + intervalMs);
    const wait = allowedAt - now;
    if (wait > 0) await this.sleep(wait);
  }
}

const sharedThrottle = new HostThrottle();

async function loadManifestRequestsPerMinute(sourcePluginKey: string | null): Promise<number | null> {
  if (!sourcePluginKey || !/^[a-z0-9_-]+$/i.test(sourcePluginKey)) return null;
  try {
    const plugin = (await loadStructuredFile(
      path.resolve(process.cwd(), "config", "source-plugins", `${sourcePluginKey.toLowerCase()}.yml`),
      SourcePluginSchema,
    )).data;
    const rpm = plugin.request.rate_limit.requests_per_minute;
    return Number.isFinite(rpm) && rpm > 0 ? rpm : null;
  } catch {
    // A missing or unreadable manifest falls back to the conservative default interval.
    return null;
  }
}

/** What the stored posting says about itself; the Workday listing is rebuilt from it. */
export interface FeedPostingContext {
  readonly rawPayload: unknown;
  readonly companyName: string;
  readonly title: string;
}

function workdayTenantFromPayload(rawPayload: unknown): { host: string; tenant: string; site: string } | null {
  if (rawPayload === null || typeof rawPayload !== "object" || Array.isArray(rawPayload)) return null;
  const workday = (rawPayload as Record<string, unknown>).workday;
  if (workday === null || typeof workday !== "object" || Array.isArray(workday)) return null;
  const record = workday as Record<string, unknown>;
  const { host, tenant, site } = record;
  return typeof host === "string" && typeof tenant === "string" && typeof site === "string" ? { host, tenant, site } : null;
}

/**
 * The employer's Workday listing, searched for this posting's own title, using the tenant stored with
 * the posting. A bounded listing: it is trusted for absence only when its last page was not cut short
 * (see workdayListingComplete).
 */
export function createWorkdayListingAdapter(posting: FeedPostingContext): WorkdayAdapter | null {
  const tenant = workdayTenantFromPayload(posting.rawPayload);
  if (!tenant || posting.title.trim() === "" || posting.companyName.trim() === "") return null;
  try {
    return new WorkdayAdapter({
      config: { ...tenant, companyName: posting.companyName },
      searchTerms: [posting.title],
      limits: { searchTermsPerRun: 1, maxPagesPerTerm: 5 },
    });
  } catch {
    return null;
  }
}

/** True when the listing was read to its end: not stopped for budget and no search term cut short. */
export function workdayListingComplete(adapter: BaseSourceAdapter): boolean {
  if (!(adapter instanceof WorkdayAdapter)) return true;
  const stats = adapter.lastRunStats;
  return stats !== null && !stats.stoppedForBudget && stats.truncatedTerms.length === 0;
}

/** Official ATS board feeds this task can read without a login. Same rules as the scoped pilot. */
export function createFeedAdapterForPosting(sourcePluginKey: string, sourceUrl: string, posting?: FeedPostingContext): BaseSourceAdapter | null {
  if (sourcePluginKey.trim().toLowerCase() === "workday") return posting ? createWorkdayListingAdapter(posting) : null;
  let url: URL;
  try {
    url = new URL(sourceUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  const pathParts = url.pathname.split("/").filter(Boolean);
  const pluginKey = sourcePluginKey.trim().toLowerCase();
  if (pluginKey === "ashby" && url.hostname === "jobs.ashbyhq.com" && pathParts.length >= 2) {
    return new AshbyAdapter(pathParts[0]);
  }
  if (pluginKey === "greenhouse" &&
      ["boards.greenhouse.io", "job-boards.greenhouse.io"].includes(url.hostname) &&
      pathParts.length >= 2) {
    return new GreenhouseAdapter(pathParts[0]);
  }
  if (pluginKey === "lever" && url.hostname === "jobs.lever.co" && pathParts.length >= 2) {
    return new LeverAdapter(pathParts[0]);
  }
  return null;
}

export function defaultAvailabilityRecheckDependencies(): AvailabilityRecheckDependencies {
  return {
    fetchJobContent,
    refreshSourceEvidence: refreshCanonicalJobSourceEvidence,
    createFeedAdapter: createFeedAdapterForPosting,
    requestsPerMinute: loadManifestRequestsPerMinute,
    throttle: sharedThrottle,
    now: () => new Date(),
  };
}

/** Maps a posting page read to the rule's outcome. A page that cannot be read is never "closed". */
export function outcomeFromPageRead(result: JobContentResult): RecheckReadOutcome {
  switch (result.kind) {
    case "COMPLETE":
      return result.posting.availability === "CLOSED"
        ? { kind: "CLOSED_BY_PAGE", reasonCode: "PAGE_STATES_POSTING_CLOSED" }
        : { kind: "OPEN" };
    case "UNAVAILABLE": {
      const notFound = /HTTP (404|410)\b/.test(result.reason);
      return { kind: "CLOSED_BY_PAGE", reasonCode: notFound ? "PAGE_NOT_FOUND" : "PAGE_NO_LONGER_ACCEPTING" };
    }
    case "IDENTITY_CONFLICT":
      return { kind: "CANNOT_TELL", reason: "IDENTITY_CONFLICT" };
    case "RETRYABLE_FAILURE": {
      const reason: CannotTellReason = /rate limit/i.test(result.reason)
        ? "RATE_LIMITED"
        : /HTTP 5\d\d|HTTP 408/.test(result.reason) ? "SERVER_ERROR" : "TIMEOUT_OR_NETWORK";
      return { kind: "CANNOT_TELL", reason };
    }
    case "BLOCKED": {
      const reason: CannotTellReason = result.reason === "AUTH_REQUIRED"
        ? "PAYWALL_OR_LOGIN"
        : result.reason === "BOT_BLOCKED"
          ? "BOT_BLOCKED"
          : result.reason === "MISSING_POSTING_URL" ? "NO_POSTING_LINK" : "UNSUPPORTED_SOURCE";
      return { kind: "CANNOT_TELL", reason };
    }
  }
}

/** Maps a source-feed refresh to the rule's outcome. Only a complete snapshot without the posting is absence. */
export function outcomeFromFeedRefresh(result: SourceEvidenceRefreshResult): RecheckReadOutcome | "STALE" {
  switch (result.status) {
    case "REFRESHED":
    case "READINESS_REFRESH_PENDING":
      return { kind: "OPEN" };
    case "UNAVAILABLE":
      return { kind: "FEED_ABSENT" };
    case "CONFLICT":
      return { kind: "CANNOT_TELL", reason: "FEED_RECORD_CONFLICT" };
    case "FETCH_FAILED":
      return { kind: "CANNOT_TELL", reason: "TIMEOUT_OR_NETWORK" };
    case "UNSUPPORTED":
      return {
        kind: "CANNOT_TELL",
        reason: result.reasonCode === "SOURCE_DATA_UNSUPPORTED" ? "INCOMPLETE_FEED" : "UNSUPPORTED_SOURCE",
      };
    case "STALE_VERSION":
      return "STALE";
    case "NOT_LINKED":
      return { kind: "CANNOT_TELL", reason: "UNSUPPORTED_SOURCE" };
  }
}

interface RecheckTarget extends pg.QueryResultRow {
  canonical_job_id: string;
  latest_job_version_id: string | null;
  archived_at: Date | null;
  is_test_fixture: boolean;
  processing_state: string | null;
  company_name: string;
  normalized_title: string;
  canonical_url: string | null;
  workplace_type: string | null;
  location: string | null;
  gate_decision: string | null;
  availability_recheck_at: Date | null;
  source_expires_at: Date | null;
}

interface RecheckObservation extends pg.QueryResultRow {
  observation_id: string;
  source_name: string;
  source_plugin_key: string | null;
  source_url: string | null;
  canonical_apply_url: string | null;
  location_raw: string | null;
  workplace_type_raw: string | null;
  raw_payload: unknown;
  derived_from_observation_id: string | null;
}

async function loadTarget(client: Queryable, workspaceId: string, canonicalJobId: string): Promise<RecheckTarget | null> {
  const { rows } = await client.query<RecheckTarget>(
    `SELECT canonical.id::text AS canonical_job_id,
            canonical.latest_job_version_id::text AS latest_job_version_id,
            canonical.archived_at,
            canonical.is_test_fixture,
            COALESCE(canonical.processing_state, canonical.processing_status) AS processing_state,
            canonical.company_name,
            canonical.normalized_title,
            canonical.canonical_url,
            canonical.workplace_type,
            canonical.location,
            canonical.gate_decision,
            version.availability_recheck_at,
            version.source_expires_at
       FROM canonical_jobs canonical
       LEFT JOIN job_versions version
         ON version.workspace_id = canonical.workspace_id AND version.id = canonical.latest_job_version_id
      WHERE canonical.workspace_id = $1::uuid AND canonical.id = $2::uuid`,
    [workspaceId, canonicalJobId],
  );
  return rows[0] ?? null;
}

async function loadObservation(client: Queryable, workspaceId: string, jobVersionId: string): Promise<RecheckObservation | null> {
  // The retrieved posting is preferred over the alert card that led to it.
  const { rows } = await client.query<RecheckObservation>(
    `SELECT observation.id::text AS observation_id,
            observation.source_name,
            observation.source_plugin_key,
            observation.source_url,
            observation.canonical_apply_url,
            observation.location_raw,
            observation.workplace_type_raw,
            observation.raw_payload,
            observation.derived_from_observation_id::text AS derived_from_observation_id
       FROM raw_job_observations observation
      WHERE observation.workspace_id = $1::uuid AND observation.job_version_id = $2::uuid
      ORDER BY (observation.source_name = 'GMAIL_ALERT') ASC, observation.retrieved_at DESC, observation.id ASC
      LIMIT 1`,
    [workspaceId, jobVersionId],
  );
  return rows[0] ?? null;
}

async function loadCounters(client: Queryable, workspaceId: string, canonicalJobId: string): Promise<RecheckCounters> {
  const { rows } = await client.query<{
    consecutive_absent_reads: number;
    cannot_tell_attempts: number;
    cycle_started_at: Date | null;
  }>(
    `SELECT consecutive_absent_reads, cannot_tell_attempts, cycle_started_at
       FROM job_availability_recheck_state
      WHERE workspace_id = $1::uuid AND canonical_job_id = $2::uuid`,
    [workspaceId, canonicalJobId],
  );
  const row = rows[0];
  return row
    ? {
        consecutiveAbsentReads: row.consecutive_absent_reads,
        cannotTellAttempts: row.cannot_tell_attempts,
        cycleStartedAt: row.cycle_started_at,
      }
    : EMPTY_RECHECK_COUNTERS;
}

/** Automatic reads only: a manual check never changes the sequence the task keys are built from. */
async function countEvents(client: Queryable, workspaceId: string, canonicalJobId: string): Promise<number> {
  const { rows } = await client.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM job_availability_recheck_events
      WHERE workspace_id = $1::uuid AND canonical_job_id = $2::uuid
        AND COALESCE(details->>'trigger', '') <> 'MANUAL'`,
    [workspaceId, canonicalJobId],
  );
  return rows[0]?.count ?? 0;
}

/** `countEvents` for a list of jobs, in one query. */
async function countEventsByJob(client: Queryable, workspaceId: string, canonicalJobIds: readonly string[]): Promise<Map<string, number>> {
  const { rows } = await client.query<{ id: string; count: number }>(
    `SELECT canonical_job_id::text AS id, COUNT(*)::int AS count FROM job_availability_recheck_events
      WHERE workspace_id = $1::uuid AND canonical_job_id = ANY($2::uuid[])
        AND COALESCE(details->>'trigger', '') <> 'MANUAL'
      GROUP BY canonical_job_id`,
    [workspaceId, [...canonicalJobIds]],
  );
  return new Map(rows.map((row) => [row.id, row.count]));
}

function hostOf(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

const CLOSED_WORK_MODES = ["REMOTE", "HYBRID", "ONSITE"] as const;

/** Two location strings agree when one contains the other after normalising (so "Singapore" and "Singapore, SG" agree). */
function locationsAgree(known: string | null, page: string): boolean {
  const a = normalizedLocation(known);
  const b = normalizedLocation(page);
  return a === b || a.includes(b) || b.includes(a);
}

function normalizedLocation(value: string | null): string {
  return (value ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Work mode or territory differs between the stored observation and what the read found. An unknown
 * value on either side is never a change: an unreadable fact does not overwrite a known one.
 */
export function compareFacts(
  before: { workplaceTypeRaw: string | null; locationRaw: string | null },
  after: { workplaceTypeRaw: string | null; locationRaw: string | null },
): FactsChange {
  const modeBefore = normalizeWorkMode(before.workplaceTypeRaw);
  const modeAfter = normalizeWorkMode(after.workplaceTypeRaw);
  const workMode = modeAfter !== "UNKNOWN" && modeBefore !== modeAfter
    ? { before: modeBefore, after: modeAfter }
    : null;
  const locBefore = normalizedLocation(before.locationRaw);
  const locAfter = normalizedLocation(after.locationRaw);
  const territory = locAfter !== "" && locAfter !== "unknown" && locBefore !== locAfter
    ? { before: locBefore, after: locAfter }
    : null;
  return { workMode, territory };
}

function evidenceNow(
  status: "OPEN" | "CLOSED",
  now: Date,
  reasonCode: string,
  method: z.infer<typeof AvailabilityEvidenceSchema>["verification_method"],
): z.infer<typeof AvailabilityEvidenceSchema> {
  return AvailabilityEvidenceSchema.parse({
    status,
    verified_at: now.toISOString(),
    expires_at: new Date(now.getTime() + (status === "OPEN" ? OPEN_WINDOW_MS : CLOSED_WINDOW_MS)).toISOString(),
    verification_method: method,
    reason_code: reasonCode,
    evidence: [],
  });
}

/**
 * Stores an availability verdict as a new evidence event (the read model takes the latest event) and
 * on the job version, then recomputes readiness. Used for a page read and for closing on feed absence;
 * a successful feed match is stored by refreshCanonicalJobSourceEvidence itself.
 */
async function storeVerdict(
  client: pg.PoolClient,
  context: WorkspaceContext,
  target: { canonicalJobId: string; jobVersionId: string; observation: RecheckObservation },
  verdict: { status: "OPEN" | "CLOSED"; reasonCode: string; method: z.infer<typeof AvailabilityEvidenceSchema>["verification_method"] },
  now: Date,
): Promise<{ readinessRecomputed: boolean; readinessError: string | null }> {
  const availability = evidenceNow(verdict.status, now, verdict.reasonCode, verdict.method);
  const current = await client.query<{ job_source_evidence: unknown }>(
    `SELECT job_source_evidence
       FROM v_application_readiness_current
      WHERE workspace_id = $1::uuid AND canonical_job_id = $2::uuid`,
    [context.workspaceId, target.canonicalJobId],
  );
  const currentEvidence = current.rows[0]?.job_source_evidence ?? null;
  let evidence: JobSourceEvidence | null = null;
  if (currentEvidence !== null) {
    const parsed = JobSourceEvidenceSchema.safeParse(currentEvidence);
    if (parsed.success) evidence = JobSourceEvidenceSchema.parse({ ...parsed.data, availability });
  }

  await client.query("BEGIN");
  try {
    if (evidence !== null) {
      const broker = new SourceBroker(client, context);
      await broker.startRun("RUNNING");
      const payload = { availability_recheck: { status: verdict.status, reason_code: verdict.reasonCode, verified_at: availability.verified_at } };
      await broker.recordCandidateDisposition({
        sourcePluginKey: target.observation.source_plugin_key ?? target.observation.source_name.toLowerCase(),
        planKey: `availability-recheck:${target.jobVersionId}`,
        laneKey: null,
        sourceExternalId: null,
        sourceUrl: target.observation.source_url,
        rawPayloadHash: crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
        rawPayload: payload,
        normalizedEvidence: evidence,
        disposition: "DUPLICATE",
        reasonCode: verdict.reasonCode,
        reasonDetail: `job_version_id=${target.jobVersionId}; observation_id=${target.observation.observation_id}; availability re-check`,
        canonicalJobId: target.canonicalJobId,
        observationId: target.observation.observation_id,
      }, null);
      await broker.endRun("COMPLETED");
    }
    await client.query(
      `UPDATE job_versions
          SET availability_status = $1,
              availability_evidence = $2::jsonb,
              availability_verified_at = $3::timestamptz,
              availability_recheck_at = $4::timestamptz,
              evidence_revision_hash = COALESCE($5, evidence_revision_hash)
        WHERE workspace_id = $6::uuid AND canonical_job_id = $7::uuid AND id = $8::uuid`,
      [
        verdict.status,
        JSON.stringify(availability),
        availability.verified_at,
        availability.expires_at,
        evidence !== null ? buildEvidenceRevisionHash(evidence) : null,
        context.workspaceId,
        target.canonicalJobId,
        target.jobVersionId,
      ],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }

  try {
    const readiness = await runRecommendationDecider(client, {
      context,
      canonicalJobIds: [target.canonicalJobId],
      jobVersionIds: [target.jobVersionId],
    });
    return {
      readinessRecomputed: readiness.errors === 0,
      readinessError: readiness.errors === 0 ? null : `The recommendation decider reported ${readiness.errors} error(s).`,
    };
  } catch (error) {
    // Not swallowed: the public error summary goes on the event, and the stale readiness is visible as such.
    return { readinessRecomputed: false, readinessError: publicErrorSummary(error, "pipeline") };
  }
}

async function recordEvent(
  client: Queryable,
  context: WorkspaceContext,
  input: {
    canonicalJobId: string;
    jobVersionId: string;
    taskId: string | null;
    readKind: RecheckReadKind;
    outcome: RecheckReadOutcome["kind"];
    decision: RecheckAction | "KEPT_PROTECTED";
    reasonCode: string;
    counters: RecheckCounters;
    nextCheckAt: Date | null;
    details: Record<string, unknown>;
    now: Date;
    /** False leaves the per-job counters row untouched. */
    updateState?: boolean;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO job_availability_recheck_events (
       workspace_id, canonical_job_id, job_version_id, task_id, occurred_at, read_kind, outcome, decision,
       reason_code, consecutive_absent_reads_after, cannot_tell_attempts_after, details
     ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7, $8, $9, $10, $11, $12::jsonb)`,
    [context.workspaceId, input.canonicalJobId, input.jobVersionId, input.taskId, input.now, input.readKind,
      input.outcome, input.decision, input.reasonCode, input.counters.consecutiveAbsentReads,
      input.counters.cannotTellAttempts, JSON.stringify(input.details)],
  );
  if (input.updateState === false) return;
  await client.query(
    `INSERT INTO job_availability_recheck_state (
       workspace_id, canonical_job_id, job_version_id, consecutive_absent_reads, cannot_tell_attempts,
       cycle_started_at, last_read_at, last_feed_read_at, last_outcome, last_decision, next_check_at, updated_at
     ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, $9, $10, $11, $7)
     ON CONFLICT (workspace_id, canonical_job_id) DO UPDATE
        SET job_version_id = EXCLUDED.job_version_id,
            consecutive_absent_reads = EXCLUDED.consecutive_absent_reads,
            cannot_tell_attempts = EXCLUDED.cannot_tell_attempts,
            cycle_started_at = EXCLUDED.cycle_started_at,
            last_read_at = EXCLUDED.last_read_at,
            last_feed_read_at = COALESCE(EXCLUDED.last_feed_read_at, job_availability_recheck_state.last_feed_read_at),
            last_outcome = EXCLUDED.last_outcome,
            last_decision = EXCLUDED.last_decision,
            next_check_at = EXCLUDED.next_check_at,
            updated_at = EXCLUDED.updated_at`,
    [context.workspaceId, input.canonicalJobId, input.jobVersionId, input.counters.consecutiveAbsentReads,
      input.counters.cannotTellAttempts, input.counters.cycleStartedAt, input.now,
      input.readKind === "FEED" && input.outcome !== "CANNOT_TELL" ? input.now : null,
      input.outcome, input.decision, input.nextCheckAt],
  );
}

/** Queues the next read. The key carries the number of reads so far, so each read is its own task. */
export async function enqueueAvailabilityRecheck(
  client: pg.PoolClient | pg.Pool,
  context: WorkspaceContext,
  input: { canonicalJobId: string; jobVersionId: string; cycleStartedAt: Date; availableAt?: Date },
): Promise<boolean> {
  const sequence = await countEvents(client, context.workspaceId, input.canonicalJobId);
  const result = await enqueuePipelineTask(availabilityRecheckTaskInput(context, sequence, input), client, { context });
  return result.inserted;
}

/** `sequence` is the number of reads of the job so far. */
function availabilityRecheckTaskInput(
  context: WorkspaceContext,
  sequence: number,
  input: { canonicalJobId: string; jobVersionId: string; cycleStartedAt: Date; availableAt?: Date },
): EnqueuePipelineTaskInput {
  const taskKey = `${RECHECK_AVAILABILITY_TASK_TYPE}:${input.jobVersionId}:${RECHECK_AVAILABILITY_STAGE_VERSION}:${sequence}`;
  const payload = {
    canonical_job_id: input.canonicalJobId,
    job_version_id: input.jobVersionId,
    cycle_started_at: input.cycleStartedAt.toISOString(),
  };
  const intent = createTaskIntentV2({
    workspaceId: context.workspaceId,
    taskType: RECHECK_AVAILABILITY_TASK_TYPE,
    stageVersion: RECHECK_AVAILABILITY_STAGE_VERSION,
    producer: "availabilityRecheck",
    requestId: taskKey,
    payload,
  });
  return {
    taskType: RECHECK_AVAILABILITY_TASK_TYPE,
    taskKey,
    payload,
    maxAttempts: 8,
    availableAt: input.availableAt,
    intent,
  };
}

/**
 * Queues a forced re-gate when a read found different work mode or territory, so the changed facts
 * reach the gate and the normal tasks (embedding, route, match, decide) carry the job on. One task
 * per read: the key carries the read's sequence number.
 */
async function enqueueForcedRegate(
  client: pg.PoolClient,
  context: WorkspaceContext,
  input: { canonicalJobId: string; jobVersionId: string; sequence: number },
): Promise<boolean> {
  const taskType = "APPLY_HARD_GATES";
  const stageVersion = pipelineTaskStageVersion(taskType);
  if (stageVersion === null) throw new Error("No registered pipeline stage version for the availability re-gate.");
  const payload = {
    canonical_job_id: input.canonicalJobId,
    job_version_id: input.jobVersionId,
    force_policy_recalculation: true,
    reassessment_reason: `AVAILABILITY_RECHECK:${input.sequence}`,
  };
  const taskKey = `${taskType}:${input.jobVersionId}:AVAILABILITY_RECHECK:${input.sequence}`;
  const intent = createTaskIntentV2({
    workspaceId: context.workspaceId,
    taskType,
    stageVersion,
    producer: "availabilityRecheck",
    requestId: taskKey,
    mode: "FORCE_RECOMPUTE",
    payload,
  });
  const result = await enqueuePipelineTask({ taskType, taskKey, payload, maxAttempts: 8, intent }, client, { context });
  return result.inserted;
}

export interface SeedAvailabilityRechecksSummary {
  readonly candidates: number;
  readonly inserted: number;
  readonly existing: number;
}

/**
 * Queues one re-check for each live job whose verified-open window has run out, or whose closing date
 * has passed with no re-check confirming it open since (verified before or not). Jobs already CLOSED,
 * and jobs with neither reason, are not candidates. Fixtures, removed jobs and hard-rejected jobs are
 * skipped. Bounded by `limit`; the longest due first.
 */
export async function seedAvailabilityRechecks(
  client: pg.PoolClient | pg.Pool,
  context: WorkspaceContext,
  options: { limit?: number; jobVersionIds?: readonly string[]; includeTestFixtures?: boolean } = {},
): Promise<SeedAvailabilityRechecksSummary> {
  const limit = Math.max(1, Math.min(options.limit ?? 200, 2000));
  const scoped = options.jobVersionIds !== undefined;
  let candidates = 0;
  const jobBoardHosts = await loadJobBoardHosts();
    // `due_since` is the cycle start in the task payload. It must not move once a task is queued, so it is the earlier
    // of the two reasons.
  const due = await client.query<{ canonical_job_id: string; job_version_id: string; due_since: Date; link: string | null }>(
      `SELECT availability.canonical_job_id::text AS canonical_job_id,
              availability.job_version_id::text AS job_version_id,
              CASE
                WHEN NOT availability.availability_closing_date_passed THEN availability.availability_recheck_at
                WHEN availability.availability_status = 'OPEN'
                  THEN LEAST(availability.availability_recheck_at, availability.source_expires_at)
                ELSE availability.source_expires_at
              END AS due_since,
              COALESCE(observation.source_url, observation.canonical_apply_url, canonical.canonical_url) AS link
         FROM v_job_availability_current availability
         JOIN canonical_jobs canonical
           ON canonical.workspace_id = availability.workspace_id AND canonical.id = availability.canonical_job_id
         -- The observation the read would take its link from (loadObservation).
         LEFT JOIN LATERAL (
           SELECT seen.source_url, seen.canonical_apply_url
             FROM raw_job_observations seen
            WHERE seen.workspace_id = availability.workspace_id AND seen.job_version_id = availability.job_version_id
            ORDER BY (seen.source_name = 'GMAIL_ALERT') ASC, seen.retrieved_at DESC, seen.id ASC
            LIMIT 1
         ) observation ON TRUE
        WHERE availability.workspace_id = $1::uuid
          AND availability.availability_state = 'UNKNOWN'
          AND (availability.availability_closing_date_passed
               OR (availability.availability_status = 'OPEN' AND availability.availability_recheck_at <= NOW()))
          AND canonical.archived_at IS NULL
          AND ($2::boolean OR canonical.is_test_fixture = FALSE)
          AND COALESCE(canonical.processing_state, canonical.processing_status)
                NOT IN ('MANUALLY_REMOVED', 'HARD_REJECTED')
          AND (NOT $3::boolean OR availability.job_version_id::text = ANY($4::text[]))
        ORDER BY due_since ASC, availability.canonical_job_id ASC`,
    [context.workspaceId, options.includeTestFixtures === true, scoped, [...(options.jobVersionIds ?? [])]],
  );
  // A link that is never requested is not queued, and takes no place of the cap.
  const readable = due.rows.filter((row) => row.link === null || blockedLinkReason(row.link, jobBoardHosts) === null);
  const result = await seedPastQueuedWork(limit, async (readLimit, slots) => {
    const rows = readable.slice(0, readLimit);
    if (rows.length === 0) return { read: 0, inserted: 0, reopened: 0, existing: 0 };
    const sequences = await countEventsByJob(client, context.workspaceId, rows.map((row) => row.canonical_job_id));
    const look = await enqueuePipelineTasks(
      rows.map((row) => availabilityRecheckTaskInput(context, sequences.get(row.canonical_job_id) ?? 0, {
        canonicalJobId: row.canonical_job_id,
        jobVersionId: row.job_version_id,
        cycleStartedAt: new Date(row.due_since),
      })),
      client,
      { context, limit: slots },
    );
    candidates = rows.length;
    return { ...look, read: rows.length };
  });
  return { candidates, ...result };
}

async function readOnce(
  client: pg.PoolClient,
  context: WorkspaceContext,
  target: { canonicalJobId: string; jobVersionId: string; observation: RecheckObservation; titleForIdentity: string; companyForIdentity: string; fallbackUrl: string | null },
  deps: AvailabilityRecheckDependencies,
  manual: boolean,
): Promise<"LINK_NOT_READ" | {
  readKind: RecheckReadKind;
  outcome: RecheckReadOutcome | "STALE";
  page: Extract<JobContentResult, { kind: "COMPLETE" }> | null;
  feedFactsAfter: { workplaceTypeRaw: string | null; locationRaw: string | null } | null;
}> {
  const observation = target.observation;
  const sourceUrl = postingLinkOf(observation, target.fallbackUrl);
  const rpm = await deps.requestsPerMinute(observation.source_plugin_key);
  const interval = rpm ? Math.ceil(60_000 / rpm) : DEFAULT_PAGE_INTERVAL_MS;
  const host = hostOf(sourceUrl) ?? "unknown-host";

  // The automatic read asks the link rule before every request; the manual check brings its own rule and plan.
  const jobBoardHosts = manual ? null : deps.jobBoardHosts ?? await loadJobBoardHosts();
  if (jobBoardHosts !== null && sourceUrl && blockedLinkReason(sourceUrl, jobBoardHosts) !== null) return "LINK_NOT_READ";

  const adapter = observation.source_plugin_key && sourceUrl
    ? deps.createFeedAdapter(observation.source_plugin_key, sourceUrl, {
      rawPayload: observation.raw_payload, companyName: target.companyForIdentity, title: target.titleForIdentity,
    })
    : null;
  if (adapter) {
    await deps.throttle.acquire(host, interval);
    const refreshed = await deps.refreshSourceEvidence(client, {
      canonicalJobId: target.canonicalJobId,
      jobVersionId: target.jobVersionId,
      observationId: observation.observation_id,
    }, { adapter, context, now: deps.now });
    let outcome = outcomeFromFeedRefresh(refreshed);
    // A feed that led to LinkedIn was not read: nothing counts as a failed read.
    if (adapter.linkedInRequestRefused && outcome !== "STALE" && outcome.kind !== "OPEN") return "LINK_NOT_READ";
    // A listing that was cut short cannot prove absence: it is cannot-tell, never a count towards closing.
    if (outcome !== "STALE" && outcome.kind === "FEED_ABSENT" && !workdayListingComplete(adapter)) {
      outcome = { kind: "CANNOT_TELL", reason: "INCOMPLETE_FEED" };
    }
    let feedFactsAfter: { workplaceTypeRaw: string | null; locationRaw: string | null } | null = null;
    if (outcome !== "STALE" && outcome.kind === "OPEN") {
      const after = await loadObservation(client, context.workspaceId, target.jobVersionId);
      feedFactsAfter = after ? { workplaceTypeRaw: after.workplace_type_raw, locationRaw: after.location_raw } : null;
    }
    return { readKind: "FEED", outcome, page: null, feedFactsAfter };
  }

  if (!sourceUrl) {
    return { readKind: "NONE", outcome: { kind: "CANNOT_TELL", reason: "NO_POSTING_LINK" }, page: null, feedFactsAfter: null };
  }
  await deps.throttle.acquire(host, interval);
  const fetcher = deps.pageFetcherDependencies ?? {};
  let refused = false;
  const result = await deps.fetchJobContent(
    sourceUrl,
    { title: target.titleForIdentity, companyName: target.companyForIdentity, location: observation.location_raw },
    jobBoardHosts === null ? fetcher : {
      ...fetcher,
      // Asked before every request, redirect hops included.
      refuseRequest: (url) => {
        if (blockedLinkReason(url.toString(), jobBoardHosts) !== null) {
          refused = true;
          return true;
        }
        return fetcher.refuseRequest?.(url) ?? false;
      },
    },
  );
  // A redirect led to a link that is never requested: nothing was learned, and nothing counts as a failed read.
  if (refused) return "LINK_NOT_READ";
  // The fetcher itself refused LinkedIn or an email click-tracking link: also not read, never cannot-tell.
  if (result.kind === "BLOCKED" && (result.reason === "TRACKING_LINK_NOT_REQUESTED" || result.reason === "LINKEDIN_NOT_REQUESTED")) {
    return "LINK_NOT_READ";
  }
  return {
    readKind: "PAGE",
    outcome: outcomeFromPageRead(result),
    page: result.kind === "COMPLETE" ? result : null,
    feedFactsAfter: null,
  };
}

export interface ArchiveHealthGate {
  readonly ok: boolean;
  readonly why: "OK" | "NO_HEALTH_SIGNAL" | "FAILURES_ON_ONE_DAY";
  readonly otherHostSucceeded: boolean;
  readonly failedDays: number;
}

/**
 * Whether failed reads may archive the job. (1) Health signal: a read of ANOTHER host succeeded (open, absent
 * from a complete feed, or the page said closed) within the last 24 hours; without it the failure may be an
 * outage or a login wall of this host, so the job is read again later instead. (2) The failed reads of this job
 * must fall on at least two different calendar days (UTC), counting this one. Manual checks count for neither.
 */
export async function archiveHealthGate(
  db: Queryable,
  workspaceId: string,
  canonicalJobId: string,
  host: string,
  now: Date,
): Promise<ArchiveHealthGate> {
  const health = await db.query<{ ok: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM job_availability_recheck_events event
        WHERE event.workspace_id = $1::uuid AND event.outcome IN ('OPEN', 'FEED_ABSENT', 'CLOSED_BY_PAGE')
          AND event.occurred_at > $2::timestamptz - make_interval(secs => $3::int) AND event.occurred_at <= $2::timestamptz
          AND COALESCE(event.details->>'host', '') <> $4
          AND COALESCE(event.details->>'host', '') <> ''
          AND COALESCE(event.details->>'trigger', '') <> 'MANUAL'
     ) AS ok`,
    [workspaceId, now, Math.floor(HEALTH_WINDOW_MS / 1000), host],
  );
  const days = await db.query<{ n: number }>(
    `SELECT COUNT(DISTINCT (event.occurred_at AT TIME ZONE 'UTC')::date)::int AS n
       FROM job_availability_recheck_events event
      WHERE event.workspace_id = $1::uuid AND event.canonical_job_id = $2::uuid AND event.outcome = 'CANNOT_TELL'
        AND COALESCE(event.details->>'trigger', '') <> 'MANUAL'`,
    [workspaceId, canonicalJobId],
  );
  const failedDays = (days.rows[0]?.n ?? 0) + ((await todayHasNoFailure(db, workspaceId, canonicalJobId, now)) ? 1 : 0);
  const otherHostSucceeded = health.rows[0]?.ok === true;
  if (!otherHostSucceeded) return { ok: false, why: "NO_HEALTH_SIGNAL", otherHostSucceeded, failedDays };
  if (failedDays < 2) return { ok: false, why: "FAILURES_ON_ONE_DAY", otherHostSucceeded, failedDays };
  return { ok: true, why: "OK", otherHostSucceeded, failedDays };
}

/** True when no CANNOT_TELL event of this job exists yet on the UTC day of `now` (this read adds one more day). */
async function todayHasNoFailure(db: Queryable, workspaceId: string, canonicalJobId: string, now: Date): Promise<boolean> {
  const { rows } = await db.query<{ present: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM job_availability_recheck_events event
        WHERE event.workspace_id = $1::uuid AND event.canonical_job_id = $2::uuid AND event.outcome = 'CANNOT_TELL'
          AND COALESCE(event.details->>'trigger', '') <> 'MANUAL'
          AND (event.occurred_at AT TIME ZONE 'UTC')::date = ($3::timestamptz AT TIME ZONE 'UTC')::date) AS present`,
    [workspaceId, canonicalJobId, now],
  );
  return rows[0]?.present !== true;
}

export type RecheckCandidate =
  | { readonly skip: "JOB_NOT_FOUND" | "JOB_ARCHIVED" | "TEST_FIXTURE" | "MANUALLY_REMOVED" | "HARD_REJECTED" | "NO_CURRENT_VERSION" | "NO_OBSERVATION" }
  | { readonly skip: null; readonly jobVersionId: string; readonly link: string | null; readonly sourcePluginKey: string | null };

/** What a re-check of this job would read: the same job, observation and link as runAvailabilityRecheck. Read only. */
export async function findRecheckCandidate(client: Queryable, workspaceId: string, canonicalJobId: string): Promise<RecheckCandidate> {
  const target = await loadTarget(client, workspaceId, canonicalJobId);
  if (!target) return { skip: "JOB_NOT_FOUND" };
  if (target.archived_at !== null) return { skip: "JOB_ARCHIVED" };
  if (target.is_test_fixture) return { skip: "TEST_FIXTURE" };
  if (target.processing_state === "MANUALLY_REMOVED") return { skip: "MANUALLY_REMOVED" };
  if (target.processing_state === "HARD_REJECTED" || target.gate_decision === "HARD_REJECT") return { skip: "HARD_REJECTED" };
  if (target.latest_job_version_id === null) return { skip: "NO_CURRENT_VERSION" };
  const observation = await loadObservation(client, workspaceId, target.latest_job_version_id);
  if (!observation) return { skip: "NO_OBSERVATION" };
  return {
    skip: null,
    jobVersionId: target.latest_job_version_id,
    link: postingLinkOf(observation, target.canonical_url),
    sourcePluginKey: observation.source_plugin_key,
  };
}

function postingLinkOf(observation: RecheckObservation, fallbackUrl: string | null): string | null {
  return observation.source_url ?? observation.canonical_apply_url ?? fallbackUrl;
}

/** The closing date has passed and no re-check has confirmed the posting open since (the rule of assessAvailability). */
async function closingDateStands(
  client: Queryable,
  workspaceId: string,
  target: RecheckTarget,
  jobVersionId: string,
  now: Date,
): Promise<boolean> {
  const { rows } = await client.query<{ at: Date | null }>(
    `SELECT MAX(occurred_at) AS at FROM job_availability_recheck_events
      WHERE workspace_id = $1::uuid AND canonical_job_id = $2::uuid AND job_version_id = $3::uuid AND decision = 'MARK_OPEN'`,
    [workspaceId, target.canonical_job_id, jobVersionId],
  );
  return assessAvailability({
    status: null, verifiedAt: null, expiresAt: null, sourceExpiresAt: target.source_expires_at, openReadAt: rows[0]?.at ?? null,
  }, now).closingDatePassed;
}

/**
 * Performs one availability re-check read for a job and acts on it. Idempotent per task: the event
 * log and counters are written in one step after the read, and the next read is queued only then.
 * `client` must not be inside a transaction.
 */
export async function runAvailabilityRecheck(
  client: pg.PoolClient,
  context: WorkspaceContext,
  rawPayload: unknown,
  taskId: string | null,
  deps: AvailabilityRecheckDependencies = defaultAvailabilityRecheckDependencies(),
  options: {
    readonly manual?: boolean;
    /** Extra event details of a manual check, asked for after the read. */
    readonly manualDetails?: () => Record<string, unknown>;
  } = {},
): Promise<AvailabilityRecheckResult> {
  const manual = options.manual === true;
  const payload = RecheckTaskPayloadSchema.parse(rawPayload);
  const now = deps.now();
  const target = await loadTarget(client, context.workspaceId, payload.canonical_job_id);
  if (!target) return { status: "SKIPPED", reason: "JOB_NOT_FOUND" };
  if (target.archived_at !== null) return { status: "SKIPPED", reason: "JOB_ARCHIVED" };
  if (target.is_test_fixture || target.processing_state === "MANUALLY_REMOVED") {
    return { status: "SKIPPED", reason: "NOT_ELIGIBLE" };
  }
  if (target.latest_job_version_id !== payload.job_version_id) return { status: "SKIPPED", reason: "STALE_VERSION" };
  const observation = await loadObservation(client, context.workspaceId, payload.job_version_id);
  if (!observation) return { status: "SKIPPED", reason: "NOT_ELIGIBLE" };

  const cycleStartedAt = new Date(payload.cycle_started_at);
  const counters = await loadCounters(client, context.workspaceId, payload.canonical_job_id);
  const identity = {
    canonicalJobId: payload.canonical_job_id,
    jobVersionId: payload.job_version_id,
    observation,
    titleForIdentity: target.normalized_title,
    companyForIdentity: target.company_name,
    fallbackUrl: target.canonical_url,
  };
  const beforeFacts = { workplaceTypeRaw: observation.workplace_type_raw, locationRaw: observation.location_raw };

  // A manual check reads the posting link itself, never a source feed: one link, one read.
  const read = await readOnce(client, context, identity, manual ? { ...deps, createFeedAdapter: () => null } : deps, manual);
  if (read === "LINK_NOT_READ") return { status: "SKIPPED", reason: "LINK_NOT_READ" };
  if (read.outcome === "STALE") return { status: "SKIPPED", reason: "STALE_VERSION" };
  const outcome = read.outcome;
  let decision: RecheckDecision = decideRecheck(counters, outcome, now, cycleStartedAt);
  // A manual check is outside the retry cycle: it queues nothing, and only a confirmed-open read moves the counters
  // (back to zero). A cannot-tell or closed read leaves them as the automatic reads left them. RETRY_LATER is stored
  // for cannot-tell because it is the stored decision that changes nothing; no retry is queued.
  if (manual && decision.action !== "MARK_OPEN") {
    decision = decision.action === "MARK_CLOSED"
      ? { ...decision, counters }
      : {
          action: "RETRY_LATER",
          reasonCode: `MANUAL_CHECK:CANNOT_TELL${outcome.kind === "CANNOT_TELL" ? `:${outcome.reason}` : ""}`,
          nextCheckAt: null,
          counters,
        };
  }
  const readHost = hostOf(observation.source_url ?? observation.canonical_apply_url ?? target.canonical_url) ?? "unknown-host";

  const details: Record<string, unknown> = { source_name: observation.source_name, host: readHost };
  if (manual) Object.assign(details, options.manualDetails?.() ?? {}, { trigger: "MANUAL" });
  if (decision.action === "ARCHIVE_NOT_CONFIRMABLE"
      && await closingDateStands(client, context.workspaceId, target, payload.job_version_id, now)) {
    // Only a confirmed closure changes anything for a job with a passed date: it stays hidden and is read again later.
    decision = {
      ...decision,
      action: "RETRY_LATER",
      reasonCode: `${decision.reasonCode}|KEPT:CLOSING_DATE_PASSED`,
      nextCheckAt: new Date(now.getTime() + PROTECTED_RECHECK_MS),
    };
  } else if (decision.action === "ARCHIVE_NOT_CONFIRMABLE") {
    // Failed reads archive a job only when they are not just an outage: another host must have been read
    // successfully in the last 24 hours (a health signal), and the failures must span two calendar days.
    const gate = await archiveHealthGate(client, context.workspaceId, payload.canonical_job_id, readHost, now);
    details.archive_gate = gate;
    if (!gate.ok) {
      decision = {
        ...decision,
        action: "RETRY_LATER",
        reasonCode: `${decision.reasonCode}|DEFERRED:${gate.why}`,
        nextCheckAt: new Date(now.getTime() + (gate.why === "NO_HEALTH_SIGNAL" ? OUTAGE_RECHECK_MS : 24 * 3_600_000)),
      };
    }
  }
  if (outcome.kind === "CANNOT_TELL") details.cannot_tell_reason = outcome.reason;
  let action = decision.action as RecheckAction | "KEPT_PROTECTED";
  let reasonCode = decision.reasonCode;
  let nextCheckAt = decision.nextCheckAt;

  // Facts: re-evaluated from the same read. A feed match was refreshed in place; a page read is compared.
  let factsChanged = false;
  // Fact and archive writes are collected and run together with the event, counters, next read and
  // re-gate in ONE transaction below: a crash never leaves a changed fact without its event and re-gate.
  const writes: Array<() => Promise<void>> = [];
  if (manual && decision.action === "MARK_OPEN") {
    // Availability evidence only: no job fact is filled and no re-gate follows from a manual check.
    const stored = await storeVerdict(client, context, identity, {
      status: "OPEN", reasonCode: decision.reasonCode, method: "VERIFIED_POSTING_RETRIEVAL",
    }, now);
    details.readiness_recomputed = stored.readinessRecomputed;
    if (stored.readinessError !== null) details.readiness_error = stored.readinessError;
  } else if (decision.action === "MARK_OPEN") {
    if (read.page !== null) {
      const stored = await storeVerdict(client, context, identity, {
        status: "OPEN", reasonCode: decision.reasonCode, method: "VERIFIED_POSTING_RETRIEVAL",
      }, now);
      details.readiness_recomputed = stored.readinessRecomputed;
      if (stored.readinessError !== null) details.readiness_error = stored.readinessError;
      // Page text is untrusted. A page may FILL an unknown work mode or location, and only from an explicit
      // statement: work mode must be exactly REMOTE, HYBRID or ONSITE (the closed list the page reader emits;
      // free text such as "remote work possible for some roles" is ignored) and the location a non-empty,
      // non-"unknown" value. A page NEVER overwrites a known value: if it contradicts one, both values and the
      // source are recorded as a conflict on the event, and the job is neither re-gated nor rejected.
      const storedMode = String(target.workplace_type ?? "").trim().toUpperCase();
      const storedModeUnknown = storedMode === "" || storedMode === "UNKNOWN" || storedMode === "ASSUMED_HYBRID";
      const rawPageMode = String(read.page.posting.workplaceType ?? "").trim().toUpperCase();
      const pageMode = (CLOSED_WORK_MODES as readonly string[]).includes(rawPageMode) ? rawPageMode : "UNKNOWN";
      const pageLocation = (read.page.posting.location ?? "").trim();
      const pageLocationClear = pageLocation !== "" && normalizedLocation(pageLocation) !== "unknown";
      const storedLocationUnknown = normalizedLocation(target.location) === "" || normalizedLocation(target.location) === "unknown";
      const applied: Record<string, unknown> = {};
      const conflicts: Record<string, unknown> = {};
      if (pageMode !== "UNKNOWN") {
        if (storedModeUnknown) {
          writes.push(async () => {
            await client.query(
              `UPDATE canonical_jobs SET workplace_type = $3, updated_at = NOW()
                WHERE workspace_id = $1::uuid AND id = $2::uuid AND UPPER(COALESCE(workplace_type, 'UNKNOWN')) IN ('UNKNOWN', '', 'ASSUMED_HYBRID')`,
              [context.workspaceId, payload.canonical_job_id, pageMode],
            );
          });
          applied.work_mode = { before: storedMode === "" ? "UNKNOWN" : storedMode, after: pageMode };
        } else if (normalizeWorkMode(storedMode) !== pageMode) {
          conflicts.work_mode = { known: storedMode, page: pageMode };
        }
      }
      if (pageLocationClear) {
        if (storedLocationUnknown) {
          writes.push(async () => {
            await client.query(
              `UPDATE canonical_jobs SET location = $3, updated_at = NOW()
                WHERE workspace_id = $1::uuid AND id = $2::uuid AND LOWER(BTRIM(COALESCE(location, ''))) IN ('', 'unknown')`,
              [context.workspaceId, payload.canonical_job_id, pageLocation],
            );
          });
          applied.territory = { before: normalizedLocation(target.location), after: normalizedLocation(pageLocation) };
        } else if (!locationsAgree(target.location, pageLocation)) {
          conflicts.territory = { known: normalizedLocation(target.location), page: normalizedLocation(pageLocation) };
        }
      }
      if (Object.keys(applied).length > 0) {
        factsChanged = true;
        details.facts_applied_from_page = { ...applied, source_name: observation.source_name, observation_id: observation.observation_id };
      }
      if (Object.keys(conflicts).length > 0) {
        // No change and no re-gate: the conflict is stored with both values and the evidence for a person to verify.
        details.facts_conflict = { ...conflicts, source_name: observation.source_name, observation_id: observation.observation_id, evidence: "page read" };
      }
    } else if (read.feedFactsAfter !== null) {
      const change = compareFacts(beforeFacts, read.feedFactsAfter);
      if (change.workMode || change.territory) {
        factsChanged = true;
        details.facts_changed = change;
      }
    }
    // A work mode the older ingest left unknown, stated by a structured field of the stored payload.
    const storedMode = String(target.workplace_type ?? "").trim().toUpperCase();
    if (storedMode === "" || storedMode === "UNKNOWN" || storedMode === "ASSUMED_HYBRID") {
      const structured = structuredWorkModeFromObservation(observation.source_name, observation.raw_payload);
      if (structured !== "UNKNOWN") {
        writes.push(async () => {
          await client.query(
            `UPDATE canonical_jobs SET workplace_type = $3, updated_at = NOW()
              WHERE workspace_id = $1::uuid AND id = $2::uuid
                AND UPPER(COALESCE(workplace_type, 'UNKNOWN')) IN ('UNKNOWN', '', 'ASSUMED_HYBRID')`,
            [context.workspaceId, payload.canonical_job_id, structured],
          );
        });
        factsChanged = true;
        // Durable provenance: the field, its stored value, the observation it came from, and the value replaced.
        details.work_mode_from_structured_field = {
          value: structured,
          source_name: observation.source_name,
          observation_id: observation.observation_id,
          field: "detail.jobPostingInfo.remoteType",
          remote_type_raw: workdayRemoteTypeFromPayload(observation.raw_payload),
          replaced: storedMode === "" ? "UNKNOWN" : storedMode,
        };
      }
    }
    // A job archived by this rule comes back once the posting is seen open again.
    // (An archived job does not reach here; restore happens where the new observation is normalized.)
  } else if (decision.action === "MARK_CLOSED") {
    const stored = await storeVerdict(client, context, identity, {
      status: "CLOSED",
      reasonCode: decision.reasonCode,
      method: outcome.kind === "CLOSED_BY_PAGE" ? "EXPLICIT_SOURCE_STATUS" : "EMPLOYER_ATS_LISTING",
    }, now);
    details.readiness_recomputed = stored.readinessRecomputed;
      if (stored.readinessError !== null) details.readiness_error = stored.readinessError;
  } else if (decision.action === "ARCHIVE_NOT_CONFIRMABLE") {
    // Protection is read INSIDE the write transaction with the job row locked, so a save, application or hold
    // made between the decision and the archive cannot be missed. A protected job is never archived; it is read
    // again in 7 days (it stays hidden from the lists meanwhile because its availability is unconfirmed).
    writes.push(async () => {
      const protection = await readAutomaticArchiveProtection(client, {
        workspaceId: context.workspaceId,
        canonicalJobId: payload.canonical_job_id,
        now,
        lock: true,
        excludeTaskId: taskId,
      });
      if (protection.protected) {
        action = "KEPT_PROTECTED";
        reasonCode = `${decision.reasonCode}|PROTECTED:${protection.reasons.join("+")}`;
        nextCheckAt = new Date(now.getTime() + PROTECTED_RECHECK_MS);
        details.protection = protection.reasons;
        return;
      }
      const archived = await archiveJobsAsPostingNotConfirmable(client, {
        workspaceId: context.workspaceId,
        canonicalJobIds: [payload.canonical_job_id],
        actor: "system:availability-recheck",
        details: {
          rule: AVAILABILITY_RECHECK_ARCHIVE_RULE,
          reason_code: decision.reasonCode,
          cannot_tell_attempts: decision.counters.cannotTellAttempts,
          cycle_started_at: cycleStartedAt.toISOString(),
        },
      });
      details.archived = archived.length === 1;
    });
  }

  let nextTaskQueued = false;
  await client.query("BEGIN");
  try {
    for (const write of writes) await write();
    await recordEvent(client, context, {
      canonicalJobId: payload.canonical_job_id,
      jobVersionId: payload.job_version_id,
      taskId,
      readKind: read.readKind,
      outcome: outcome.kind,
      decision: action,
      reasonCode,
      counters: decision.counters,
      nextCheckAt,
      details,
      now,
      updateState: !manual || decision.action === "MARK_OPEN",
    });

    if (nextCheckAt !== null && (action === "WAIT_NEXT_READ" || action === "RETRY_LATER" || action === "KEPT_PROTECTED")) {
      nextTaskQueued = await enqueueAvailabilityRecheck(client, context, {
        canonicalJobId: payload.canonical_job_id,
        jobVersionId: payload.job_version_id,
        cycleStartedAt: decision.counters.cycleStartedAt ?? cycleStartedAt,
        availableAt: nextCheckAt,
      });
    }
    if (factsChanged) {
      await enqueueForcedRegate(client, context, {
        canonicalJobId: payload.canonical_job_id,
        jobVersionId: payload.job_version_id,
        sequence: await countEvents(client, context.workspaceId, payload.canonical_job_id),
      });
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
  // An open read supersedes a passed closing date only once its event is stored, and the decision recompute of the
  // verdict ran before that: recompute again.
  if (action === "MARK_OPEN" && target.source_expires_at !== null && target.source_expires_at.getTime() <= now.getTime()) {
    const readiness = await runRecommendationDecider(client, {
      context,
      canonicalJobIds: [payload.canonical_job_id],
      jobVersionIds: [payload.job_version_id],
    });
    if (readiness.errors > 0) {
      throw new Error(`The recommendation decider reported ${readiness.errors} error(s) after a superseded closing date.`);
    }
  }
  return {
    status: "RECORDED",
    readKind: read.readKind,
    outcome: outcome.kind,
    action,
    reasonCode,
    nextTaskQueued,
    factsChanged,
  };
}
