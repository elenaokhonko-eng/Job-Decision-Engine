/**
 * Wiring of scripts/reextract_stale_requirements.ts: the operator re-extraction of named job versions whose active requirement
 * set an older deterministic extractor version made (rules and queries: src/tasks/staleRequirementReextraction.ts). This file
 * chooses the database, checks the workspace and prints. It prints ids cut to 8 characters, states, extractor versions and the
 * queued task's key (ids only); never a title, an employer, a description or a connection string.
 *
 * The target is chosen exactly as scripts/close_stale_blocked_tasks.ts does (src/app/staleBlockedTaskClosure/run.ts): --target
 * replay|production; the connection must report the expected branch before anything is read; production also needs
 * --confirm-production, --expect-branch and --confirm-workspace=<uuid>. Dry run by default: the enqueue runs inside a
 * transaction that is always rolled back (`withTransactionSession(..., commit = false)`) through the dry-run statement guard, and
 * the zero checks are measured before and after. --apply (with --confirm-workspace) commits, and only when no zero check rose and
 * no version was refused (unless --allow-partial). The command queues a task; it makes no request to any host.
 */
import { chooseDatabase } from "../embeddingSpaceDeactivation/run.js";
import {
  assertExpectedIdentity,
  MigrationTargetError,
  safeErrorText,
  type ConnectedIdentity,
} from "../../db/migrationTarget.js";
import { pgConnectionConfig } from "../../db/pgSsl.js";
import { withTransactionSession } from "../../platform/persistence/index.js";
import { requireApprovedReplayTarget } from "../../reporting/replayGuard.js";
import { guardDryRun } from "../../tasks/blockedTaskClosure.js";
import {
  MAX_JOB_VERSIONS,
  ReextractRegressionError,
  applyStaleRequirementReextractions,
  queueStaleRequirementReextractions,
  type ReextractResult,
} from "../../tasks/staleRequirementReextraction.js";
import { resolveWorkspaceContext, type WorkspaceContext } from "../../workspace/context.js";

export interface CommandResult {
  readonly exitCode: 0 | 1;
  /** Lines safe to print. */
  readonly lines: readonly string[];
}

export interface CommandDependencies {
  /** Replay only: the repository's replay-target guard. Tests replace it; the default is the real one. */
  readonly approveReplayTarget?: (url: string, identity: ConnectedIdentity, expectedBranchId: string) => void;
}

export interface Arguments {
  readonly target: string | null;
  readonly expectBranch: string | null;
  readonly confirmProduction: boolean;
  readonly confirmWorkspace: string | null;
  readonly jobVersions: readonly string[];
  readonly apply: boolean;
  readonly allowPartial: boolean;
}

const VALUES = ["target", "expect-branch", "confirm-workspace", "job-version"];
const FLAGS = ["confirm-production", "apply", "allow-partial"];
const REPEATABLE = ["job-version"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseArguments(argv: readonly string[]): Arguments {
  const values = new Map<string, string>();
  const jobVersions: string[] = [];
  const flags = new Set<string>();
  const joined: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]!;
    const next = argv[index + 1];
    // "--target replay" is read as "--target=replay", as in scripts/run_migration.ts.
    if (VALUES.includes(argument.replace(/^--/, "")) && argument.startsWith("--") && next !== undefined && !next.startsWith("--")) {
      joined.push(`${argument}=${next}`);
      index++;
    } else joined.push(argument);
  }
  for (const argument of joined) {
    const [, key, value] = /^--([a-z-]+)(?:=(.*))?$/.exec(argument) ?? [];
    // The rejected text is not echoed: a mistyped argument could hold a connection string.
    if (key && value === undefined && FLAGS.includes(key) && !flags.has(key)) flags.add(key);
    else if (key && value?.trim() && REPEATABLE.includes(key)) jobVersions.push(value.trim());
    else if (key && value?.trim() && VALUES.includes(key) && !values.has(key)) values.set(key, value.trim());
    else throw new MigrationTargetError("An argument is not a known option, is empty or is given twice.");
  }
  return {
    target: values.get("target") ?? null,
    expectBranch: values.get("expect-branch") ?? null,
    confirmProduction: flags.has("confirm-production"),
    confirmWorkspace: values.get("confirm-workspace") ?? null,
    jobVersions,
    apply: flags.has("apply"),
    allowPartial: flags.has("allow-partial"),
  };
}

export function validateJobVersions(jobVersions: readonly string[]): string[] {
  if (jobVersions.length < 1) throw new MigrationTargetError("Give at least one --job-version=<uuid>.");
  if (jobVersions.length > MAX_JOB_VERSIONS) throw new MigrationTargetError(`At most ${MAX_JOB_VERSIONS} --job-version values per run.`);
  if (!jobVersions.every((value) => UUID.test(value))) throw new MigrationTargetError("--job-version must be a UUID.");
  const lower = jobVersions.map((value) => value.toLowerCase());
  if (new Set(lower).size !== lower.length) throw new MigrationTargetError("--job-version is given twice for the same version.");
  return lower;
}

const short = (id: string | null): string => (id ? id.slice(0, 8) : "none");
/** A text with every uuid in it cut to 8 characters (the task key holds the version id and the set id). */
const shortUuids = (text: string | null): string =>
  text ? text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, (id) => id.slice(0, 8)) : "none";

/** First line of a dry run's output. */
export const DRY_RUN_FIRST_LINE =
  "DRY RUN = SIMULATED APPLY: the task is queued inside a transaction that is ALWAYS rolled back; nothing is written and the database is unchanged.";

export function formatResult(result: ReextractResult, simulated: boolean): string[] {
  const lines: string[] = [`current extractor version: ${result.extractorVersion}`];
  for (const outcome of result.outcomes) {
    const head = `job_version=${short(outcome.jobVersionId)} job=${short(outcome.canonicalJobId)} state=${outcome.processingState ?? "none"} routing=${outcome.routingDisposition ?? "none"} active_set=${short(outcome.activeSetId)} set_extractor=${outcome.activeExtractorVersion ?? "none"}`;
    if (outcome.status === "REFUSED") lines.push(`${head} REFUSED ${outcome.refusal}: ${outcome.detail}`);
    else {
      lines.push(`${head} ${outcome.status === "QUEUED" ? (simulated ? "WOULD QUEUE" : "QUEUED") : "ALREADY QUEUED"}: task=${short(outcome.taskId)} status=${outcome.taskStatus ?? "none"}`);
      lines.push(`  task_key=${shortUuids(outcome.taskKey)}`);
    }
  }
  const above = Object.entries(result.zeroChecks.after).filter(([, total]) => total > 0).map(([name, total]) => `${name}=${total}`);
  lines.push(
    `zero checks (phase post) that would rise${simulated ? " (simulated)" : ""}: ${result.zeroChecks.risen.length === 0 ? "none" : result.zeroChecks.risen.map((name) => `${name} ${result.zeroChecks.before[name] ?? 0} -> ${result.zeroChecks.after[name]}`).join(", ")}`,
    `zero checks above 0 after${simulated ? " (simulated)" : ""}: ${above.length === 0 ? "none" : above.join(", ")}`,
    `duration: ${(result.durationMs / 1000).toFixed(1)}s`,
  );
  return lines;
}

export async function runReextractCommand(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  dependencies: CommandDependencies = {},
): Promise<CommandResult> {
  const lines: string[] = [];
  try {
    const args = parseArguments(argv);
    if (!args.apply) lines.push(DRY_RUN_FIRST_LINE);
    const jobVersions = validateJobVersions(args.jobVersions);
    if (args.apply && !args.confirmWorkspace) throw new MigrationTargetError("--apply needs --confirm-workspace=<workspace uuid>.");
    if (args.confirmWorkspace && !UUID.test(args.confirmWorkspace)) throw new MigrationTargetError("--confirm-workspace must be a UUID.");
    const { url, resolved } = chooseDatabase(args as never, env);
    const approveReplay = dependencies.approveReplayTarget ?? requireApprovedReplayTarget;
    const connection = pgConnectionConfig(url);
    const approve = (identity: ConnectedIdentity) => {
      // The branch the connection reports is compared before anything else is read.
      assertExpectedIdentity(identity, resolved);
      if (resolved.target === "replay") {
        try {
          approveReplay(url, identity, resolved.expectedBranchId);
        } catch {
          // The guard's own message can name the host, which this command does not print.
          throw new MigrationTargetError("The connected database is not an approved replay branch.");
        }
      }
      lines.push(`target=${resolved.target} branch=${identity.branchId}`);
    };
    const contextOf = async (db: Parameters<typeof resolveWorkspaceContext>[0]): Promise<WorkspaceContext> => {
      let ctx: WorkspaceContext;
      try {
        ctx = await resolveWorkspaceContext(db as never);
      } catch (error) {
        if (error instanceof Error && /no ACTIVE membership/.test(error.message)) {
          throw new MigrationTargetError("The connected database has no active membership for the configured WORKSPACE_KEY and WORKSPACE_USER_KEY (default workspace and local_user when unset); stopping before any change.");
        }
        throw error;
      }
      if (args.confirmWorkspace && args.confirmWorkspace.toLowerCase() !== ctx.workspaceId.toLowerCase()) {
        throw new MigrationTargetError("Refusing to run: --confirm-workspace must equal the resolved workspace id.");
      }
      lines.push(`workspace=${ctx.workspaceId.slice(0, 8)} mode=${args.apply ? "APPLY" : "DRY RUN"} job_versions=${jobVersions.length}`);
      return ctx;
    };
    const refusedCount = (result: ReextractResult) => result.outcomes.filter((outcome) => outcome.status === "REFUSED").length;
    if (args.apply) {
      const result = await withTransactionSession(
        connection,
        approve,
        async (db) => {
          const applied = await applyStaleRequirementReextractions(db, await contextOf(db as never), jobVersions);
          // All or nothing unless --allow-partial: a refused version rolls the whole run back.
          if (refusedCount(applied) > 0 && !args.allowPartial) {
            lines.push(...formatResult(applied, true));
            throw new MigrationTargetError(`Refusing to commit: ${refusedCount(applied)} version(s) were refused and --allow-partial is not set; nothing was written.`);
          }
          return applied;
        },
        true,
      );
      lines.push(...formatResult(result, false));
      lines.push(`Committed. Run the pipeline worker (EXTRACT_DETERMINISTIC_REQUIREMENTS) to perform the re-extraction; the post-complete hook queues the re-match.`);
      // A refusal without --allow-partial already rolled the run back above; reaching here with one means --allow-partial.
      return { exitCode: 0, lines };
    }
    // `commit` is the constant false: the simulated run is always rolled back, whatever it returns or throws.
    const result = await withTransactionSession(
      connection,
      approve,
      async (db) => queueStaleRequirementReextractions(guardDryRun(db), await contextOf(db as never), jobVersions),
      false,
    );
    lines.push(...formatResult(result, true));
    if (result.zeroChecks.risen.length > 0) lines.push("An apply of this run would be REFUSED (a zero check would rise); nothing was written.");
    lines.push("Dry run: rolled back, nothing was written. Add --apply --confirm-workspace=<workspace uuid> to queue the tasks listed above.");
    const refused = refusedCount(result);
    if (refused > 0 && !args.allowPartial) {
      lines.push(`${refused} version(s) refused (exit 1; --allow-partial accepts a partial run).`);
      return { exitCode: 1, lines };
    }
    return { exitCode: 0, lines };
  } catch (error) {
    lines.push(
      `Refused or failed: ${
        error instanceof MigrationTargetError || error instanceof ReextractRegressionError || (error instanceof Error && /^Refusing /.test(error.message))
          ? error.message
          : safeErrorText(error)
      }`,
    );
    return { exitCode: 1, lines };
  }
}
