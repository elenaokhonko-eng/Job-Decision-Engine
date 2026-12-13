/** The command line of the production run, and the two private id lists it reads. No default target, ever. */
import fs from "node:fs";
import path from "node:path";

import { assertNoConnectionRedirect } from "../../db/connectionRedirect.js";
import { resolveMigrationTarget, KNOWN_PRODUCTION_BRANCH_ID, MigrationTargetError, type ResolvedMigrationTarget } from "../../db/migrationTarget.js";
import { requireReplayDatabaseUrl } from "../../reporting/replayGuard.js";
import { ProductionRunRefusal } from "./checkout.js";
import { PageHostListError, validatePageHosts } from "./networkGuardRules.js";

const FLAGS = ["apply", "plan", "include-normalize", "confirm-production"] as const;
const VALUES = [
  "target", "expect-branch", "commit", "confirm-workspace", "stage3-preferences", "lane-intent-preferences",
  "rated-yes-file", "allow-reject-file", "log-dir", "max-passes", "allow-page-hosts", "expect-page-reads",
] as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const DEFAULT_MAX_PASSES = 60;

/**
 * Parameters of a connection URL that settle nothing about the session. Any other one (above all `options`, which can
 * set neon.branch_id and other session settings, and a host override) is refused, so that what the connection reports
 * about itself is the server's word.
 */
const PLAIN_URL_PARAMETERS = new Set(["sslmode", "channel_binding", "connect_timeout", "application_name"]);

export function assertPlainConnectionUrl(url: string, variable: string): void {
  let parameters: string[];
  try {
    parameters = [...new URL(url).searchParams.keys()];
  } catch {
    throw new ProductionRunRefusal(`${variable} is not a valid URL.`);
  }
  const refused = parameters.filter((name) => !PLAIN_URL_PARAMETERS.has(name.toLowerCase()));
  // Only the name of the parameter is printed, never its value.
  if (refused.length) {
    throw new ProductionRunRefusal(`${variable} carries the parameter ${refused[0]!.replace(/[^A-Za-z0-9_.-]/g, "?")}; only ${[...PLAIN_URL_PARAMETERS].join(", ")} are allowed.`);
  }
}

/** The owner's approval of posting-page reads: the hosts and exactly how many jobs will be read. */
export interface PageReadApproval {
  readonly hosts: readonly string[];
  readonly expected: number;
}

export interface RunArguments {
  readonly target: "replay" | "production";
  readonly apply: boolean;
  readonly includeNormalize: boolean;
  readonly commit: string;
  readonly expectedBranchId: string;
  readonly stage3Preferences: string;
  readonly laneIntentPreferences: string;
  readonly ratedYesFile: string;
  readonly allowRejectFile: string | null;
  readonly logDir: string | null;
  readonly maxPasses: number;
  readonly pageReads: PageReadApproval | null;
  readonly database: ResolvedMigrationTarget;
}

export function parseRunArguments(argv: readonly string[], env: Readonly<Record<string, string | undefined>>): RunArguments {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const [, name, inline] = /^--([a-z0-9-]+)(?:=(.*))?$/.exec(argv[index]!) ?? [];
    // The rejected text is not echoed: a mistyped argument could hold a connection string.
    if (!name) throw new ProductionRunRefusal(`Argument ${index + 1} is not a known option.`);
    if (values.has(name) || flags.has(name)) throw new ProductionRunRefusal(`--${name} is given twice.`);
    if ((FLAGS as readonly string[]).includes(name) && inline === undefined) flags.add(name);
    else if ((VALUES as readonly string[]).includes(name)) {
      const next = argv[index + 1];
      const value = inline ?? (next !== undefined && !next.startsWith("--") ? argv[++index] : undefined);
      if (!value?.trim()) throw new ProductionRunRefusal(`--${name} needs a value.`);
      values.set(name, value.trim());
    } else throw new ProductionRunRefusal(`Argument ${index + 1} is not a known option.`);
  }

  const target = values.get("target");
  if (target !== "replay" && target !== "production") {
    throw new ProductionRunRefusal("--target replay|production is required; the command never chooses a database for you.");
  }
  const required = (name: (typeof VALUES)[number], hint: string): string => {
    const value = values.get(name);
    if (!value) throw new ProductionRunRefusal(`--${name}=${hint} is required.`);
    return value;
  };
  const expectedBranchId = required("expect-branch", "<branch id>");
  // Its form is checked by resolveMigrationTarget (replay) and by equality with the known branch (production).
  const commit = required("commit", "<40 character commit id>");
  if (!/^[0-9a-f]{40}$/i.test(commit)) throw new ProductionRunRefusal("--commit must be the full 40 character commit id.");
  const hash = (name: "stage3-preferences" | "lane-intent-preferences"): string => {
    const value = required(name, "<revision hash>").toLowerCase();
    if (!/^[0-9a-f]{12,64}$/.test(value)) throw new ProductionRunRefusal(`--${name} must be at least 12 characters of the revision hash.`);
    return value;
  };
  const apply = flags.has("apply");
  if (apply && flags.has("plan")) throw new ProductionRunRefusal("Give --plan or --apply, not both.");
  const logDir = values.get("log-dir") ?? null;
  if (apply && !logDir) throw new ProductionRunRefusal("--apply needs --log-dir=<private folder>.");
  const maxPasses = values.get("max-passes") ?? String(DEFAULT_MAX_PASSES);
  if (!/^[1-9]\d{0,2}$/.test(maxPasses)) throw new ProductionRunRefusal("--max-passes must be a whole number from 1 to 999.");

  const hostsValue = values.get("allow-page-hosts");
  const expectedValue = values.get("expect-page-reads");
  if ((hostsValue === undefined) !== (expectedValue === undefined)) {
    throw new ProductionRunRefusal("--allow-page-hosts and --expect-page-reads are given together or not at all.");
  }
  let pageReads: PageReadApproval | null = null;
  if (hostsValue !== undefined && expectedValue !== undefined) {
    if (!apply) throw new ProductionRunRefusal("--allow-page-hosts and --expect-page-reads are only valid with --apply.");
    // NORMALIZE_OBSERVATION was not checked for what a mid-task stop leaves behind.
    if (flags.has("include-normalize")) throw new ProductionRunRefusal("--include-normalize must not be combined with --allow-page-hosts.");
    if (!/^[1-9]\d{0,3}$/.test(expectedValue)) throw new ProductionRunRefusal("--expect-page-reads must be a whole number from 1 to 9999.");
    try {
      pageReads = { hosts: validatePageHosts(hostsValue.split(",")), expected: Number(expectedValue) };
    } catch (error) {
      if (error instanceof PageHostListError) throw new ProductionRunRefusal(`--allow-page-hosts: ${error.message}`);
      throw error;
    }
  }

  if (target === "replay") {
    if (flags.has("confirm-production") || values.has("confirm-workspace")) {
      throw new ProductionRunRefusal("--confirm-production and --confirm-workspace belong to --target production.");
    }
    const declared = env.REPLAY_BRANCH_ID?.trim();
    if (declared && declared !== expectedBranchId) {
      throw new ProductionRunRefusal("--expect-branch differs from REPLAY_BRANCH_ID.");
    }
  } else if (expectedBranchId !== KNOWN_PRODUCTION_BRANCH_ID) {
    throw new ProductionRunRefusal("--expect-branch is not the known production branch.");
  }

  // The same target rules as the migration command: no fallback between database variables.
  const migrationArgv = [
    `--target=${target}`,
    ...(flags.has("confirm-production") ? ["--confirm-production"] : []),
    ...(values.has("confirm-workspace") ? [`--confirm-workspace=${values.get("confirm-workspace")}`] : []),
  ];
  let database: ResolvedMigrationTarget;
  try {
    database = resolveMigrationTarget(migrationArgv, target === "replay" ? { ...env, REPLAY_BRANCH_ID: expectedBranchId } : env);
  } catch (error) {
    if (error instanceof MigrationTargetError) throw new ProductionRunRefusal(error.message);
    throw error;
  }
  assertPlainConnectionUrl(database.databaseUrl, target === "replay" ? "REPLAY_DATABASE_URL" : "DATABASE_URL_UNPOOLED");
  // Environment variables and an empty host that redirect the connection, on both targets. The message names the
  // variable or parameter, never a value.
  assertNoConnectionRedirect(
    database.databaseUrl,
    env,
    (message) => new ProductionRunRefusal(message),
    target === "replay" ? "REPLAY_DATABASE_URL" : "DATABASE_URL_UNPOOLED",
  );
  if (target === "replay") {
    try {
      requireReplayDatabaseUrl(database.databaseUrl, env);
    } catch {
      // Redirects were refused above, with their names. What is left is the URL's shape or a production host; this command prints neither it nor the host.
      throw new ProductionRunRefusal("REPLAY_DATABASE_URL is not usable for a replay target (not a postgres URL or a known production host).");
    }
  }

  return {
    target,
    apply,
    includeNormalize: flags.has("include-normalize"),
    commit: commit.toLowerCase(),
    expectedBranchId,
    stage3Preferences: hash("stage3-preferences"),
    laneIntentPreferences: hash("lane-intent-preferences"),
    ratedYesFile: path.resolve(required("rated-yes-file", "<private file>")),
    allowRejectFile: values.has("allow-reject-file") ? path.resolve(values.get("allow-reject-file")!) : null,
    logDir: logDir ? path.resolve(logDir) : null,
    maxPasses: Number(maxPasses),
    pageReads,
    database,
  };
}

const hostList = (hosts: Iterable<string>): string => [...hosts].sort().join(", ") || "none";

/**
 * The owner's approval against what the run would read: the count equals the number of page-read jobs and the hosts
 * equal EXACTLY the hosts of their links (none extra, none missing). The text names counts and hosts only.
 */
export function assertPageReadApproval(approval: PageReadApproval, hostCounts: Readonly<Record<string, number>>): void {
  const total = Object.values(hostCounts).reduce((sum, count) => sum + count, 0);
  if (approval.expected !== total) {
    throw new ProductionRunRefusal(`--expect-page-reads=${approval.expected} but ${total} job(s) would ask for a posting page (hosts: ${Object.entries(hostCounts).map(([host, count]) => `${host}=${count}`).join(", ") || "none"}).`);
  }
  const listed = new Set(approval.hosts);
  const extra = approval.hosts.filter((host) => !(host in hostCounts));
  const missing = Object.keys(hostCounts).filter((host) => !listed.has(host));
  if (extra.length || missing.length) {
    throw new ProductionRunRefusal(`--allow-page-hosts must equal the hosts of the page-read jobs: extra [${hostList(extra)}], missing [${hostList(missing)}].`);
  }
}

/**
 * Job ids from a private file: a JSON array, a JSON object with a "yes" or "ids" array (the rating export), or one id
 * per line with # comments. Anything that is not an id refuses the run; the content is never printed.
 */
export function readIdList(file: string, label: string): string[] {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "").trim();
  } catch {
    throw new ProductionRunRefusal(`The ${label} file cannot be read.`);
  }
  let entries: unknown;
  if (text.startsWith("[") || text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text) as { yes?: unknown; ids?: unknown } | unknown[];
      entries = Array.isArray(parsed) ? parsed : parsed.yes ?? parsed.ids;
    } catch {
      throw new ProductionRunRefusal(`The ${label} file is not valid JSON.`);
    }
  } else {
    entries = text.split(/\r?\n/).map((line) => line.replace(/#.*$/, "").trim()).filter(Boolean);
  }
  if (!Array.isArray(entries) || !entries.every((entry) => typeof entry === "string" && UUID.test(entry))) {
    throw new ProductionRunRefusal(`The ${label} file must hold job ids only.`);
  }
  return [...new Set((entries as string[]).map((entry) => entry.toLowerCase()))];
}
