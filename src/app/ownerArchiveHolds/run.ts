/**
 * Wiring of scripts/hold_jobs_from_list.ts: places USER_PRESERVE archive holds on a list of canonical job ids the owner keeps
 * outside the repository (for example jobs she rated "yes"). The rules and queries are in src/modules/catalog/; this file
 * reads the list, chooses the database and prints ids and counts only (never a title, a posting text, a host or a secret).
 *
 * The target is chosen as the migration command does (src/db/migrationTarget.ts, through chooseDatabase of the embedding space
 * command): --target replay|production, the connection must report the expected branch before anything is read, production
 * also needs --confirm-production and --expect-branch (--workspace is its workspace confirmation). Dry run by default, in a
 * READ ONLY transaction that is rolled back. --apply writes in one transaction that is committed only if every id is known.
 */
import { readFileSync } from "node:fs";

import { chooseDatabase } from "../embeddingSpaceDeactivation/run.js";
import {
  OwnerHoldInputError,
  isUuid,
  parseHoldDays,
  parseHoldReason,
  parseJobIdList,
  placeOwnerHolds,
  reportOwnerHolds,
  type OwnerHoldReport,
} from "../../modules/catalog/index.js";
import {
  assertExpectedIdentity,
  MigrationTargetError,
  safeErrorText,
  type ConnectedIdentity,
} from "../../db/migrationTarget.js";
import { pgConnectionConfig } from "../../db/pgSsl.js";
import { withReadOnlySession, withTransactionSession, type SessionQueryable } from "../../platform/persistence/index.js";
import { requireApprovedReplayTarget } from "../../reporting/replayGuard.js";

export interface CommandResult {
  readonly exitCode: 0 | 1;
  /** Lines safe to print. */
  readonly lines: readonly string[];
}

export interface CommandDependencies {
  /** Replay only: the repository's replay-target guard. Tests replace it; the default is the real one. */
  readonly approveReplayTarget?: (url: string, identity: ConnectedIdentity, expectedBranchId: string) => void;
  readonly readIdsFile?: (path: string) => string;
}

export interface Arguments {
  readonly idsFile: string | null;
  readonly reason: string | null;
  readonly days: string | null;
  readonly workspace: string | null;
  readonly target: string | null;
  readonly expectBranch: string | null;
  readonly confirmProduction: boolean;
  readonly apply: boolean;
}

const VALUES = ["ids-file", "reason", "days", "workspace", "target", "expect-branch"];
const FLAGS = ["confirm-production", "apply"];
export const CREATED_BY = "script:hold_jobs_from_list";

export function parseArguments(argv: readonly string[]): Arguments {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let index = 0; index < argv.length; index++) {
    let argument = argv[index]!;
    const next = argv[index + 1];
    // "--days 30" is read as "--days=30".
    if (VALUES.includes(argument.replace(/^--/, "")) && argument.startsWith("--") && next !== undefined && !next.startsWith("--")) {
      argument = `${argument}=${next}`;
      index++;
    }
    const [, key, value] = /^--([a-z-]+)(?:=([\s\S]*))?$/.exec(argument) ?? [];
    // The rejected text is not echoed.
    if (key && value === undefined && FLAGS.includes(key) && !flags.has(key)) flags.add(key);
    else if (key && value?.trim() && VALUES.includes(key) && !values.has(key)) values.set(key, value.trim());
    else throw new OwnerHoldInputError("An argument is not a known option, is empty or is given twice.");
  }
  return {
    idsFile: values.get("ids-file") ?? null,
    reason: values.get("reason") ?? null,
    days: values.get("days") ?? null,
    workspace: values.get("workspace") ?? null,
    target: values.get("target") ?? null,
    expectBranch: values.get("expect-branch") ?? null,
    confirmProduction: flags.has("confirm-production"),
    apply: flags.has("apply"),
  };
}

export interface ValidatedInput {
  readonly ids: string[];
  readonly reason: string;
  readonly days: number;
  readonly workspaceId: string;
}

/** Everything that can be refused without a database. */
export function validateInput(args: Arguments, readIdsFile: (path: string) => string): ValidatedInput {
  if (!args.idsFile) throw new OwnerHoldInputError("--ids-file=<path> is required.");
  if (!args.workspace || !isUuid(args.workspace)) throw new OwnerHoldInputError("--workspace=<uuid> is required and must be a UUID.");
  const reason = parseHoldReason(args.reason);
  const days = parseHoldDays(args.days);
  let text: string;
  try {
    text = readIdsFile(args.idsFile);
  } catch {
    // The path is not echoed.
    throw new OwnerHoldInputError("The ids file could not be read.");
  }
  return { ids: parseJobIdList(text), reason, days, workspaceId: args.workspace.toLowerCase() };
}

export function formatReport(report: OwnerHoldReport): string[] {
  const lines = report.rows.map(
    (row) =>
      `${row.canonicalJobId} exists=${row.exists ? "yes" : "NO"} state=${row.processingState ?? "n/a"} ` +
      `archived=${row.archived ? "yes" : "no"} active_hold_until=${row.activeHoldUntil ?? "none"} ` +
      `user_preserve_hold=${row.activeUserPreserveHold ? "yes" : "no"} action=${row.action}`,
  );
  const c = report.counts;
  lines.push(
    `ids=${report.rows.length} would_create=${c.CREATE_HOLD} already_held=${c.SKIP_ALREADY_HELD} ` +
      `archived_skipped=${c.SKIP_ARCHIVED} unknown=${c.UNKNOWN_ID}`,
  );
  return lines;
}

export async function runOwnerHoldCommand(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  dependencies: CommandDependencies = {},
): Promise<CommandResult> {
  const lines: string[] = [];
  try {
    const args = parseArguments(argv);
    const input = validateInput(args, dependencies.readIdsFile ?? ((path) => readFileSync(path, "utf8")));
    const { url, resolved } = chooseDatabase(
      {
        target: args.target,
        expectBranch: args.expectBranch,
        confirmProduction: args.confirmProduction,
        confirmWorkspace: input.workspaceId,
        apply: args.apply,
      },
      env,
    );
    const approveReplay = dependencies.approveReplayTarget ?? requireApprovedReplayTarget;
    const approve = (identity: ConnectedIdentity) => {
      assertExpectedIdentity(identity, resolved);
      if (resolved.target === "replay") {
        try {
          approveReplay(url, identity, resolved.expectedBranchId);
        } catch {
          throw new MigrationTargetError("The connected database is not an approved replay branch.");
        }
      }
      lines.push(`target=${resolved.target} branch=${identity.branchId}`);
    };
    const connection = pgConnectionConfig(url);
    lines.push(`workspace=${input.workspaceId} mode=${args.apply ? "APPLY" : "DRY RUN"} days=${input.days} ids=${input.ids.length}`);
    if (args.apply) {
      const placed = await withTransactionSession(
        connection,
        approve,
        (db: SessionQueryable) =>
          placeOwnerHolds(db, { workspaceId: input.workspaceId, ids: input.ids, reason: input.reason, createdBy: CREATED_BY, days: input.days }),
        true,
      );
      lines.push(...formatReport(placed).slice(0, -1));
      lines.push(
        `holds_created=${placed.created.length} already_held=${placed.counts.SKIP_ALREADY_HELD} archived_skipped=${placed.counts.SKIP_ARCHIVED}`,
      );
      return { exitCode: 0, lines };
    }
    const report = await withReadOnlySession(connection, approve, (db) => reportOwnerHolds(db, input.workspaceId, input.ids));
    lines.push(...formatReport(report));
    if (report.counts.UNKNOWN_ID > 0) {
      lines.push("An unknown id would make --apply refuse the whole run; nothing is written either way.");
      return { exitCode: 1, lines };
    }
    lines.push("Dry run: nothing was written. Add --apply to create the holds.");
    return { exitCode: 0, lines };
  } catch (error) {
    lines.push(
      `Refused or failed: ${
        error instanceof MigrationTargetError || error instanceof OwnerHoldInputError || (error instanceof Error && /^Refusing /.test(error.message))
          ? error.message
          : safeErrorText(error)
      }`,
    );
    return { exitCode: 1, lines };
  }
}
