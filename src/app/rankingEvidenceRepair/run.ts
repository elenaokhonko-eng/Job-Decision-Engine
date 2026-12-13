/**
 * Wiring of scripts/clear_unscored_ranking_evidence.ts: clears the four ranking-evidence columns (score policy, degree asked
 * for, role signals, evidence confidence) of live jobs that hold them without an adjusted score and that the decider can never
 * reach, so the must-be-zero check `evidenceWithoutScore` (src/pipeline/rankingIntegrity.ts) can reach zero. The rules and the
 * queries are in src/modules/catalog/ and its repository; this file chooses the database and prints counts and 8-character id
 * prefixes only (never a title, a posting text, a host or a secret).
 *
 * The target is chosen as the other production repair commands choose it (src/db/migrationTarget.ts, through chooseDatabase of
 * the embedding space command): --target replay|production, the connection must report the expected branch before anything is
 * read, production also needs --confirm-production and --expect-branch. Dry run by default, in a READ ONLY transaction that is
 * rolled back. --apply writes in one transaction, needs --confirm-workspace=<uuid> equal to the resolved workspace and
 * RANKING_EVIDENCE_CLEAR_ALLOWED=true from the caller's own environment, and takes at most --max jobs (default 100).
 */
import {
  EvidenceRepairInputError,
  assertEvidenceClearRequested,
  clearUnscoredRankingEvidence,
  parseEvidenceRepairMax,
  reportUnscoredRankingEvidence,
  type EvidenceRepairReport,
} from "../../modules/catalog/index.js";
import { chooseDatabase } from "../embeddingSpaceDeactivation/run.js";
import {
  assertExpectedIdentity,
  MigrationTargetError,
  safeErrorText,
  type ConnectedIdentity,
} from "../../db/migrationTarget.js";
import { pgConnectionConfig } from "../../db/pgSsl.js";
import { reportRankingIntegrity } from "../../pipeline/rankingIntegrity.js";
import { withReadOnlySession, withTransactionSession, type SessionQueryable } from "../../platform/persistence/index.js";
import { requireApprovedReplayTarget } from "../../reporting/replayGuard.js";
import { deciderReachableSql } from "../../tasks/seedQueryScope.js";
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
  readonly max: string | null;
  readonly apply: boolean;
}

const VALUES = ["target", "expect-branch", "confirm-workspace", "max"];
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
    max: values.get("max") ?? null,
    apply: flags.has("apply"),
  };
}

export function formatReport(report: EvidenceRepairReport): string[] {
  const states = Object.entries(report.byState).map(([state, count]) => `${state}=${count}`).join(" ") || "none";
  return [
    `candidates=${report.totalCandidates} selected=${report.selected} by_state: ${states}`,
    `selected id prefixes: ${report.idPrefixes.join(" ") || "none"}`,
  ];
}

export async function runEvidenceRepairCommand(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  dependencies: CommandDependencies = {},
): Promise<CommandResult> {
  const lines: string[] = [];
  try {
    const args = parseArguments(argv);
    const max = parseEvidenceRepairMax(args.max);
    assertEvidenceClearRequested({ apply: args.apply, allowedSwitch: env.RANKING_EVIDENCE_CLEAR_ALLOWED, confirmedWorkspaceId: args.confirmWorkspace });
    const { url, resolved } = chooseDatabase(
      {
        target: args.target,
        expectBranch: args.expectBranch,
        confirmProduction: args.confirmProduction,
        confirmWorkspace: args.confirmWorkspace,
        apply: args.apply,
      },
      env,
    );
    const approveReplay = dependencies.approveReplayTarget ?? requireApprovedReplayTarget;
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
    const work = async (db: SessionQueryable): Promise<void> => {
      let workspaceId: string;
      try {
        workspaceId = (await resolveWorkspaceContext(db as never)).workspaceId;
      } catch (error) {
        if (error instanceof Error && /no ACTIVE membership/.test(error.message)) {
          throw new MigrationTargetError("The connected database has no active membership for the configured WORKSPACE_KEY and WORKSPACE_USER_KEY (default workspace and local_user when unset); stopping before any change.");
        }
        throw error;
      }
      if (args.confirmWorkspace !== null && args.confirmWorkspace.toLowerCase() !== workspaceId.toLowerCase()) {
        throw new EvidenceRepairInputError("Refusing to run: --confirm-workspace must equal the resolved workspace id.");
      }
      const input = { workspaceId, reachableSql: deciderReachableSql("c"), max };
      lines.push(`workspace=${workspaceId} mode=${args.apply ? "APPLY" : "DRY RUN"} max=${max}`);
      const before = await reportRankingIntegrity(db as never, workspaceId);
      lines.push(`evidenceWithoutScore before=${before.evidenceWithoutScore}`);
      if (!args.apply) {
        lines.push(...formatReport(await reportUnscoredRankingEvidence(db, input)));
        return;
      }
      const done = await clearUnscoredRankingEvidence(db, input);
      lines.push(...formatReport(done));
      const after = await reportRankingIntegrity(db as never, workspaceId);
      lines.push(`cleared=${done.cleared} evidenceWithoutScore after=${after.evidenceWithoutScore}`);
    };
    if (args.apply) await withTransactionSession(pgConnectionConfig(url), approve, work, true);
    else await withReadOnlySession(pgConnectionConfig(url), approve, work);
    if (!args.apply) lines.push("Dry run: nothing was written. Add --apply (with --confirm-workspace and the environment switch) to clear these jobs.");
    return { exitCode: 0, lines };
  } catch (error) {
    lines.push(
      `Refused or failed: ${
        error instanceof MigrationTargetError || error instanceof EvidenceRepairInputError || (error instanceof Error && /^Refusing /.test(error.message))
          ? error.message
          : safeErrorText(error)
      }`,
    );
    return { exitCode: 1, lines };
  }
}
