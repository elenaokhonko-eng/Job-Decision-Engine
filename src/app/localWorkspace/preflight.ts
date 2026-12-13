/**
 * Checks `npm run workspace` makes BEFORE it starts anything (scripts/start_local_workspace.ts calls them; the script opens
 * no database connection itself).
 *
 * 1. Streamlit secrets files: a secrets.toml in ~/.streamlit or in the checkout's .streamlit is read by Streamlit and
 *    streamlit_app.py copies its string values into os.environ (setdefault), which would bypass the allow-listed environment.
 *    The launcher refuses to start while one exists. (`secrets.toml.template` is not read by Streamlit and is fine.)
 * 2. The database target. A local PostgreSQL (a parsed loopback host name; strict classifier in this file, src/db/pgSsl.ts is left alone) needs no check and is not
 *    connected to. Any other database is treated as a production target: the caller must name the branch it expects
 *    (--expect-branch=<id> or JDEC_WORKSPACE_EXPECT_BRANCH), the connection must report exactly that Neon branch
 *    (`neon.branch_id`), and the default workspace and user keys must resolve to an ACTIVE membership. The connection is a
 *    read-only session whose transaction is READ ONLY and always rolled back (withReadOnlySession, which is the
 *    `default_transaction_read_only=on` setting made on the session), on the direct endpoint (a session setting must not
 *    outlive the caller on a transaction pooler). Nothing is created or changed, and no URL, host or credential is printed.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  directReplayUrl,
  KNOWN_PRODUCTION_BRANCH_ID,
  MigrationTargetError,
  safeErrorText,
  type ConnectedIdentity,
} from "../../db/migrationTarget.js";
import { redirectingQueryKey } from "../../db/connectionRedirect.js";
import { pgConnectionConfig } from "../../db/pgSsl.js";
import { withReadOnlySession, type SessionQueryable } from "../../platform/persistence/index.js";
import {
  DEFAULT_USER_KEY,
  DEFAULT_WORKSPACE_KEY,
  resolveWorkspaceContext,
  type Queryable,
} from "../../workspace/context.js";

export const EXPECT_BRANCH_ENV = "JDEC_WORKSPACE_EXPECT_BRANCH";
const BRANCH_ID = /^br-[a-z0-9-]{5,}$/i;

export class WorkspacePreflightError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspacePreflightError";
  }
}

/** The branch the caller expects: `--expect-branch=<id>` (or `--expect-branch <id>`), else JDEC_WORKSPACE_EXPECT_BRANCH. */
export function parseWorkspaceArguments(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): { readonly expectBranch: string | null } {
  let fromArgument: string | null = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg.startsWith("--expect-branch=")) {
      fromArgument = arg.slice("--expect-branch=".length).trim();
    } else if (arg === "--expect-branch") {
      fromArgument = String(argv[index + 1] ?? "").trim();
      index += 1;
    } else {
      throw new WorkspacePreflightError(`Unknown argument "${arg.split("=")[0]}". The only argument is --expect-branch=<branch id>.`);
    }
    if (!fromArgument) throw new WorkspacePreflightError("--expect-branch needs a branch id.");
  }
  const raw = (fromArgument ?? String(env[EXPECT_BRANCH_ENV] ?? "").trim()) || null;
  if (raw !== null && !BRANCH_ID.test(raw)) {
    throw new WorkspacePreflightError("The expected branch must be a Neon branch id beginning with br-.");
  }
  return { expectBranch: raw };
}

/** The Streamlit secrets files that exist. Paths are described, not printed in full. */
export function findStreamlitSecretsFiles(options: {
  readonly repoRoot: string;
  readonly homeDir?: string;
  readonly exists?: (file: string) => boolean;
}): string[] {
  const exists = options.exists ?? ((file: string) => fs.existsSync(file));
  const home = options.homeDir ?? os.homedir();
  const candidates: Array<[string, string]> = [
    [path.join(home, ".streamlit", "secrets.toml"), "~/.streamlit/secrets.toml"],
    [path.join(options.repoRoot, ".streamlit", "secrets.toml"), ".streamlit/secrets.toml (in the checkout)"],
  ];
  return candidates.filter(([file]) => exists(file)).map(([, label]) => label);
}

export function assertNoStreamlitSecretsFile(options: Parameters<typeof findStreamlitSecretsFiles>[0]): void {
  const found = findStreamlitSecretsFiles(options);
  if (found.length > 0) {
    throw new WorkspacePreflightError(
      `Refusing to start: Streamlit would read ${found.join(" and ")}, and streamlit_app.py copies its values into the environment, `
      + "which would bypass the allow-listed environment. Move the file away (keep keys in .env.local or the shell) and run again.",
    );
  }
}

/** Loopback host names only; a URL that survived the checks above names the host the driver will use. */
export function isStrictlyLocalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
}

export interface WorkspaceDatabaseCheck {
  readonly databaseUrl: string | undefined;
  readonly expectBranch: string | null;
  readonly workspaceKey: string;
  readonly userKey: string;
}

export interface PreflightDependencies {
  readonly readOnlySession?: typeof withReadOnlySession;
}

export function resolveWorkspaceIdentityKeys(env: Readonly<Record<string, string | undefined>>): { workspaceKey: string; userKey: string } {
  return {
    workspaceKey: String(env.WORKSPACE_KEY || DEFAULT_WORKSPACE_KEY).trim(),
    userKey: String(env.WORKSPACE_USER_KEY || env.USER_KEY || DEFAULT_USER_KEY).trim(),
  };
}

/** Throws WorkspacePreflightError (whose message is safe to print) when the database may not be used; returns lines to print. */
export async function verifyWorkspaceDatabase(
  input: WorkspaceDatabaseCheck,
  dependencies: PreflightDependencies = {},
): Promise<string[]> {
  const url = String(input.databaseUrl ?? "").trim();
  if (!url) throw new WorkspacePreflightError("DATABASE_URL is not set (environment, .env or .env.local); the workspace has nothing to read.");

  // Every URL is parsed strictly first: an unparseable string is an error, never classified by a substring.
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new WorkspacePreflightError("DATABASE_URL is not a valid URL.");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new WorkspacePreflightError("DATABASE_URL is not a postgres URL.");
  }
  // The driver lets a query parameter replace the host the URL appears to name, so this runs before the local test.
  // libpq (Streamlit's psycopg2 fallback reads the same URL) also takes host settings from a `service` entry
  // (~/.pg_service.conf) and credentials from a `passfile`, so those keys are refused too. searchParams decodes
  // percent-encoded keys before the test.
  if (redirectingQueryKey(parsed) !== null) {
    throw new WorkspacePreflightError("DATABASE_URL must not set a host, port, user, password, options, service or password file entry in its query.");
  }
  if (isStrictlyLocalHostname(parsed.hostname)) {
    return ["Database: local PostgreSQL; the production-branch check does not apply and nothing was connected to."];
  }
  if (!input.expectBranch) {
    throw new WorkspacePreflightError(
      "DATABASE_URL is not a local database, so the workspace needs the branch you expect: pass --expect-branch=<branch id> "
      + `(npm run workspace -- --expect-branch=<branch id>) or set ${EXPECT_BRANCH_ENV}. Nothing was started or connected to.`,
    );
  }
  const expected = input.expectBranch.toLowerCase();

  const approve = (identity: ConnectedIdentity | { databaseName: string | null; branchId: string | null }): void => {
    const branch = identity.branchId?.trim().toLowerCase() ?? null;
    if (branch !== expected) {
      throw new WorkspacePreflightError(
        branch === null
          ? "Refusing to start: the connected database reports no Neon branch id, so it cannot be matched to --expect-branch."
          : branch === KNOWN_PRODUCTION_BRANCH_ID
            ? "Refusing to start: the connected database is the known production branch, which is not the branch you named."
            : "Refusing to start: the connected database is not the branch named by --expect-branch.",
      );
    }
  };

  const session = dependencies.readOnlySession ?? withReadOnlySession;
  try {
    const connection = pgConnectionConfig(directReplayUrl(url));
    await session(connection, approve, async (db: SessionQueryable) => {
      try {
        await resolveWorkspaceContext(db as unknown as Queryable, { workspaceKey: input.workspaceKey, userKey: input.userKey });
      } catch {
        throw new WorkspacePreflightError(
          `Refusing to start: no ACTIVE membership for user key "${input.userKey}" in workspace key "${input.workspaceKey}" on this branch. `
          + "Nothing was created.",
        );
      }
    });
  } catch (error) {
    if (error instanceof WorkspacePreflightError || error instanceof MigrationTargetError) throw error;
    // Class and code only: a driver message can name the host.
    throw new WorkspacePreflightError(`Refusing to start: the database check failed (${safeErrorText(error)}).`);
  }
  return [`Database: remote; branch ${input.expectBranch} confirmed read-only and the workspace "${input.workspaceKey}" / user "${input.userKey}" has an ACTIVE membership.`];
}
