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
  countMatcherProfileFacts,
  countOpenTasksByType,
  countProcessingErrorJobs,
  countTaskAttemptsSince,
  countWaitingJobsByState,
  selectActivePreferenceHashes,
  selectActivePrimarySpaces,
  selectDeadLetterTaskIds,
  selectGatePageReadCandidates,
  selectLeftBehindJobIds,
  selectProtectedHardRejectedIds,
  selectScoreHolders,
  type DecisionQueryable,
} from "../../platform/persistence/decision/index.js";
import { normalizeWorkMode } from "../../pipeline/workModeNormalizer.js";
import { OWNER_SAVED_SOURCE_NAMES } from "../../services/jobArchiveHardRejectedPolicy.js";
import { enrichWorkModeIfNeeded } from "../../services/workModeEnrichment.js";
import { runZeroChecks, staleStageResults } from "../../tasks/integrityZeroChecks.js";
import { DEFAULT_USER_KEY, DEFAULT_WORKSPACE_KEY, resolveWorkspaceContext, type WorkspaceContext } from "../../workspace/context.js";
import { BASE_TASK_TYPES, PROVIDER_TASK_TYPES } from "./settings.js";

/** The workspace the worker resolves when no workspace variable is set, which is how the run starts it. */
export const readWorkspace = (db: DecisionQueryable): Promise<WorkspaceContext> =>
  resolveWorkspaceContext(db as never, { workspaceKey: DEFAULT_WORKSPACE_KEY, userKey: DEFAULT_USER_KEY });

export interface ExpectedPreferences {
  readonly stage3: string;
  readonly laneIntent: string;
}

/** The applied migrations must be exactly those of the checkout. Nothing else is read before this passes. */
export async function migrationFailures(db: DecisionQueryable): Promise<string[]> {
  const status = await getMigrationStatus(db as never);
  const inCheckout = getMigrationsList();
  const applied = new Set(status.applied);
  const pending = inCheckout.filter((name) => !applied.has(name));
  const unknown = status.applied.filter((name) => !inCheckout.includes(name));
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
  const readiness = await inspectProfileEmbeddingReadiness(db as never, { context });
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
  readonly leftBehind: readonly string[];
}

export async function readStateSnapshot(db: DecisionQueryable, workspaceId: string, request: StateRequest): Promise<StateSnapshot> {
  const checks = await runZeroChecks(db as never, workspaceId, { phase: "post" });
  const stale = await staleStageResults(db as never, workspaceId);
  const scores = await selectScoreHolders(db, workspaceId);
  const state: RescoreState = {
    deadLetterIds: await selectDeadLetterTaskIds(db, workspaceId),
    processingError: await countProcessingErrorJobs(db, workspaceId),
    protectedRejected: await selectProtectedHardRejectedIds(db, workspaceId, OWNER_SAVED_SOURCE_NAMES, request.ratedYesIds),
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
    leftBehind: await selectLeftBehindJobIds(db, workspaceId, ["NORMALIZE_OBSERVATION", ...BASE_TASK_TYPES]),
  };
}

export const countRatedYesFound = countJobsAmong;

const requestablePage = (link: string): boolean => {
  try {
    const url = new URL(link.trim());
    const host = url.hostname.toLowerCase();
    // The work-mode read never requests LinkedIn.
    return (url.protocol === "https:" || url.protocol === "http:") && host !== "linkedin.com" && !host.endsWith(".linkedin.com");
  } catch {
    return false;
  }
};

/**
 * Jobs for which a gate run would ask for the posting page to read the work mode, by the work-mode reader's own
 * read-only preview (no request, no write). The run's network guard stops such a request, and the run with it.
 */
export async function readGatePageReads(db: DecisionQueryable, context: WorkspaceContext): Promise<{ all: string[]; due: string[] }> {
  const all: string[] = [];
  const due: string[] = [];
  for (const job of await selectGatePageReadCandidates(db, context.workspaceId, GATE_VERSION)) {
    if (normalizeWorkMode(job.workplace_type) !== "UNKNOWN" || !requestablePage(job.canonical_url)) continue;
    const preview = await enrichWorkModeIfNeeded(db as never, context, job, { readOnly: true });
    if (preview.fetch_skipped !== true) continue;
    all.push(job.canonical_job_id);
    if (job.gate_due) due.push(job.canonical_job_id);
  }
  return { all, due };
}
