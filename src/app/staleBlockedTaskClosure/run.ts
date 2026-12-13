/**
 * Wiring of scripts/close_stale_blocked_tasks.ts: the recorded closure of the blocked tasks the post-drain check
 * `blocked_task_on_decided_job` counts (rules and queries: src/tasks/blockedTaskClosure.ts). This file chooses the database,
 * checks the workspace and prints. It prints the check's counts, task and job ids cut to 8 characters, task types and, for a
 * fetch task, the HOST of the observation's source URL (never a path, a query, a title, an employer or a connection string).
 *
 * The target is chosen exactly as the migration command and the other repair commands do (src/db/migrationTarget.ts through
 * chooseDatabase of src/app/embeddingSpaceDeactivation): --target replay|production; the connection must report the expected
 * branch before anything is read; production also needs --confirm-production, --expect-branch and --confirm-workspace=<uuid>.
 * Dry run by default: a SIMULATED apply (lock, plan again, close, measure every zero check and the ranking integrity, read what
 * the seeds would select) in a transaction that is always rolled back (`withTransactionSession(..., commit = false)`), so
 * the database is unchanged; the first line of the output says so. --apply needs --confirm-workspace (which must equal the
 * resolved workspace) and runs the same closure in one transaction, committed only when no other zero check went up and no seed
 * would undo a closure. Closing makes no request to any host.
 */
import { chooseDatabase } from "../embeddingSpaceDeactivation/run.js";
import {
  assertExpectedIdentity,
  MigrationTargetError,
  safeErrorText,
  type ConnectedIdentity,
} from "../../db/migrationTarget.js";
import { pgConnectionConfig } from "../../db/pgSsl.js";
import { withTransactionSession, type SessionQueryable } from "../../platform/persistence/index.js";
import { selectObservationSourceUrls } from "../../platform/persistence/sourcing/index.js";
import { requireApprovedReplayTarget } from "../../reporting/replayGuard.js";
import {
  CLOSURE_GROUPS,
  CLOSURE_REPAIR_ACTION,
  ClosureRegressionError,
  DEFAULT_MAX_CLOSURES,
  applyBlockedTaskClosure,
  guardDryRun,
  simulateBlockedTaskClosure,
  type ClosurePlan,
  type ClosureResult,
  LOCK_TIMEOUT,
  STATEMENT_TIMEOUT,
  type GroupEffect,
  type ClosureGroup,
} from "../../tasks/blockedTaskClosure.js";
import { SELECT_ONLY_READ_LIMIT } from "../../tasks/stageTaskWorker.js";
import { resolveWorkspaceContext } from "../../workspace/context.js";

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
  readonly maxTasks: string | null;
  readonly apply: boolean;
}

const VALUES = ["target", "expect-branch", "confirm-workspace", "max-tasks"];
const FLAGS = ["confirm-production", "apply"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseArguments(argv: readonly string[]): Arguments {
  const values = new Map<string, string>();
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
    else if (key && value?.trim() && VALUES.includes(key) && !values.has(key)) values.set(key, value.trim());
    else throw new MigrationTargetError("An argument is not a known option, is empty or is given twice.");
  }
  return {
    target: values.get("target") ?? null,
    expectBranch: values.get("expect-branch") ?? null,
    confirmProduction: flags.has("confirm-production"),
    confirmWorkspace: values.get("confirm-workspace") ?? null,
    maxTasks: values.get("max-tasks") ?? null,
    apply: flags.has("apply"),
  };
}

export function parseMaxTasks(value: string | null): number {
  if (value === null) return DEFAULT_MAX_CLOSURES;
  if (!/^[0-9]{1,6}$/.test(value) || Number(value) < 1) throw new MigrationTargetError("--max-tasks must be a whole number of at least 1.");
  return Number(value);
}

const short = (id: string | null): string => (id ? id.slice(0, 8) : "none");

/** First line of a dry run's output. */
export const DRY_RUN_FIRST_LINE =
  "DRY RUN = SIMULATED APPLY: the closure runs inside a transaction that is ALWAYS rolled back; nothing is written and the database is unchanged.";

export function formatPlan(plan: ClosurePlan, effects?: Readonly<Record<ClosureGroup, GroupEffect>>): string[] {
  const lines = [`check blocked_task_on_decided_job: ${plan.checkCount}`];
  const nonLinkedInHosts = new Set<string>();
  for (const group of CLOSURE_GROUPS) {
    const tasks = plan.selected.filter((task) => task.group === group);
    const effect = effects?.[group];
    lines.push(
      effect
        ? `group ${group} reason=${CLOSURE_REPAIR_ACTION[group]}: would close ${effect.wouldClose}, would cause risen checks: ${effect.risen.length === 0 ? "none" : effect.risen.join(", ")}`
        : `group ${group} reason=${CLOSURE_REPAIR_ACTION[group]}: ${plan.closableByGroup[group]} closable, ${tasks.length} in this run`,
    );
    const types = new Map<string, number>();
    for (const task of tasks) types.set(task.taskType, (types.get(task.taskType) ?? 0) + 1);
    if (types.size > 0) lines.push(`  task types: ${[...types].map(([type, count]) => `${type}=${count}`).join(", ")}`);
    for (const task of tasks) {
      let host = "";
      if (task.host) {
        if (!task.host.linkedIn) nonLinkedInHosts.add(task.host.host ?? "(no host)");
        host = ` host=${task.host.host ?? "none"}${task.host.linkedIn ? " linkedin" : " NOT-LINKEDIN"}`;
      }
      lines.push(`  task=${short(task.taskId)} job=${short(task.canonicalJobId)} type=${task.taskType}${host}`);
    }
  }
  if (nonLinkedInHosts.size > 0) {
    lines.push(`WARNING: fetch tasks on a host that is not LinkedIn: ${[...nonLinkedInHosts].sort().join(", ")} (closing requests nothing; check these before --apply)`);
  }
  if (plan.truncated > 0) lines.push(`TRUNCATED: ${plan.truncated} more closable task(s) not in this run (--max-tasks=${plan.maxTasks}); run again after --apply.`);
  lines.push(`unclassified (counted by the check, fit no group, never closed): ${plan.unclassified.length}`);
  for (const task of plan.unclassified) {
    lines.push(`  task=${short(task.taskId)} job=${short(task.canonicalJobId)} type=${task.taskType} waits_on=${task.waitsOn} reason=${task.reason}${task.detail ? ` (${task.detail})` : ""}`);
  }
  lines.push(`ai_score_cutoff_wait (reported by the check, not counted, never closed): ${plan.cutoffWaits}`);
  return lines;
}

/** The report of a run, for a dry run (`simulated`) and for an apply alike: the same facts, in the same order. */
export function formatResult(result: ClosureResult, simulated = false): string[] {
  const raised = Object.entries(result.totalsAfter).filter(([, total]) => total > 0).map(([name, total]) => `${name}=${total}`);
  const verb = simulated ? "would close" : "closed";
  const raising = result.excluded.filter((entry) => entry.reason === "CLOSURE_WOULD_RAISE_CHECK");
  const reopening = result.excluded.filter((entry) => entry.reason === "SEED_WOULD_REOPEN");
  const ids = (entries: typeof result.excluded) => entries.map((entry) => short(entry.task.taskId)).join(", ");
  return [
    `${verb} ${result.closedTaskIds.length} task(s) of ${result.plan.selected.length} planned (${result.skippedTaskIds.length} skipped: no longer blocked or no longer in the planned group)`,
    `left out up front, closing them would raise a check (CLOSURE_WOULD_RAISE_CHECK): ${raising.length}${raising.length ? ` [${raising.map((entry) => `${short(entry.task.taskId)}: ${entry.checks.join("+")}`).join("; ")}]` : ""}`,
    `seed re-selection: ${reopening.length} closable task(s) whose version a seed would select again (SEED_WOULD_REOPEN, left out so the closure lasts)${reopening.length ? ` [${ids(reopening)}]` : ""}`,
    `check blocked_task_on_decided_job: before ${result.checkCountBefore}, ${simulated ? "after (simulated)" : "after"} ${result.checkCountAfter}`,
    `checks that would rise${simulated ? " (simulated)" : ""}, ranking integrity included: ${result.risenChecks.length === 0 ? "none" : result.risenChecks.join(", ")}`,
    `seeds that would reopen a closed task: ${result.reselectedTaskIds.length}${result.reselectedTaskIds.length ? ` [${result.reselectedTaskIds.map(short).join(", ")}]` : ""}`,
    `zero checks above 0 after the closure${simulated ? " (simulated)" : ""}: ${raised.length === 0 ? "none" : raised.join(", ")}`,
    ...(result.seedLimitHits.length > 0
      ? [`NOTE: the seed selection for ${result.seedLimitHits.join(", ")} hit its row limit (${SELECT_ONLY_READ_LIMIT}); a candidate beyond the limit could be missed, so a closure may not last.`]
      : []),
    `duration: ${(result.durationMs / 1000).toFixed(1)}s (lock_timeout ${LOCK_TIMEOUT}, statement_timeout ${STATEMENT_TIMEOUT}; run with the workers stopped)`,
  ];
}

export async function runClosureCommand(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  dependencies: CommandDependencies = {},
): Promise<CommandResult> {
  const lines: string[] = [];
  try {
    const args = parseArguments(argv);
    if (!args.apply) lines.push(DRY_RUN_FIRST_LINE);
    const maxTasks = parseMaxTasks(args.maxTasks);
    if (args.apply && !args.confirmWorkspace) throw new MigrationTargetError("--apply needs --confirm-workspace=<workspace uuid>.");
    if (args.confirmWorkspace && !UUID.test(args.confirmWorkspace)) throw new MigrationTargetError("--confirm-workspace must be a UUID.");
    const { url, resolved } = chooseDatabase(args, env);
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
    const workspaceOf = async (db: SessionQueryable): Promise<string> => {
      let workspaceId: string;
      try {
        workspaceId = (await resolveWorkspaceContext(db as never)).workspaceId;
      } catch (error) {
        if (error instanceof Error && /no ACTIVE membership/.test(error.message)) {
          throw new MigrationTargetError("The connected database has no active membership for the configured WORKSPACE_KEY and WORKSPACE_USER_KEY (default workspace and local_user when unset); stopping before any change.");
        }
        throw error;
      }
      if (args.confirmWorkspace && args.confirmWorkspace.toLowerCase() !== workspaceId.toLowerCase()) {
        throw new MigrationTargetError("Refusing to run: --confirm-workspace must equal the resolved workspace id.");
      }
      lines.push(`workspace=${workspaceId.slice(0, 8)} mode=${args.apply ? "APPLY" : "DRY RUN"} max_tasks=${maxTasks}`);
      return workspaceId;
    };
    if (args.apply) {
      const result = await withTransactionSession(
        connection,
        approve,
        async (db) => applyBlockedTaskClosure(db, await workspaceOf(db), { maxTasks, readSourceUrls: selectObservationSourceUrls }),
        true,
      );
      lines.push(...formatPlan(result.plan, result.groupEffects), ...formatResult(result));
      if (result.plan.truncated > 0 || result.checkCountAfter > 0) {
        lines.push(`${result.checkCountAfter} task(s) are still counted by the check (the cap, or tasks that fit no group); they were left as they are.`);
      }
      return { exitCode: 0, lines };
    }
    // `commit` is the constant false: the simulated closure is always rolled back, whatever it returns or throws.
    const result = await withTransactionSession(
      connection,
      approve,
      // Everything inside the simulation goes through the guard: a statement that could commit it throws and the run is rolled back.
      async (db) => simulateBlockedTaskClosure(guardDryRun(db), await workspaceOf(db), { maxTasks, readSourceUrls: selectObservationSourceUrls }),
      false,
    );
    lines.push(...formatPlan(result.plan, result.groupEffects), ...formatResult(result, true));
    if (result.risenChecks.length > 0 || result.reselectedTaskIds.length > 0) {
      lines.push("An apply of this selection would be REFUSED (a check would rise or a seed would reopen a closed task); nothing was written.");
    }
    lines.push("Dry run: rolled back, nothing was written. Add --apply --confirm-workspace=<workspace uuid> to close the tasks listed above.");
    return { exitCode: 0, lines };
  } catch (error) {
    lines.push(
      `Refused or failed: ${
        error instanceof MigrationTargetError || error instanceof ClosureRegressionError || (error instanceof Error && /^Refusing /.test(error.message))
          ? error.message
          : safeErrorText(error)
      }`,
    );
    return { exitCode: 1, lines };
  }
}
