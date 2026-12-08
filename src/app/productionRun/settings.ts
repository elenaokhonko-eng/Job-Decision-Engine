/**
 * The fixed settings of the production run: the stages, limits and switches of the rehearsal of 29 November 2026
 * (embeddings only, quoted extraction off, AI held). Nothing here is taken from the caller's environment.
 */
import { isPooledPostgresConnectionString } from "../../db/pgSsl.js";
import { ProductionRunRefusal } from "./checkout.js";
import { PAGE_HOSTS_ENV, PAGE_REQUEST_CAP_ENV } from "./networkGuardRules.js";

/**
 * A database session of the run that is left idle inside a transaction is ended by the server after this long. The longest
 * legitimate idle time is the hard gate's per-job transaction around a posting-page read (about 15 s, at most about 35 s with the
 * guard's body check); a provider call never runs inside a transaction. 120 s is above that and under the 5 minute ceiling.
 */
export const RUN_IDLE_IN_TRANSACTION_TIMEOUT_MS = 120_000;
/** A statement of the run's sessions waits at most this long for a row lock another session holds. */
export const RUN_LOCK_TIMEOUT_MS = 20_000;

/** The libpq `options` value that sets both limits for a session at connection time (read by node-pg from PGOPTIONS). */
export function runSessionOptions(
  idleInTransactionTimeoutMs: number = RUN_IDLE_IN_TRANSACTION_TIMEOUT_MS,
  lockTimeoutMs: number = RUN_LOCK_TIMEOUT_MS,
): string {
  return `-c idle_in_transaction_session_timeout=${idleInTransactionTimeoutMs} -c lock_timeout=${lockTimeoutMs}`;
}

export const BASE_TASK_TYPES = [
  "EXTRACT_DETERMINISTIC_REQUIREMENTS",
  "APPLY_HARD_GATES",
  "PUBLISH_EMBEDDING",
  "ROUTE_LANE",
  "MATCH_PROFILE_EVIDENCE",
  "DECIDE_RECOMMENDATION",
] as const;

/** The most the worker seeds of one task type per pass (PIPELINE_TASK_WORKER_MAX_SEED_PER_TYPE). */
export const NORMALIZE_SEED_MAX_PER_PASS = 200;

export const taskTypesFor = (includeNormalize: boolean): string[] =>
  [...(includeNormalize ? ["NORMALIZE_OBSERVATION"] : []), ...BASE_TASK_TYPES];

/** Attempts of these tasks count for the provider-failure stop rule. */
export const PROVIDER_TASK_TYPES = ["PUBLISH_EMBEDDING", "ROUTE_LANE"] as const;

/** Settings the worker, and the reads that mirror it, run with. */
export const PIPELINE_SETTINGS: Readonly<Record<string, string>> = {
  GEMINI_BACKEND: "studio",
  WORKFLOW_KILL_SWITCH: "true",
  AI_EVALUATION_ENABLED: "false",
  SEARCHAPI_LINKEDIN_ENABLED: "false",
  EMBEDDING_PRIMARY_PROVIDER: "gemini",
  EMBEDDING_PRIMARY_MODEL: "gemini-embedding-001",
  EMBEDDING_PRIMARY_DIMENSIONS: "768",
  // No key for the fallback is ever passed on, so it fails without a request.
  EMBEDDING_FALLBACK_PROVIDER: "openai",
  EMBEDDING_FALLBACK_MODEL: "text-embedding-3-small",
  EMBEDDING_FALLBACK_DIMENSIONS: "1536",
  REQUIREMENTS_PRIMARY_PROVIDER: "gemini",
  REQUIREMENTS_ENABLE_QUOTED: "false",
  MODEL_REQUEST_MAX_RETRIES: "3",
  MODEL_REQUEST_TIMEOUT_MS: "60000",
  // Every session the run opens (the worker's lanes and this command's own reads) gets the limits above. node-pg reads
  // PGOPTIONS as the connection's startup options. It is the one PG variable the run sets itself; the caller's are removed.
  PGOPTIONS: runSessionOptions(),
};

const WORKER_SETTINGS: Readonly<Record<string, string>> = {
  PIPELINE_TASK_WORKER_INCLUDE_QUOTED_REQUIREMENTS: "false",
  PIPELINE_TASK_WORKER_CONCURRENCY: "4",
  PIPELINE_TASK_WORKER_MAX_TASKS: "2500",
  PIPELINE_TASK_WORKER_MAX_SEED_PER_TYPE: String(NORMALIZE_SEED_MAX_PER_PASS),
  PIPELINE_TASK_WORKER_STAGE_MAX_TASKS:
    "NORMALIZE_OBSERVATION=800,EXTRACT_DETERMINISTIC_REQUIREMENTS=800,APPLY_HARD_GATES=800,PUBLISH_EMBEDDING=400,ROUTE_LANE=400,MATCH_PROFILE_EVIDENCE=400,DECIDE_RECOMMENDATION=800",
  PIPELINE_TASK_WORKER_WALL_CLOCK_MS: "600000",
  PIPELINE_TASK_WORKER_MIN_TIME_TO_START_TASK_MS: "120000",
  PIPELINE_TASK_WORKER_EXIT_ON_RETRY_WAIT: "false",
  PIPELINE_TASK_WORKER_INCLUDE_TEST_FIXTURES: "false",
  PIPELINE_TASK_WORKER_INCLUDE_ROUTING_DEFERRED: "true",
  PIPELINE_TASK_WORKER_CLAIMED_BY: "production-run-command",
};

/** The only variables of the caller's environment the worker inherits: what Node needs to start. */
const SYSTEM_VARIABLES = new Set([
  "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "COMSPEC", "TEMP", "TMP", "TMPDIR", "HOME", "HOMEDRIVE",
  "HOMEPATH", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES", "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE", "OS", "LANG", "LC_ALL", "TZ", "NODE_EXTRA_CA_CERTS",
]);

export interface WorkerEnvironmentInput {
  readonly callerEnv: Readonly<Record<string, string | undefined>>;
  readonly databaseUrl: string;
  readonly directDatabaseUrl: string;
  readonly providerKey: string;
  readonly includeNormalize: boolean;
  readonly deadLetterReportFile: string;
  readonly reconciliationReportFile: string;
  /** Posting-page hosts the owner approved for this run (--allow-page-hosts) and the guard's request cap. */
  readonly pageReads?: { readonly hosts: readonly string[]; readonly requestCap: number };
  /**
   * The page-read pass: the worker seeds and claims only the tasks of these job versions, one task at a time. A stop by the
   * guard can then interrupt only the task that made the request. A scope also switches off the stale embedding
   * dead-letter reconciliation and reads the scoped queue health; the passes without a scope restore both.
   */
  readonly scope?: { readonly jobVersionIds: readonly string[] };
}

export function workerEnvironment(input: WorkerEnvironmentInput): Record<string, string> {
  // A pooled (proxy) endpoint refuses startup options, so the limits could not be applied there: refuse instead of running without them.
  if (isPooledPostgresConnectionString(input.databaseUrl)) {
    throw new ProductionRunRefusal("The run's database address is a pooled endpoint, which does not accept the session limits. Use the direct address.");
  }
  const inherited = Object.entries(input.callerEnv)
    .filter((entry): entry is [string, string] => SYSTEM_VARIABLES.has(entry[0].toUpperCase()) && entry[1] !== undefined);
  return {
    ...Object.fromEntries(inherited),
    ...PIPELINE_SETTINGS,
    ...WORKER_SETTINGS,
    PIPELINE_TASK_WORKER_TASK_TYPES: taskTypesFor(input.includeNormalize).join(","),
    ...(input.scope ? { PIPELINE_TASK_WORKER_CONCURRENCY: "1", PIPELINE_TASK_WORKER_JOB_VERSION_IDS: input.scope.jobVersionIds.join(",") } : {}),
    PIPELINE_TASK_WORKER_DEAD_LETTER_REPORT_FILE: input.deadLetterReportFile,
    PIPELINE_TASK_WORKER_RECONCILIATION_REPORT_FILE: input.reconciliationReportFile,
    DATABASE_URL: input.databaseUrl,
    DATABASE_URL_UNPOOLED: input.directDatabaseUrl,
    GEMINI_API_KEY: input.providerKey,
    // Only this command sets them: the caller's own values of these names are not inherited (not system variables).
    ...(input.pageReads
      ? { [PAGE_HOSTS_ENV]: input.pageReads.hosts.join(","), [PAGE_REQUEST_CAP_ENV]: String(input.pageReads.requestCap) }
      : {}),
  };
}

/** Variables of the caller's shell that must not steer the reads of this process (the rehearsal removed them). */
const CLEARED_IN_THIS_PROCESS =
  /^(PIPELINE_|GEMINI_|AI_EVALUATION_|JDEC_|SEARCHAPI_|OPENAI_|GITHUB_|WORKSPACE_|DATABASE_URL|REPLAY_DATABASE_URL|PG|EMBEDDING_|REQUIREMENTS_|MODEL_)|^(SCORING_POLICY|USER_KEY|GEMINI_PIPELINE_FLEX|GOOGLE_CLOUD_PROJECT|GOOGLE_CLOUD_LOCATION)$/i;

/** Sets this process's environment to the run's settings; returns a function that puts it back. */
export function applyProcessSettings(processEnv: NodeJS.ProcessEnv): () => void {
  const before = { ...processEnv };
  for (const name of Object.keys(processEnv)) {
    if (CLEARED_IN_THIS_PROCESS.test(name)) delete processEnv[name];
  }
  Object.assign(processEnv, PIPELINE_SETTINGS);
  return () => {
    for (const name of Object.keys(processEnv)) if (!(name in before)) delete processEnv[name];
    Object.assign(processEnv, before);
  };
}
