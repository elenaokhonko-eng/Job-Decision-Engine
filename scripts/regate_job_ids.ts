/**
 * Re-gate an explicit list of canonical job ids. Used for the scoped re-gate and
 * for rollback.
 *
 * It never chooses a database for you and loads no .env file: set the variables
 * in the shell. The target rules and the branch identity check are those of the
 * migration command (src/db/migrationTarget.ts), made before any job is read or
 * written:
 *
 *   --target replay       REPLAY_DATABASE_URL, gated by REPLAY_BRANCH_ID
 *   --target production --confirm-production --confirm-workspace=<workspace uuid>
 *                         DATABASE_URL_UNPOOLED only; known production branch
 *
 * Default is a DRY RUN: it reports which ids runHardGates would select and, for
 * each of them, the result the gate would store. Every write is rolled back. Neither
 * the dry run nor an apply requests a job page: this script has no host approval, so a
 * job with unknown work mode and no cached answer gets NEEDS_VERIFICATION (page not read,
 * nothing stored for it); those are marked [PAGE NOT REQUESTED].
 *
 *   npx tsx scripts/regate_job_ids.ts --target replay --ids-file=private/rollout/ids.txt
 *
 * APPLY (guarded; run only with the owner's approval):
 *   REGATE_APPLY_ALLOWED=true npx tsx scripts/regate_job_ids.ts --target replay \
 *     --ids-file=private/rollout/ids.txt --apply --confirm-workspace=<workspace uuid>
 *
 * Apply re-gates eligible ids in batches with runHardGates({ canonicalJobIds,
 * reprocess: true }). It reports re-gated, skipped (with reasons) and errored
 * counts, and exits non-zero when the number of processed jobs differs from
 * the number of eligible ids or any job errors. It stops at the first batch that
 * fails; the dry run gates every eligible job.
 *
 * The ids file holds one canonical job uuid per line; blank lines and lines
 * starting with # are ignored. Output prints ids, states and reason codes only,
 * never employer names or titles.
 */
import fs from "node:fs";
import pg from "pg";
import dotenv from "dotenv";
import {
  assertExpectedIdentity,
  directReplayUrl,
  MigrationTargetError,
  readConnectedIdentity,
  resolveMigrationTarget,
  safeErrorText,
  type ConnectedIdentity,
} from "../src/db/migrationTarget.js";
import { pgPoolConfig } from "../src/db/pgSsl.js";
import { requireApprovedReplayTarget } from "../src/reporting/replayGuard.js";
import { resolveWorkspaceContext, type WorkspaceContext } from "../src/workspace/context.js";
import { sourceContentEvidencePredicate } from "../src/pipeline/descriptionQuality.js";
import type { GatePreviewResult } from "../src/pipeline/hardGate.js";

// The gate and the task worker load .env files when they are first imported, so they are imported only when used: the
// command can then switch that loading off first. Keep every static import above free of it.
const loadGateModules = async () => ({
  ...(await import("../src/pipeline/hardGate.js")),
  ...(await import("../src/tasks/stageTaskWorker.js")),
});

async function loadGateModulesWithoutEnvFiles(): Promise<void> {
  const config = dotenv.config;
  dotenv.config = () => ({ parsed: {} });
  try {
    await loadGateModules();
  } finally {
    dotenv.config = config;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type RegateSkipReason =
  | "NOT_FOUND"
  | "ARCHIVED"
  | "MANUALLY_REMOVED"
  | "NO_JOB_VERSION"
  | "DESCRIPTION_NOT_COMPLETE"
  | "NO_SOURCE_CONTENT_EVIDENCE";

export interface RegateEligibility {
  readonly eligible: readonly string[];
  readonly skipped: ReadonlyArray<{ readonly id: string; readonly reasons: readonly RegateSkipReason[] }>;
}

export interface RegateOutcome {
  readonly requested: number;
  readonly eligible: number;
  readonly regated: number;
  readonly errors: number;
  readonly skipped: RegateEligibility["skipped"];
  /** Jobs that were eligible but not processed (runHardGates selected fewer than expected). */
  readonly unprocessed: number;
  /** Next steps queued for jobs the re-gate lifted out of rejection. */
  readonly nextStepsQueued: number;
  readonly ok: boolean;
}

/** Parse an ids file: one uuid per line; blank lines and `#` comments ignored. Invalid lines throw. */
export function parseJobIds(text: string): string[] {
  const ids: string[] = [];
  const invalid: number[] = [];
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    if (!UUID_RE.test(line)) invalid.push(index + 1);
    else ids.push(line.toLowerCase());
  });
  if (invalid.length > 0) throw new Error(`Ids file has ${invalid.length} invalid line(s): ${invalid.slice(0, 10).join(", ")}`);
  return [...new Set(ids)];
}

/**
 * The same selection runHardGates applies with `reprocess: true`, per id, with reasons.
 * Read-only.
 */
export async function checkRegateEligibility(
  client: pg.Pool | pg.PoolClient,
  workspaceId: string,
  ids: readonly string[],
): Promise<RegateEligibility> {
  if (ids.length === 0) return { eligible: [], skipped: [] };
  const { rows } = await client.query<{
    id: string;
    archived: boolean;
    manually_removed: boolean;
    has_version: boolean;
    description_complete: boolean;
    has_source_evidence: boolean;
  }>(
    `SELECT c.id::text AS id,
            c.archived_at IS NOT NULL AS archived,
            COALESCE(c.processing_state, c.processing_status) = 'MANUALLY_REMOVED' AS manually_removed,
            jv.id IS NOT NULL AS has_version,
            COALESCE(c.description_quality_status = 'COMPLETE', FALSE) AS description_complete,
            CASE WHEN jv.id IS NULL THEN FALSE ELSE ${sourceContentEvidencePredicate("c.workspace_id", "jv.id")} END AS has_source_evidence
     FROM canonical_jobs c
     LEFT JOIN job_versions jv ON jv.workspace_id = c.workspace_id AND jv.id = COALESCE(
       c.latest_job_version_id,
       (SELECT jv2.id FROM job_versions jv2
         WHERE jv2.workspace_id = c.workspace_id AND jv2.canonical_job_id = c.id
         ORDER BY jv2.observed_at DESC LIMIT 1)
     )
     WHERE c.workspace_id = $1 AND c.id = ANY($2::uuid[])`,
    [workspaceId, [...ids]],
  );
  const byId = new Map(rows.map((row) => [row.id.toLowerCase(), row]));
  const eligible: string[] = [];
  const skipped: Array<{ id: string; reasons: RegateSkipReason[] }> = [];
  for (const id of ids) {
    const row = byId.get(id.toLowerCase());
    const reasons: RegateSkipReason[] = [];
    if (!row) reasons.push("NOT_FOUND");
    else {
      if (row.archived) reasons.push("ARCHIVED");
      if (row.manually_removed) reasons.push("MANUALLY_REMOVED");
      if (!row.has_version) reasons.push("NO_JOB_VERSION");
      if (!row.description_complete) reasons.push("DESCRIPTION_NOT_COMPLETE");
      if (row.has_version && !row.has_source_evidence) reasons.push("NO_SOURCE_CONTENT_EVIDENCE");
    }
    if (reasons.length === 0) eligible.push(id);
    else skipped.push({ id, reasons });
  }
  return { eligible, skipped };
}

/** Count skip reasons for reporting. */
export function summarizeSkips(skipped: RegateEligibility["skipped"]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const entry of skipped) for (const reason of entry.reasons) counts[reason] = (counts[reason] ?? 0) + 1;
  return counts;
}

/**
 * Re-gate eligible ids in batches and verify that runHardGates processed every one.
 * Writes: appends gate_decisions rows through runHardGates, and queues the next pipeline task of every job the re-gate
 * lifted out of rejection (a re-gate here runs outside a worker pass).
 */
export async function regateJobIds(
  db: pg.Pool | pg.PoolClient,
  context: WorkspaceContext,
  ids: readonly string[],
  options: { batchSize?: number } = {},
): Promise<RegateOutcome> {
  const { runHardGates, queueLiftedNextSteps } = await loadGateModules();
  const batchSize = options.batchSize ?? 50;
  let eligibleTotal = 0;
  let regated = 0;
  let errors = 0;
  let unprocessed = 0;
  let nextStepsQueued = 0;
  const skipped: Array<{ id: string; reasons: readonly RegateSkipReason[] }> = [];
  for (let index = 0; index < ids.length; index += batchSize) {
    const batch = ids.slice(index, index + batchSize);
    const eligibility = await checkRegateEligibility(db, context.workspaceId, batch);
    skipped.push(...eligibility.skipped);
    eligibleTotal += eligibility.eligible.length;
    if (eligibility.eligible.length === 0) continue;
    const summary = await runHardGates(db, { context, canonicalJobIds: [...eligibility.eligible], reprocess: true });
    nextStepsQueued += await queueLiftedNextSteps(db, context, eligibility.eligible);
    const processed = summary.passed + summary.hardRejected + summary.needsVerification;
    regated += processed;
    errors += summary.errors;
    unprocessed += Math.max(0, eligibility.eligible.length - processed - summary.errors);
    if (summary.errors > 0 || processed + summary.errors !== eligibility.eligible.length) {
      console.error(`Batch ${index / batchSize + 1}: expected ${eligibility.eligible.length} job(s), processed ${processed}, errors ${summary.errors}; stopping.`);
      break;
    }
  }
  const ok = errors === 0 && unprocessed === 0 && regated === eligibleTotal;
  return { requested: ids.length, eligible: eligibleTotal, regated, errors, skipped, unprocessed, nextStepsQueued, ok };
}

export function printRegateOutcome(outcome: RegateOutcome): void {
  console.log(`Requested: ${outcome.requested}  eligible: ${outcome.eligible}  re-gated: ${outcome.regated}  errors: ${outcome.errors}  unprocessed: ${outcome.unprocessed}`);
  console.log(`Skipped: ${outcome.skipped.length} ${JSON.stringify(summarizeSkips(outcome.skipped))}`);
  console.log(`Next steps queued for jobs lifted out of rejection: ${outcome.nextStepsQueued}`);
  for (const entry of outcome.skipped) console.log(`  - skipped ${entry.id}: ${entry.reasons.join(", ")}`);
}

/** The flag's value, as `--name=value` or `--name value`. */
function argValue(argv: readonly string[], name: string): string | null {
  const hit = argv.find((arg) => arg.startsWith(`--${name}=`));
  if (hit) return hit.slice(name.length + 3).trim() || null;
  const index = argv.indexOf(`--${name}`);
  const next = index >= 0 ? argv[index + 1] : undefined;
  return next !== undefined && !next.startsWith("--") ? next.trim() || null : null;
}

interface StoredResult {
  id: string;
  state: string | null;
  gate: string | null;
  outcome: string | null;
  eligibility: string | null;
}

/**
 * Gates the eligible ids as an apply would, with every write rolled back and no job page requested, and prints what each
 * would get. `client` must not be in a transaction. Returns false when a job errored or was not processed.
 */
export async function previewRegate(
  client: pg.PoolClient,
  context: WorkspaceContext,
  ids: readonly string[],
): Promise<boolean> {
  console.log("Preview: no job page is requested. An apply requests none either (this script has no host approval). A job with unknown work mode and no cached answer needs verification; such jobs are marked [PAGE NOT REQUESTED].");
  console.log("Preview: next pipeline steps are queued by an apply only.");
  console.log("Preview: every eligible job is gated. An apply stops at the first batch with a failed job and leaves later batches untouched.");
  if (ids.length === 0) return true;
  const { runHardGates } = await loadGateModules();
  const { rows } = await client.query<StoredResult>(
    `SELECT id::text AS id, COALESCE(processing_state, processing_status) AS state, gate_decision AS gate,
            recommendation_outcome AS outcome, recommendation_eligibility AS eligibility
       FROM canonical_jobs WHERE workspace_id = $1 AND id = ANY($2::uuid[])`,
    [context.workspaceId, [...ids]],
  );
  const before = new Map(rows.map((row) => [row.id.toLowerCase(), row]));
  const results: GatePreviewResult[] = [];
  const summary = await runHardGates(client, {
    context, canonicalJobIds: [...ids], reprocess: true, preview: (result) => results.push(result),
  });
  const show = (value: string | null | undefined) => value ?? "none";
  for (const result of results) {
    const stored = before.get(result.canonicalJobId.toLowerCase());
    console.log(
      `  ${result.canonicalJobId}: gate ${show(stored?.gate)} -> ${result.status}` +
        ` [${result.rejectionCodes.join(", ")}]; state ${show(stored?.state)} -> ${show(result.processingState)}` +
        `; recommendation ${show(stored?.eligibility)}/${show(stored?.outcome)} -> ${show(result.recommendationEligibility)}/${show(result.recommendationOutcome)}` +
        (result.workModeFetchSkipped ? " [PAGE NOT REQUESTED]" : ""),
    );
  }
  const count = (status: GatePreviewResult["status"]) => results.filter((result) => result.status === status).length;
  const unprocessed = Math.max(0, ids.length - results.length - summary.errors);
  console.log(
    `Preview totals: pass=${count("PASS")} hard-reject=${count("HARD_REJECT")} needs-verification=${count("NEEDS_VERIFICATION")}` +
      ` page-not-requested=${results.filter((result) => result.workModeFetchSkipped).length} errors=${summary.errors} unprocessed=${unprocessed}`,
  );
  return summary.errors === 0 && unprocessed === 0;
}

export interface RegateCommandDependencies {
  /** Replay only: the repository's replay-target guard (throws when the identity is not an approved replay branch). */
  approveReplayTarget(url: string, identity: ConnectedIdentity, expectedBranchId: string): void;
}

const COMMAND_DEPENDENCIES: RegateCommandDependencies = {
  approveReplayTarget: (url, identity, expectedBranchId) => {
    requireApprovedReplayTarget(url, identity, expectedBranchId);
  },
};

/** The whole command. Never throws: a refusal or failure is exit code 1 and a line without a URL or a host. */
export async function executeRegateCommand(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  deps: RegateCommandDependencies = COMMAND_DEPENDENCIES,
): Promise<0 | 1> {
  let pool: pg.Pool | null = null;
  let client: pg.PoolClient | null = null;
  try {
    const resolved = resolveMigrationTarget(argv, env);
    const idsFile = argValue(argv, "ids-file");
    if (!idsFile) throw new MigrationTargetError("--ids-file=<path> is required.");
    const ids = parseJobIds(fs.readFileSync(idsFile, "utf8"));
    const apply = argv.includes("--apply");
    const url = resolved.target === "replay" ? directReplayUrl(resolved.databaseUrl) : resolved.databaseUrl;
    await loadGateModulesWithoutEnvFiles();
    pool = new pg.Pool(pgPoolConfig(url));
    // One connection for everything, so the identity checked is the identity written to.
    client = await pool.connect();
    const identity = await readConnectedIdentity(client);
    assertExpectedIdentity(identity, resolved);
    if (resolved.target === "replay") {
      try {
        deps.approveReplayTarget(url, identity, resolved.expectedBranchId);
      } catch {
        // The guard's own text names the host, so it is replaced rather than printed.
        throw new MigrationTargetError("The connected database is not an approved replay target (database name, host or branch id); refusing.");
      }
    }

    await client.query("BEGIN READ ONLY");
    const context = await resolveWorkspaceContext(client as any);
    if (resolved.confirmWorkspaceId && context.workspaceId.toLowerCase() !== resolved.confirmWorkspaceId.toLowerCase()) {
      throw new MigrationTargetError("Refusing: --confirm-workspace must equal the resolved workspace id.");
    }
    const eligibility = await checkRegateEligibility(client, context.workspaceId, ids);
    await client.query("ROLLBACK");
    console.log(`target=${resolved.target} database=${identity.databaseName} branch=${identity.branchId}`);
    console.log(`${apply ? "[APPLY] pre-check" : "[DRY RUN] nothing is written."} ids=${ids.length} eligible=${eligibility.eligible.length} skipped=${eligibility.skipped.length} ${JSON.stringify(summarizeSkips(eligibility.skipped))}`);
    for (const entry of eligibility.skipped) console.log(`  - skipped ${entry.id}: ${entry.reasons.join(", ")}`);

    if (!apply) {
      if (!(await previewRegate(client, context, eligibility.eligible))) {
        throw new MigrationTargetError("Preview incomplete: a job errored or was not processed.");
      }
      return 0;
    }
    if (env.REGATE_APPLY_ALLOWED !== "true") throw new MigrationTargetError("Refusing to apply: set REGATE_APPLY_ALLOWED=true after owner approval.");
    if (argValue(argv, "confirm-workspace")?.toLowerCase() !== context.workspaceId.toLowerCase()) {
      throw new MigrationTargetError("Refusing to apply: --confirm-workspace must equal the resolved workspace id.");
    }
    const outcome = await regateJobIds(client, context, ids);
    printRegateOutcome(outcome);
    if (!outcome.ok) throw new MigrationTargetError("Re-gate incomplete: processed count differs from eligible ids or a job errored.");
    return 0;
  } catch (error) {
    console.error(`Re-gate refused or failed: ${safeErrorText(error)}`);
    return 1;
  } finally {
    client?.release(true);
    await pool?.end();
  }
}

const isDirectRun = process.argv[1] && /regate_job_ids\.ts$/.test(process.argv[1].replace(/\\/g, "/"));
if (isDirectRun) {
  executeRegateCommand(process.argv.slice(2), { ...process.env }).then((code) => {
    process.exitCode = code;
  });
}
