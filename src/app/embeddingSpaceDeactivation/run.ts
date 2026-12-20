/**
 * Wiring of scripts/deactivate_stale_embedding_spaces.ts: retires an active embedding space that is left over from an
 * earlier configured primary (see src/modules/matching/). The rules are in the module; this file chooses the database.
 *
 * The target is chosen exactly as the migration command does (src/db/migrationTarget.ts): resolveMigrationTarget picks the
 * variable and the expected branch (REPLAY_BRANCH_ID, or the known production branch), assertExpectedIdentity compares the
 * branch the connection reports before anything else is read, and --confirm-production and --confirm-workspace are the
 * production flags. Dry run by default; --apply also needs EMBEDDING_SPACE_DEACTIVATE_ALLOWED=true (from the caller's
 * environment only: the script ignores a value in .env or .env.local) and --confirm-workspace.
 * Prints the target and branch id and a JSON report; never a host or a connection string. A refusal or failure is exit code 1.
 */
import {
  assertApplyRequested,
  assertWorkspaceConfirmed,
  deactivateStaleEmbeddingSpaces,
  reportStaleEmbeddingSpaces,
  type DeactivationReport,
  type PrimarySpecification,
} from "../../modules/matching/index.js";
import {
  assertExpectedIdentity,
  directReplayUrl,
  MigrationTargetError,
  resolveMigrationTarget,
  safeErrorText,
  type ConnectedIdentity,
  type ResolvedMigrationTarget,
} from "../../db/migrationTarget.js";
import { assertNoConnectionRedirect } from "../../db/connectionRedirect.js";
import { pgConnectionConfig } from "../../db/pgSsl.js";
import { getEmbeddingSpaceRegistryConfiguration } from "../../embeddings/spaceRegistry.js";
import { withReadOnlySession, withTransactionSession, type SessionQueryable } from "../../platform/persistence/index.js";
import { requireApprovedReplayTarget, requireReplayDatabaseUrl } from "../../reporting/replayGuard.js";
import { resolveWorkspaceContext } from "../../workspace/context.js";

export interface CommandResult {
  readonly exitCode: 0 | 1;
  /** Lines safe to print. */
  readonly lines: readonly string[];
}

export interface CommandDependencies {
  /** Replay only: the repository's replay-target guard. Tests replace it; the default is the real one. */
  readonly approveReplayTarget?: (url: string, identity: ConnectedIdentity, expectedBranchId: string) => void;
  readonly primary?: () => PrimarySpecification;
}

export interface Arguments {
  readonly target: string | null;
  readonly expectBranch: string | null;
  readonly confirmProduction: boolean;
  readonly confirmWorkspace: string | null;
  readonly apply: boolean;
}

const VALUES = ["target", "expect-branch", "confirm-workspace"];
const FLAGS = ["confirm-production", "apply"];

export function parseArguments(argv: readonly string[]): Arguments {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  // "--target replay" is read as "--target=replay", as in scripts/run_migration.ts.
  const joined: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]!;
    const next = argv[index + 1];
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
    apply: flags.has("apply"),
  };
}

export function chooseDatabase(args: Arguments, env: Readonly<Record<string, string | undefined>>): { url: string; resolved: ResolvedMigrationTarget } {
  const resolved = resolveMigrationTarget(
    [
      `--target=${args.target ?? ""}`,
      ...(args.confirmProduction ? ["--confirm-production"] : []),
      // The replay target takes no production flags; its workspace confirmation is checked below.
      ...(args.target === "production" && args.confirmWorkspace ? [`--confirm-workspace=${args.confirmWorkspace}`] : []),
    ],
    env,
  );
  if (resolved.target === "production") {
    if (!args.expectBranch) throw new MigrationTargetError("--target production needs --expect-branch=<branch id>.");
  } else if (args.confirmProduction) {
    throw new MigrationTargetError("--confirm-production belongs to --target production.");
  }
  if (args.expectBranch && args.expectBranch.toLowerCase() !== resolved.expectedBranchId.toLowerCase()) {
    throw new MigrationTargetError(
      resolved.target === "production" ? "--expect-branch is not the known production branch." : "--expect-branch is not the branch REPLAY_BRANCH_ID names.",
    );
  }
  // Before anything else is read from the URL: a service or password file entry (URL or environment) can redirect the
  // connection. The refusal names the parameter, never its value.
  assertNoConnectionRedirect(resolved.databaseUrl, env, (message) => new MigrationTargetError(message), `${resolved.target === "replay" ? "REPLAY_DATABASE_URL" : "DATABASE_URL_UNPOOLED"}`);
  if (resolved.target === "replay") {
    try {
      requireReplayDatabaseUrl(resolved.databaseUrl, env);
    } catch (error) {
      // Its messages name no URL.
      throw new MigrationTargetError((error as Error).message);
    }
    return { url: directReplayUrl(resolved.databaseUrl), resolved };
  }
  const url = new URL(resolved.databaseUrl);
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new MigrationTargetError("DATABASE_URL_UNPOOLED is not a postgres URL.");
  }
  return { url: resolved.databaseUrl, resolved };
}

export async function runDeactivationCommand(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  dependencies: CommandDependencies = {},
): Promise<CommandResult> {
  const lines: string[] = [];
  try {
    const args = parseArguments(argv);
    assertApplyRequested({ apply: args.apply, allowedSwitch: env.EMBEDDING_SPACE_DEACTIVATE_ALLOWED, confirmedWorkspaceId: args.confirmWorkspace });
    const { url, resolved } = chooseDatabase(args, env);
    const primary = (dependencies.primary ?? (() => {
      const configuration = getEmbeddingSpaceRegistryConfiguration();
      return { ...configuration.primary, normalization: configuration.normalization, distanceMetric: configuration.distanceMetric };
    }))();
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
    const work = async (db: SessionQueryable): Promise<DeactivationReport> => {
      let workspaceId: string;
      try {
        workspaceId = (await resolveWorkspaceContext(db as never)).workspaceId;
      } catch (error) {
        if (error instanceof Error && /no ACTIVE membership/.test(error.message)) {
          throw new MigrationTargetError("The connected database has no active membership for the configured WORKSPACE_KEY and WORKSPACE_USER_KEY (default workspace and local_user when unset); stopping before any change.");
        }
        throw error;
      }
      assertWorkspaceConfirmed(args.confirmWorkspace, workspaceId);
      lines.push(`workspace=${workspaceId} mode=${args.apply ? "APPLY" : "DRY RUN"}`);
      return args.apply ? deactivateStaleEmbeddingSpaces(db, workspaceId, primary) : reportStaleEmbeddingSpaces(db, workspaceId, primary);
    };
    const report = args.apply
      ? await withTransactionSession(connection, approve, work, true)
      : await withReadOnlySession(connection, approve, work);
    const used = report.before.configuredPrimary;
    // Plain statement of the primary taken from the operator's environment, so a stale environment is seen before an apply.
    lines.push(
      `configured primary (from this environment): provider=${used.provider} model=${used.model} dimensions=${used.dimensions} ` +
      `normalization=${used.normalization} metric=${used.distanceMetric} space=${used.spaceId ?? "none active"} ` +
      `publishedVectors=${used.publishedVectors ?? "n/a"}`,
    );
    lines.push(JSON.stringify(report, null, 2));
    return { exitCode: 0, lines };
  } catch (error) {
    lines.push(`Refused or failed: ${error instanceof MigrationTargetError ? error.message : error instanceof Error && /^Refusing /.test(error.message) ? error.message : safeErrorText(error)}`);
    return { exitCode: 1, lines };
  }
}
