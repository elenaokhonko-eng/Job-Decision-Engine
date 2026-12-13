/**
 * Everything the production run reads from the database: the preflight and the state compared by the stop rules.
 * Each function runs inside the caller's READ ONLY transaction.
 */
import { GATE_VERSION } from "../../contracts/version.js";
import { getMigrationsList, getMigrationStatus } from "../../db/migrate.js";
import { inspectProfileEmbeddingReadiness } from "../../embeddings/profileEmbeddingRepair.js";
import { getEmbeddingSpaceRegistryConfiguration } from "../../embeddings/spaceRegistry.js";
import type { RescoreState } from "../../modules/decision/index.js";
import {
  countJobsAmong,
  countJobsDueForGateVersionRefresh,
  countMatcherProfileFacts,
  countOpenTasksByType,
  countSeedableObservationsBySource,
  countProcessingErrorJobs,
  countTaskAttemptsSince,
  countWaitingJobsByState,
  selectActivePreferenceHashes,
  selectActivePrimarySpaces,
  selectAppliedMigrations,
  selectDeadLetterTaskIds,
  selectGatePageReadCandidates,
  selectLeftBehindJobIds,
  selectProtectedPassingIds,
  selectOpenGateTasks,
  selectOpenTasksWithFewAttemptsLeft,
  selectDatabaseNow,
  selectRunStageWaitsSince,
  type RunStageWait,
  selectRunningEmbeddingBatches,
  type LowAttemptTask,
  type RunningEmbeddingBatch,
  type OpenGateTask,
  selectPageReadOutcomes,
  selectRunningGateTasks,
  type RunningGateTask,
  type PageReadOutcome,
  selectProtectedHardRejectedIds,
  selectScoreHolders,
  type DecisionQueryable,
} from "../../platform/persistence/decision/index.js";
import { normalizeWorkMode } from "../../pipeline/workModeNormalizer.js";
import { isLinkedInUrl } from "../../platform/security/index.js";
import { pageLinkIssue } from "./networkGuardRules.js";
import { OWNER_SAVED_SOURCE_NAMES } from "../../services/jobArchiveHardRejectedPolicy.js";
import { enrichWorkModeIfNeeded } from "../../services/workModeEnrichment.js";
import { runZeroChecks, staleStageResults } from "../../tasks/integrityZeroChecks.js";
import { DEFAULT_USER_KEY, DEFAULT_WORKSPACE_KEY, resolveWorkspaceContext, type WorkspaceContext } from "../../workspace/context.js";
import { BASE_TASK_TYPES, NORMALIZE_SEED_MAX_PER_PASS, PROVIDER_TASK_TYPES } from "./settings.js";

/**
 * Only the query method of the session's client. Older helpers take a client with `connect` and no `release` for a pool
 * and would open it again.
 */
const queryOnly = (db: DecisionQueryable): never =>
  ({ query: (sql: string, params?: unknown[]) => db.query(sql, params) }) as never;

/** The workspace the worker resolves when no workspace variable is set, which is how the run starts it. */
export const readWorkspace = (db: DecisionQueryable): Promise<WorkspaceContext> =>
  resolveWorkspaceContext(queryOnly(db), { workspaceKey: DEFAULT_WORKSPACE_KEY, userKey: DEFAULT_USER_KEY });

export interface ExpectedPreferences {
  readonly stage3: string;
  readonly laneIntent: string;
}

/** The applied migrations must be exactly those of the checkout. Nothing else is read before this passes. */
export async function migrationFailures(db: DecisionQueryable): Promise<string[]> {
  // The status helper only names the checkout's own migrations, so the applied list is read whole as well.
  const { isInitialized } = await getMigrationStatus(queryOnly(db));
  if (!isInitialized) return ["the database has no migration ledger"];
  const recorded = await selectAppliedMigrations(db);
  const inCheckout = getMigrationsList();
  const applied = new Set(recorded);
  const pending = inCheckout.filter((name) => !applied.has(name));
  const unknown = recorded.filter((name) => !inCheckout.includes(name));
  if (!pending.length && !unknown.length) return [];
  return [
    `applied migrations differ from the checkout: not applied ${pending.length}${pending.length ? ` (${pending.join(", ")})` : ""}, ` +
      `applied but not in the checkout ${unknown.length}${unknown.length ? ` (${unknown.join(", ")})` : ""}`,
  ];
}

export interface Preflight {
  readonly failures: string[];
  readonly facts: { readonly matcherFacts: number; readonly embedded: number };
}

export async function readPreflight(db: DecisionQueryable, context: WorkspaceContext, expected: ExpectedPreferences): Promise<Preflight> {
  const failures: string[] = [];
  const spaces = await selectActivePrimarySpaces(db, context.workspaceId);
  const configured = getEmbeddingSpaceRegistryConfiguration();
  let facts = { matcherFacts: 0, embedded: 0 };
  const space = spaces[0];
  if (spaces.length !== 1) {
    failures.push(`active non-fallback embedding spaces: ${spaces.length}, exactly 1 is required`);
  } else if (
    space!.provider.trim().toLowerCase() !== configured.primary.provider || space!.model !== configured.primary.model ||
    space!.dimensions !== configured.primary.dimensions || space!.normalization !== configured.normalization ||
    space!.distanceMetric !== configured.distanceMetric
  ) {
    failures.push("the active embedding space is not the one the run publishes into (provider, model, dimensions, normalization, metric)");
  } else {
    const counted = await countMatcherProfileFacts(db, context.workspaceId, space!.id);
    facts = { matcherFacts: counted.facts, embedded: counted.embedded };
    if (counted.facts === 0 || counted.embedded !== counted.facts) {
      failures.push(`profile facts the matcher uses: ${counted.facts}, embedded: ${counted.embedded}; all must be embedded`);
    }
  }
  const readiness = await inspectProfileEmbeddingReadiness(queryOnly(db), { context });
  if (readiness.status !== "READY" || readiness.unembeddedProfileFacts !== 0) {
    failures.push(`profile embedding readiness is ${readiness.status} (unembedded ${readiness.unembeddedProfileFacts})`);
  }
  const active = await selectActivePreferenceHashes(db, context.workspaceId, context.userId);
  for (const [domain, given] of [["stage3", expected.stage3], ["lane_intent", expected.laneIntent]] as const) {
    const hash = active[domain]?.toLowerCase();
    if (!hash?.startsWith(given)) {
      failures.push(`the active ${domain} preference revision is ${hash ? hash.slice(0, 12) : "missing"}, not the one given`);
    }
  }
  return { failures, facts };
}

export interface StateRequest {
  readonly ratedYesIds: readonly string[];
  /** Database time from which provider-backed attempts are counted. */
  readonly attemptsSince: string;
}

export interface StateSnapshot {
  readonly state: RescoreState;
  /** Up to ten ids per check that is not zero. */
  readonly zeroSamples: Readonly<Record<string, readonly string[]>>;
  /** What a check leaves out on purpose, by check then name (counts above zero only). Reported, never a stop. */
  readonly reportedNotCounted: Readonly<Record<string, Readonly<Record<string, number>>>>;
  readonly leftBehind: readonly string[];
}

export async function readStateSnapshot(db: DecisionQueryable, workspaceId: string, request: StateRequest): Promise<StateSnapshot> {
  const checks = await runZeroChecks(queryOnly(db), workspaceId, { phase: "post" });
  const stale = await staleStageResults(queryOnly(db), workspaceId);
  const scores = await selectScoreHolders(db, workspaceId);
  const state: RescoreState = {
    deadLetterIds: await selectDeadLetterTaskIds(db, workspaceId),
    processingError: await countProcessingErrorJobs(db, workspaceId),
    protectedRejected: await selectProtectedHardRejectedIds(db, workspaceId, OWNER_SAVED_SOURCE_NAMES, request.ratedYesIds),
    protectedPassing: await selectProtectedPassingIds(db, workspaceId, OWNER_SAVED_SOURCE_NAMES, request.ratedYesIds),
    scored: scores.scored,
    withoutScoreRejected: scores.withoutScoreRejected,
    zero: Object.fromEntries(checks.map((check) => [check.name, check.total])),
    staleByStage: stale.detail ?? {},
    waitingByState: await countWaitingJobsByState(db, workspaceId),
    pending: await countOpenTasksByType(db, workspaceId),
    providerAttempts: await countTaskAttemptsSince(db, workspaceId, PROVIDER_TASK_TYPES, request.attemptsSince),
  };
  return {
    state,
    zeroSamples: Object.fromEntries(checks.filter((check) => check.total > 0).map((check) => [check.name, check.sample])),
    reportedNotCounted: Object.fromEntries(
      checks
        .map((check) => [check.name, Object.fromEntries(Object.entries(check.reportedNotCounted ?? {}).filter(([, n]) => n > 0))] as const)
        .filter(([, found]) => Object.keys(found).length > 0),
    ),
    leftBehind: await selectLeftBehindJobIds(db, workspaceId, ["NORMALIZE_OBSERVATION", ...BASE_TASK_TYPES]),
  };
}

/** Read only: observations the run's normalise seed will queue by itself, by source name (none counted that already has an open task). */
export const readSeedableObservations = (db: DecisionQueryable, workspaceId: string): Promise<Record<string, number>> =>
  countSeedableObservationsBySource(db, workspaceId);

/** The plan line about observations the run queues by itself; without --include-normalize they are left alone. */
export function seedableObservationsLine(counts: Readonly<Record<string, number>>, includeNormalize: boolean, maxPerPass = NORMALIZE_SEED_MAX_PER_PASS): string {
  const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
  const bySource = Object.entries(counts).map(([source, n]) => `${source}=${n}`).join(", ");
  return includeNormalize
    ? `normalise seed will consider ${total}${total ? ` (${bySource})` : ""}; at most ${maxPerPass} per pass, besides the open tasks above`
    : `left alone (no --include-normalize): ${total} observation(s) without a job version${total ? ` (${bySource})` : ""}`;
}

export const countRatedYesFound = countJobsAmong;

/** Read only: live jobs the gate version refresh would re-gate now (older gate version, complete posting, no gate task in flight). */
export const readJobsDueForGateVersionRefresh = (db: DecisionQueryable, workspaceId: string): Promise<number> =>
  countJobsDueForGateVersionRefresh(db, workspaceId, GATE_VERSION);

const requestablePage = (link: string): boolean => {
  try {
    const url = new URL(link.trim());
    // The work-mode read never requests LinkedIn.
    return (url.protocol === "https:" || url.protocol === "http:") && !isLinkedInUrl(url);
  } catch {
    return false;
  }
};

export interface GatePageReads {
  /** The jobs this run's page-read pass can read: those it will gate (a gate or extraction task is open, or no current gate result). */
  all: string[];
  due: string[];
  /** The host (lowercase) of each job's link in `all`, for the owner's approval of hosts. Never the path. */
  hostById: Record<string, string>;
  /** The latest job version id of each job in `all`: the scope of the page-read pass. */
  versionById: Record<string, string>;
  /** Jobs that need a page but are not due to be gated: the run does not read them (an earlier run sent them to needs-verification without a read). Hosts only, with counts. */
  notReadIds: string[];
  notReadHostCounts: Record<string, number>;
  /** Page-read jobs whose link cannot be approved (http, a port, an IP address, a trailing dot, credentials): id to the reason. */
  unapprovable: Record<string, string>;
}

/**
 * Jobs for which a gate run would ask for the posting page to read the work mode, by the work-mode reader's own
 * read-only preview (no request, no write). Unless the owner approved the hosts (--allow-page-hosts), the run's network guard stops such a request, and the run with it.
 */
export async function readGatePageReads(db: DecisionQueryable, context: WorkspaceContext): Promise<GatePageReads> {
  const all: string[] = [];
  const due: string[] = [];
  const hostById: Record<string, string> = {};
  const versionById: Record<string, string> = {};
  const unapprovable: Record<string, string> = {};
  const notReadIds: string[] = [];
  const notReadHostCounts: Record<string, number> = {};
  for (const job of await selectGatePageReadCandidates(db, context.workspaceId, GATE_VERSION)) {
    if (normalizeWorkMode(job.workplace_type) !== "UNKNOWN" || !requestablePage(job.canonical_url)) continue;
    const preview = await enrichWorkModeIfNeeded(queryOnly(db), context, job, { readOnly: true });
    if (preview.fetch_skipped !== true) continue;
    if (!job.gate_due) {
      notReadIds.push(job.canonical_job_id);
      const host = new URL(job.canonical_url.trim()).hostname.toLowerCase();
      notReadHostCounts[host] = (notReadHostCounts[host] ?? 0) + 1;
      continue;
    }
    all.push(job.canonical_job_id);
    versionById[job.canonical_job_id] = job.job_version_id;
    hostById[job.canonical_job_id] = new URL(job.canonical_url.trim()).hostname.toLowerCase();
    const issue = pageLinkIssue(job.canonical_url);
    if (issue) unapprovable[job.canonical_job_id] = issue;
    if (job.gate_due) due.push(job.canonical_job_id);
  }
  return { all, due, hostById, versionById, notReadIds, notReadHostCounts: Object.fromEntries(Object.entries(notReadHostCounts).sort(([a], [b]) => a.localeCompare(b))), unapprovable };
}

/** The hosts of the approvable page-read jobs with the number of jobs on each. */
export function pageReadHostCounts(reads: Pick<GatePageReads, "all" | "hostById" | "unapprovable">): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const id of reads.all) if (!(id in reads.unapprovable)) counts[reads.hostById[id]!] = (counts[reads.hostById[id]!] ?? 0) + 1;
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}

/** Read only: for each page-read job, the stored work-mode enrichment's status and source, and whether it has a current gate result. */
export const readPageReadOutcomes = (db: DecisionQueryable, workspaceId: string, jobIds: readonly string[]): Promise<PageReadOutcome[]> =>
  selectPageReadOutcomes(db, workspaceId, jobIds, GATE_VERSION);

/** Read only: the RUNNING gate tasks, to name the job whose page read stopped the run. */
export const readRunningGateTasks = (db: DecisionQueryable, workspaceId: string): Promise<RunningGateTask[]> =>
  selectRunningGateTasks(db, workspaceId);

/** Read only: the open gate task(s) of the page-read jobs, for the plan and for the refusal. */
export const readOpenGateTasks = (db: DecisionQueryable, workspaceId: string, jobIds: readonly string[]): Promise<OpenGateTask[]> =>
  selectOpenGateTasks(db, workspaceId, jobIds);

/** Read only: open tasks of the run's stages with fewer than `needed` attempts left. */
export const readLowAttemptTasks = (db: DecisionQueryable, workspaceId: string, taskTypes: readonly string[], needed: number): Promise<LowAttemptTask[]> =>
  selectOpenTasksWithFewAttemptsLeft(db, workspaceId, taskTypes, needed);

/** Read only: the database clock, taken before a pass. */
export const readDatabaseNow = (db: DecisionQueryable): Promise<string> => selectDatabaseNow(db);

/** Read only: the run's stage tasks left waiting since `since`, by what they wait for. */
export const readRunStageWaitsSince = (db: DecisionQueryable, workspaceId: string, taskTypes: readonly string[], since: string): Promise<RunStageWait[]> =>
  selectRunStageWaitsSince(db, workspaceId, taskTypes, since);

/** Read only: embedding batches still RUNNING (left by a stopped worker), with their PENDING items. */
export const readRunningEmbeddingBatches = (db: DecisionQueryable, workspaceId: string): Promise<RunningEmbeddingBatch[]> =>
  selectRunningEmbeddingBatches(db, workspaceId);
