/**
 * The production run: one re-score of an explicitly named database with the owner's computer as the worker, as
 * rehearsed on 29 November 2026. Plan (the default) runs the preflight only and writes nothing. Apply runs worker passes
 * until the queue is drained, checking the checkout, the database branch and the stop rules around every pass.
 * Prints and reports counts and ids only; never a database host, a key, a title or an employer.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  assertExpectedIdentity,
  directReplayUrl,
  safeErrorText,
  type ConnectedIdentity,
} from "../../db/migrationTarget.js";
import { pgConnectionConfig } from "../../db/pgSsl.js";
import {
  NO_PROGRESS_YET,
  onlyWaitsLeft,
  passProgress,
  stopReasons,
  workerStopReasons,
  type RescoreState,
} from "../../modules/decision/index.js";
import { withReadOnlySession } from "../../platform/persistence/index.js";
import { selectDatabaseTime, type DecisionQueryable } from "../../platform/persistence/decision/index.js";
import { requireApprovedReplayTarget } from "../../reporting/replayGuard.js";
import { GATE_VERSION } from "../../contracts/version.js";
import { assertPageReadApproval, parseRunArguments, readIdList, type PageReadApproval, type RunArguments } from "./arguments.js";
import { assertCheckoutAtCommit, assertNoEnvFiles, assertPrivateFolder, CHECKOUT_ROOT, ProductionRunRefusal } from "./checkout.js";
import {
  countRatedYesFound,
  migrationFailures,
  pageReadHostCounts,
  readGatePageReads,
  readJobsDueForGateVersionRefresh,
  readSeedableObservations,
  seedableObservationsLine,
  readLowAttemptTasks,
  readDatabaseNow,
  readRunStageWaitsSince,
  readOpenGateTasks,
  readRunningEmbeddingBatches,
  readPageReadOutcomes,
  readRunningGateTasks,
  readPreflight,
  readStateSnapshot,
  readWorkspace,
  type StateSnapshot,
} from "./databaseReads.js";
import { PAGE_REQUESTS_PER_READ } from "./networkGuardRules.js";
import { attemptsLeft, attributeFailedRead, gateTaskLines, lowAttemptTaskLines, tasksTooLowForAStop, unapprovableLines, ATTEMPTS_LEFT_NEEDED_FOR_A_STOP, pageReadJobs, parsePageReadFailure, parsePageRequestEvents, type PageReadFailure, type PageRequestEvent } from "./pageReadReport.js";
import { applyProcessSettings, taskTypesFor, workerEnvironment } from "./settings.js";

export interface RunDependencies {
  readonly log?: (line: string) => void;
  readonly root?: string;
  readonly cwd?: string;
  /** The commit and clean-tree check; the default asks git. */
  readonly inspectCheckout?: (root: string, commit: string) => void;
  /** Replaces the replay-branch guard, so that a test can run on its own database. */
  readonly approveReplayTarget?: (url: string, identity: ConnectedIdentity, branch: string) => void;
  /** The direct endpoint of a replay URL; the default removes "pooler" from the host. A test names a second local URL. */
  readonly directReplayUrl?: (url: string) => string;
  /** The identity read of the checks before and after each pass. */
  readonly readIdentity?: (url: string) => Promise<ConnectedIdentity>;
  /** Modules loaded in the worker BEFORE the network guard: a test's stub provider. The command line cannot set this. */
  readonly workerPreloads?: readonly string[];
  readonly passTimeoutMs?: number;
  /** Runs after a worker pass and before its checks (tests). */
  readonly afterWorker?: (pass: number) => Promise<void>;
}

/** What is left of the whole run's page requests (expected x 6, one read plus five hops each) after `made` requests. */
const pageAllowance = (approval: PageReadApproval, made: number): number => approval.expected * PAGE_REQUESTS_PER_READ - made;

const PASS_TIMEOUT_MS = 25 * 60_000;
const SUMMARY_MARK = "Pipeline task worker summary:";
const LOCK_HELD_MARK = "Another pipeline worker is already running";
const PLACEHOLDER_KEY = "MY_GEMINI_API_KEY";

interface Connection {
  readonly url: string;
  readonly directUrl: string;
}

async function connectedIdentity(url: string): Promise<ConnectedIdentity> {
  return withReadOnlySession(pgConnectionConfig(url), () => undefined, async (db) => {
    const { rows } = await db.query("SELECT current_database() AS d, current_setting('neon.branch_id', TRUE) AS b");
    return { databaseName: rows[0]?.d ?? null, branchId: rows[0]?.b ?? null };
  });
}

function approveIdentity(args: RunArguments, url: string, identity: ConnectedIdentity, dependencies: RunDependencies): void {
  try {
    assertExpectedIdentity(identity, args.database);
    if (args.target === "replay") {
      (dependencies.approveReplayTarget ?? requireApprovedReplayTarget)(url, identity, args.expectedBranchId);
    }
  } catch {
    // The guards' own messages can name the host.
    throw new ProductionRunRefusal(`The connected database is not the ${args.target} branch given with --expect-branch.`);
  }
}

/** Both connections the worker uses must report the expected branch. */
async function checkBranch(args: RunArguments, connection: Connection, dependencies: RunDependencies): Promise<void> {
  for (const url of [...new Set([connection.url, connection.directUrl])]) {
    let identity: ConnectedIdentity;
    try {
      identity = await (dependencies.readIdentity ?? connectedIdentity)(url);
    } catch {
      throw new ProductionRunRefusal("The database identity cannot be read; refusing.");
    }
    approveIdentity(args, url, identity, dependencies);
  }
}

/** One read-only transaction on the direct connection, refused unless it is on the expected branch. */
function read<T>(
  args: RunArguments,
  connection: Connection,
  dependencies: RunDependencies,
  work: (db: DecisionQueryable) => Promise<T>,
): Promise<T> {
  return withReadOnlySession(
    pgConnectionConfig(connection.directUrl),
    (identity) => approveIdentity(args, connection.directUrl, identity, dependencies),
    work,
  );
}

interface WorkerResult {
  readonly exitCode: number | null;
  readonly log: string;
}

function runWorker(root: string, env: Record<string, string>, preloads: readonly string[], timeoutMs: number): Promise<WorkerResult> {
  const guard = pathToFileURL(path.join(CHECKOUT_ROOT, "src", "app", "productionRun", "networkGuard.ts")).href;
  const argv = ["--import", "tsx", ...[...preloads, guard].flatMap((module) => ["--import", module]), "scripts/process_pipeline_tasks.ts"];
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const child = spawn(process.execPath, argv, { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ exitCode: null, log: "the worker could not be started\n" });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: timedOut ? null : code, log: Buffer.concat(chunks).toString("utf8") });
    });
  });
}

/** Removes connection strings, hosts and the key from worker output before it is written. */
export function redactor(secrets: readonly string[]): (text: string) => string {
  const hide = [...new Set(secrets.flatMap((secret) => {
    try {
      const url = new URL(secret);
      return url.protocol.startsWith("postgres") ? [secret, url.hostname, decodeURIComponent(url.password), url.password] : [secret];
    } catch {
      return [secret];
    }
  }))].filter((secret) => secret.length > 3).sort((a, b) => b.length - a.length);
  return (text) => {
    let result = text;
    for (const secret of hide) result = result.split(secret).join("<hidden>");
    return result.replace(/postgres(ql)?:\/\/\S+/g, "<url>");
  };
}

const writeJson = (file: string, value: unknown): void => {
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(`${file}.tmp`, file);
};

/** What the stop rules compare with, kept in the log folder so that a resumed run compares with the same start. */
interface Baseline {
  readonly target: string;
  readonly branch: string;
  readonly workspaceId: string;
  readonly commit: string;
  readonly state: RescoreState;
  /** Not part of the compared state: what the checks left out on purpose when the run started. */
  readonly reportedNotCounted?: Readonly<Record<string, Readonly<Record<string, number>>>>;
}

interface LastState {
  readonly pass: number;
  readonly state: RescoreState;
}

function readStored<T>(file: string): T | null {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    throw new ProductionRunRefusal(`${path.basename(file)} in the log folder cannot be read; use another --log-dir.`);
  }
}

const countsLine = (state: RescoreState): string =>
  `stale=${JSON.stringify(state.staleByStage)} waiting=${JSON.stringify(state.waitingByState)} pending=${JSON.stringify(state.pending)}`;

const nonZero = (zero: Readonly<Record<string, number>>): Record<string, number> =>
  Object.fromEntries(Object.entries(zero).filter(([, total]) => total > 0));

interface Prepared {
  readonly args: RunArguments;
  readonly connection: Connection;
  readonly ratedYesIds: readonly string[];
  readonly allowedRejects: ReadonlySet<string>;
  readonly providerKey: string;
}

function prepare(argv: readonly string[], env: Readonly<Record<string, string | undefined>>, root: string, dependencies: RunDependencies): Prepared {
  assertNoEnvFiles(root, dependencies.cwd ?? process.cwd());
  const args = parseRunArguments(argv, env);
  (dependencies.inspectCheckout ?? assertCheckoutAtCommit)(root, args.commit);
  const ratedYesIds = readIdList(args.ratedYesFile, "rated-yes");
  const allowedRejects = new Set(args.allowRejectFile ? readIdList(args.allowRejectFile, "allowed-reject") : []);
  if (args.logDir) assertPrivateFolder(root, args.logDir);
  const providerKey = env.GEMINI_API_KEY?.trim() ?? "";
  if (args.apply && (!providerKey || providerKey === PLACEHOLDER_KEY)) {
    throw new ProductionRunRefusal("--apply needs GEMINI_API_KEY in the environment (the command reads no file for it).");
  }
  const url = args.database.databaseUrl;
  const connection = { url, directUrl: args.target === "replay" ? (dependencies.directReplayUrl ?? directReplayUrl)(url) : url };
  return { args, connection, ratedYesIds, allowedRejects, providerKey };
}

async function execute(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  dependencies: RunDependencies,
): Promise<0 | 1 | 2> {
  const log = dependencies.log ?? console.log;
  const root = dependencies.root ?? CHECKOUT_ROOT;
  const prepared = prepare(argv, env, root, dependencies);
  const { args, connection, ratedYesIds, allowedRejects } = prepared;
  const taskTypes = taskTypesFor(args.includeNormalize);

  await checkBranch(args, connection, dependencies);

  // Preflight and the starting state, in one read-only transaction.
  const start = await read(args, connection, dependencies, async (db) => {
    const context = await readWorkspace(db);
    if (args.target === "production" && context.workspaceId.toLowerCase() !== args.database.confirmWorkspaceId!.toLowerCase()) {
      throw new ProductionRunRefusal("--confirm-workspace is not the workspace of this database.");
    }
    const migrations = await migrationFailures(db);
    // Later reads rely on the checkout's own tables and views.
    if (migrations.length) return { failures: migrations, context, snapshot: null, seedable: null };
    const preflight = await readPreflight(db, context, { stage3: args.stage3Preferences, laneIntent: args.laneIntentPreferences });
    const attemptsSince = await selectDatabaseTime(db);
    const snapshot = await readStateSnapshot(db, context.workspaceId, { ratedYesIds, attemptsSince });
    const pageReads = await readGatePageReads(db, context);
    const seedable = await readSeedableObservations(db, context.workspaceId);
    const versionDue = await readJobsDueForGateVersionRefresh(db, context.workspaceId);
    const ratedFound = await countRatedYesFound(db, context.workspaceId, ratedYesIds);
    const gateTasks = await readOpenGateTasks(db, context.workspaceId, pageReads.all);
    // Only when a page read is planned: every open task of the run's stages that a stop could leave with too few attempts.
    const gateJobs = new Set(pageReads.all);
    const lowTasks = pageReads.all.length
      ? (await readLowAttemptTasks(db, context.workspaceId, taskTypes, ATTEMPTS_LEFT_NEEDED_FOR_A_STOP))
          .filter((task) => !(task.task_type === "APPLY_HARD_GATES" && task.canonical_job_id !== null && gateJobs.has(task.canonical_job_id)))
      : [];
    const runningBatches = await readRunningEmbeddingBatches(db, context.workspaceId);
    return { failures: preflight.failures, context, snapshot, attemptsSince, pageReads, seedable, versionDue, ratedFound, facts: preflight.facts, gateTasks, lowTasks, runningBatches };
  });

  log(`mode=${args.apply ? "APPLY" : "PLAN"} target=${args.target} commit=${args.commit} stages=${taskTypes.join(",")}`);
  if (start.snapshot) {
    const { state, leftBehind } = start.snapshot;
    log(`profile facts used by the matcher=${start.facts.matcherFacts} embedded=${start.facts.embedded}`);
    log(`rated-yes ids=${ratedYesIds.length} found=${start.ratedFound} allowed to be newly rejected=${allowedRejects.size}`);
    log(countsLine(state));
    log(seedableObservationsLine(start.seedable!, args.includeNormalize));
    log(`live jobs due for the gate version refresh (gate version older than ${GATE_VERSION}, complete posting)=${start.versionDue}`);
    log(`zero checks not zero=${JSON.stringify(nonZero(state.zero))}`);
    log(`reported, not counted (never a stop)=${JSON.stringify(start.snapshot.reportedNotCounted)}`);
    log(`dead letters=${state.deadLetterIds.length} processing errors=${state.processingError} saved or rated-yes already rejected=${state.protectedRejected.length}`);
    log(`passing the gate with no match or decision and no open task=${leftBehind.length}`);
    const { all, due } = start.pageReads;
    log(`jobs whose gate run would ask for a posting page=${all.length}, of them due to be gated=${due.length}`);
    if (all.length && !args.pageReads) log(`  no --allow-page-hosts: no page is requested; these jobs go to needs-verification (work mode unknown, page not read); first ids: ${(due.length ? due : all).slice(0, 10).join(",")}`);
    else if (all.length) log(`  the page is requested only for the approved hosts; first ids: ${(due.length ? due : all).slice(0, 10).join(",")}`);
    if (start.pageReads.notReadIds.length) {
      log(`needs verification because their page was not read: ${start.pageReads.notReadIds.length} (${Object.entries(start.pageReads.notReadHostCounts).map(([host, n]) => `${host}=${n}`).join(", ")}); not read by this run`);
    }
    const hostCounts = pageReadHostCounts(start.pageReads);
    // Hosts only, and only in the plan: the owner copies them into --allow-page-hosts, with the count into --expect-page-reads.
    // Ids and counts only. Not printed by an apply without the approval arguments, which is unchanged.
    if (all.length && (!args.apply || args.pageReads)) {
      for (const line of gateTaskLines(all, start.gateTasks)) log(line);
      for (const line of lowAttemptTaskLines(start.lowTasks)) log(line);
      for (const line of unapprovableLines(start.pageReads.unapprovable)) log(line);
    }
    if (all.length && !args.apply) {
      log(`  hosts of those jobs (for --allow-page-hosts=<hosts> --expect-page-reads=${all.length}): ${Object.entries(hostCounts).map(([host, count]) => `${host}=${count}`).join(", ")}`);
    }
  }
  if (start.failures.length) {
    for (const failure of start.failures) log(`PREFLIGHT FAILED: ${failure}`);
    log("REFUSED: preflight failed; nothing was written.");
    return 2;
  }
  // The owner's approval is checked before any worker starts, against the same read as the plan.
  if (args.apply && args.pageReads) {
    const unapprovable = Object.entries(start.pageReads!.unapprovable);
    if (unapprovable.length) {
      throw new ProductionRunRefusal(
        `${unapprovable.length} page-read job(s) have a link that --allow-page-hosts cannot approve (${unapprovable.map(([id, reason]) => `${id}: ${reason}`).join("; ")}); the guard allows https on a plain host name at the default port only.`);
    }
    assertPageReadApproval(args.pageReads, pageReadHostCounts(start.pageReads!));
    // A stop leaves the gate task RUNNING; its re-claim uses one more attempt. Refuse if that could end in a dead letter.
    // Only the gate tasks of the page-read jobs refuse; every other low-attempt task is a warning in the plan and the preamble.
    const low = tasksTooLowForAStop(start.gateTasks!);
    if (low.length) {
      throw new ProductionRunRefusal(
        `${low.length} open gate task(s) of the page-read jobs have fewer than ${ATTEMPTS_LEFT_NEEDED_FOR_A_STOP} attempts left (a stop uses one, its re-claim another, and a failed attempt at max_attempts dead-letters): ${low.map((task) => `${task.task_id} (job ${task.canonical_job_id}, ${attemptsLeft(task)} left)`).join(", ")}.`);
    }
  }
  log("preflight passed");
  if (args.apply && args.pageReads) log(`page reads approved: hosts=${args.pageReads.hosts.join(",")} jobs=${args.pageReads.expected}`);
  if (!args.apply) {
    log("PLAN only: nothing was written. Add --apply and --log-dir=<private folder> to run.");
    return 0;
  }
  const pageReadPlan = args.pageReads ? { approval: args.pageReads, jobIds: [...start.pageReads!.all], hostById: start.pageReads!.hostById, versionIds: start.pageReads!.all.map((id) => start.pageReads!.versionById[id]!) } : null;
  return apply(prepared, env, start.context.workspaceId, start.snapshot!, start.attemptsSince!, root, dependencies, pageReadPlan, new Set(start.runningBatches!.map((batch) => batch.batch_id)));
}

async function apply(
  prepared: Prepared,
  env: Readonly<Record<string, string | undefined>>,
  workspaceId: string,
  current: StateSnapshot,
  attemptsSince: string,
  root: string,
  dependencies: RunDependencies,
  pageReadPlan: { readonly approval: PageReadApproval; readonly jobIds: readonly string[]; readonly hostById: Readonly<Record<string, string>>; readonly versionIds: readonly string[] } | null,
  startingBatchIds: ReadonlySet<string>,
): Promise<0 | 1> {
  const { args, connection, ratedYesIds, allowedRejects, providerKey } = prepared;
  const log = dependencies.log ?? console.log;
  const logDir = args.logDir!;
  fs.mkdirSync(logDir, { recursive: true });
  const file = (name: string) => path.join(logDir, name);
  const binding = { target: args.target, branch: args.expectedBranchId, workspaceId, commit: args.commit };

  const stored = readStored<Baseline>(file("baseline.json"));
  if (stored && Object.entries(binding).some(([key, value]) => stored[key as keyof typeof binding] !== value)) {
    throw new ProductionRunRefusal("This log folder belongs to a run of another target, branch, workspace or commit; use another --log-dir.");
  }
  const baseline: Baseline = stored ?? { ...binding, state: current.state, reportedNotCounted: current.reportedNotCounted };
  if (!stored) writeJson(file("baseline.json"), baseline);
  const last = readStored<LastState>(file("last_state.json"));
  const taskTypes = taskTypesFor(args.includeNormalize);
  const redact = redactor([connection.url, connection.directUrl, providerKey]);

  let snapshot = current;
  let previous = last?.state ?? baseline.state;
  let passNumber = last?.pass ?? 0;
  let progress = NO_PROGRESS_YET;
  let outcome: "DRAINED" | "STOPPED" | "STOP_FILE" | "MAX_PASSES" = "MAX_PASSES";
  let reasons: string[] = [];
  let passes = 0;
  const pageRequests: Record<string, number> = {};
  const pageEvents: PageRequestEvent[] = [];
  let pageFailure: PageReadFailure | null = null;
  // The page-read pass: page hosts are allowed only while this is true (see workerEnvironment's scope). It ends when a scoped pass claims nothing.
  let pageScoped = pageReadPlan !== null;
  // The database clock before the current pass: the tasks it left waiting are the ones changed since.
  let passSince: string | null = null;
  // Set when the run ends drained with only content waits left (owner, 6 Dec): those jobs wait on content, not on the run.
  let waitingOnContent: { readonly jobs: number; readonly tasks: number } | null = null;
  const started = Date.now();
  log(stored ? `resuming after pass ${passNumber}: compared with the state before the first pass` : "starting; the state now is the baseline");

  // A run that is resumed (or whose state changed since) stops before any write if a rule already holds.
  const before = stopReasons(baseline.state, previous, current.state, allowedRejects);
  if (before.length) {
    outcome = "STOPPED";
    reasons = before.map((reason) => `before any pass: ${reason}`);
  }

  while (!reasons.length && passes < args.maxPasses) {
    if (fs.existsSync(file("STOP"))) {
      outcome = "STOP_FILE";
      break;
    }
    try {
      assertNoEnvFiles(root, dependencies.cwd ?? process.cwd());
      (dependencies.inspectCheckout ?? assertCheckoutAtCommit)(root, args.commit);
      await checkBranch(args, connection, dependencies);
      passSince = await read(args, connection, dependencies, (db) => readDatabaseNow(db));
    } catch (error) {
      outcome = "STOPPED";
      reasons = [`before pass ${passNumber + 1}: ${safeRefusal(error)}`];
      break;
    }
    passNumber += 1;
    passes += 1;
    if (pageScoped && pageReadPlan && pageAllowance(pageReadPlan.approval, pageEvents.length) <= 0) pageScoped = false;
    const scopedPass = pageScoped;
    const passStarted = Date.now();
    const worker = await runWorker(
      root,
      workerEnvironment({
        callerEnv: env,
        databaseUrl: connection.url,
        directDatabaseUrl: connection.directUrl,
        providerKey,
        includeNormalize: args.includeNormalize,
        deadLetterReportFile: file("dead_letter_health.json"),
        reconciliationReportFile: file("task_reconciliation.json"),
        // Page hosts only in the page-read pass, which is scoped to the page-read jobs' versions and runs one task at a time. The
        // allowance is for the whole run: what earlier passes already asked is taken off.
        pageReads: scopedPass && pageReadPlan
          ? { hosts: pageReadPlan.approval.hosts, requestCap: pageAllowance(pageReadPlan.approval, pageEvents.length) }
          : undefined,
        scope: scopedPass && pageReadPlan ? { jobVersionIds: pageReadPlan.versionIds } : undefined,
      }),
      dependencies.workerPreloads ?? [],
      dependencies.passTimeoutMs ?? PASS_TIMEOUT_MS,
    );
    const workerLog = redact(worker.log);
    // Raw worker output may name jobs: it stays in the private folder and is never printed.
    fs.writeFileSync(file(`pass_${passNumber}.log`), workerLog, "utf8");
    for (const event of parsePageRequestEvents(workerLog)) {
      pageEvents.push(event);
      pageRequests[event.host] = (pageRequests[event.host] ?? 0) + 1;
    }
    const summaryAt = workerLog.indexOf(SUMMARY_MARK);
    const count = (key: string) => Number(summaryAt < 0 ? NaN : workerLog.slice(summaryAt).match(new RegExp(`"${key}": (\\d+)`))?.[1] ?? NaN);
    const claimed = count("claimed");
    const rules = [...new Set(workerLog.match(/\[rule=[A-Za-z0-9_]+\]/g) ?? [])].join(" ");
    log(`PASS ${passNumber} exit=${worker.exitCode ?? "ended"} claimed=${claimed} completed=${count("completed")} failed=${count("failed")} deadLettered=${count("deadLettered")} seconds=${Math.round((Date.now() - passStarted) / 1000)} ${rules}`);

    const workerReasons = workerStopReasons({ exitCode: worker.exitCode, summaryPrinted: summaryAt >= 0 });
    const failedRead = parsePageReadFailure(workerLog);
    const blockedHost = workerLog.match(/^NETWORK BLOCKED host=(\S+)/m)?.[1];
    if (pageReadPlan && !scopedPass && !failedRead && worker.exitCode === 97 && blockedHost) {
      // The worker had no page host: a page read in a pass after the page-read pass.
      const blocked = workerReasons.findIndex((reason) => reason.startsWith("a request other than the embedding request"));
      if (blocked >= 0) workerReasons.splice(blocked, 1);
      workerReasons.unshift(`STOPPED: page read outside the page-read pass (host ${blockedHost}; page hosts are allowed only in the first, scoped pass)`);
    }
    if (failedRead) {
      // A page read that failed ended the worker before the reader could store anything: its own stop reason, not the generic block.
      pageFailure = failedRead;
      const blocked = workerReasons.findIndex((reason) => reason.startsWith("a request other than the embedding request"));
      if (blocked >= 0) workerReasons.splice(blocked, 1);
      workerReasons.unshift(failedRead.reason === "request cap exceeded"
        ? `STOPPED: page-request allowance used up (host ${failedRead.host}; the approved ${pageReadPlan ? pageReadPlan.approval.expected * PAGE_REQUESTS_PER_READ : 0} requests for the whole run are spent)`
        : `STOPPED: page read failed (host ${failedRead.host}, ${failedRead.reason})`);
    }
    if (workerLog.includes(LOCK_HELD_MARK)) workerReasons.push("another pipeline worker holds the lock (is a scheduled run active?)");
    try {
      await dependencies.afterWorker?.(passNumber);
      await checkBranch(args, connection, dependencies);
      snapshot = await read(args, connection, dependencies, (db) => readStateSnapshot(db, workspaceId, { ratedYesIds, attemptsSince }));
    } catch (error) {
      outcome = "STOPPED";
      reasons = [`after pass ${passNumber}: the state could not be read (${safeRefusal(error)})`, ...workerReasons];
      break;
    }
    log(`  ${countsLine(snapshot.state)}`);
    reasons = [...stopReasons(baseline.state, previous, snapshot.state, allowedRejects), ...workerReasons];
    // A pass that stopped the run is not the new point of comparison: a resume must meet the same rule again.
    if (reasons.length) {
      outcome = "STOPPED";
      break;
    }
    previous = snapshot.state;
    writeJson(file("last_state.json"), { pass: passNumber, state: snapshot.state } satisfies LastState);
    if (scopedPass) {
      // The scoped queue of the page-read jobs is drained when a scoped pass claims nothing; its counts say nothing about the whole queue.
      if (!(claimed > 0)) pageScoped = false;
      continue;
    }
    const next = passProgress(progress, snapshot.state, claimed, taskTypes);
    progress = next.progress;
    if (next.verdict === "DRAINED") {
      outcome = "DRAINED";
      break;
    }
    const work = { claimed, completed: count("completed"), failed: count("failed"), deadLettered: count("deadLettered"), blocked: count("blocked") };
    if (passSince && onlyWaitsLeft(progress, snapshot.state, work, taskTypes)) {
      const since = passSince;
      let waits: Awaited<ReturnType<typeof readRunStageWaitsSince>>;
      try {
        waits = await read(args, connection, dependencies, (db) => readRunStageWaitsSince(db, workspaceId, taskTypes, since));
      } catch (error) {
        outcome = "STOPPED";
        reasons = [`after pass ${passNumber}: the waiting tasks could not be read (${safeRefusal(error)})`];
        break;
      }
      // Drained only when every task the pass left waiting waits for job content; any other wait keeps the no-progress stop.
      if (waits.length && waits.every((wait) => wait.waits_on === "JOB_CONTENT")) {
        waitingOnContent = { jobs: waits.reduce((sum, wait) => sum + wait.jobs, 0), tasks: waits.reduce((sum, wait) => sum + wait.tasks, 0) };
        log(`  drained; ${waitingOnContent.jobs} jobs waiting on content (${waitingOnContent.tasks} tasks woken and waiting again)`);
        outcome = "DRAINED";
        break;
      }
    }
    if (next.verdict === "UNCHANGED") {
      outcome = "STOPPED";
      reasons = [`counts unchanged for 3 passes while claiming ${claimed}`];
    }
  }

  const batchesLeftRunning = outcome === "STOPPED" ? await runningBatchesReport(prepared, workspaceId, dependencies, startingBatchIds) : null;
  const pageReadFailure = pageFailure ? await pageFailureReport(prepared, workspaceId, dependencies, pageFailure, pageEvents, pageReadPlan) : null;
  const pageReads = pageReadPlan ? await pageReadsReport(prepared, workspaceId, dependencies, pageReadPlan, pageRequests, pageEvents) : null;
  const { state } = snapshot;
  const baseRejected = new Set(baseline.state.protectedRejected);
  const baseDead = new Set(baseline.state.deadLetterIds);
  const report = {
    outcome,
    reasons,
    passes_this_invocation: passes,
    last_pass: passNumber,
    minutes: Math.round((Date.now() - started) / 60_000),
    stale_by_stage: state.staleByStage,
    waiting_by_state: state.waitingByState,
    open_tasks_by_type: state.pending,
    zero_before: baseline.state.zero,
    zero_after: state.zero,
    zero_sample_ids: snapshot.zeroSamples,
    reported_not_counted_before: baseline.reportedNotCounted ?? null,
    reported_not_counted_after: snapshot.reportedNotCounted,
    left_behind: { count: snapshot.leftBehind.length, ids: snapshot.leftBehind },
    saved_or_yes_newly_rejected_ids: state.protectedRejected.filter((id) => !baseRejected.has(id)),
    new_dead_letter_ids: state.deadLetterIds.filter((id) => !baseDead.has(id)),
    page_reads: pageReads,
    page_read_failure: pageReadFailure,
    embedding_batches_left_running: batchesLeftRunning,
    waiting_on_content: waitingOnContent,
  };
  const reportName = `result_${new Date(started).toISOString().replace(/[:.]/g, "-")}.json`;
  writeJson(file(reportName), report);
  log(JSON.stringify(report, null, 2));
  if (batchesLeftRunning?.batches.length) {
    log(`embedding batches left RUNNING by the stop: ${batchesLeftRunning.batches.map((batch) => `${batch.batch_id} (${batch.pending_items} pending)`).join(", ")}; inputs are redone on the next run`);
  }
  if (pageReadFailure) {
    log(`PAGE READ FAILED: host ${pageReadFailure.host}, reason: ${pageReadFailure.reason}; ${pageReadFailure.attribution}; job ids: ${pageReadFailure.job_ids.join(",") || "none"}`);
    log("  nothing was stored for it: its gate task is left RUNNING and can be claimed again after its lease expires; running again repeats the page read and needs a fresh --allow-page-hosts approval.");
  }
  if (pageReads) {
    log(`page reads: approved hosts=${pageReads.allowed_hosts.join(",")} expected=${pageReads.expected} requests=${JSON.stringify(pageReads.requests_by_host)}`);
    if (pageReads.jobs) for (const job of pageReads.jobs) log(`  ${job.id} host=${job.host} verdict=${job.verdict} requests=[${job.request_outcomes.join("; ")}] (${job.attribution}) enrichment=${job.enrichment_status ?? "none"} source=${job.enrichment_source_type ?? "none"} current gate result=${job.has_current_gate_result}`);
    else log(`  the stored results could not be read: ${pageReads.read_error}`);
  }
  log(`report: ${reportName} in the log folder`);
  if (outcome === "STOP_FILE") log("Paused. Delete the STOP file and run the same command to continue.");
  return outcome === "DRAINED" ? 0 : 1;
}

/**
 * The page_reads section of the report: what the owner approved, the requests the guard counted (from the pass logs, host
 * only), and, read again read-only, what the work-mode reader stored for each approved job. Ids and statuses, no link.
 * A stored status other than ENRICHED (FAILED, GENUINELY_UNKNOWN, an assumed fallback) shows a read that did not give a work mode.
 */
async function pageReadsReport(
  prepared: Prepared,
  workspaceId: string,
  dependencies: RunDependencies,
  plan: { readonly approval: PageReadApproval; readonly jobIds: readonly string[]; readonly hostById: Readonly<Record<string, string>> },
  requests: Readonly<Record<string, number>>,
  events: readonly PageRequestEvent[],
) {
  const base = {
    allowed_hosts: [...plan.approval.hosts],
    expected: plan.approval.expected,
    requests_by_host: Object.fromEntries(Object.entries(requests).sort(([a], [b]) => a.localeCompare(b))),
    request_outcomes: events.map((event) => `${event.host} n=${event.n} ${event.outcome}`),
  };
  try {
    const rows = await read(prepared.args, prepared.connection, dependencies, (db) => readPageReadOutcomes(db, workspaceId, plan.jobIds));
    const byId = new Map(rows.map((row) => [row.canonical_job_id, row]));
    const jobs = pageReadJobs(plan.jobIds.map((id) => ({
      id,
      host: plan.hostById[id]!,
      enrichment_status: byId.get(id)?.enrichment_status ?? null,
      enrichment_source_type: byId.get(id)?.enrichment_source_type ?? null,
      has_current_gate_result: byId.get(id)?.has_current_gate_result ?? false,
    })), events);
    return { ...base, jobs, read_error: null as string | null };
  } catch (error) {
    return { ...base, jobs: null, read_error: safeRefusal(error) as string | null };
  }
}

/** After a stop: embedding batches in RUNNING that were not there at the start, with their PENDING items (read only). */
async function runningBatchesReport(prepared: Prepared, workspaceId: string, dependencies: RunDependencies, before: ReadonlySet<string>) {
  const note = "left by the stop; inputs are redone on the next run";
  try {
    const rows = await read(prepared.args, prepared.connection, dependencies, (db) => readRunningEmbeddingBatches(db, workspaceId));
    const fresh = rows.filter((row) => !before.has(row.batch_id));
    return { note, batches: fresh.map((row) => ({ batch_id: row.batch_id, pending_items: row.pending_items })), running_before_the_run_not_counted: rows.length - fresh.length, read_error: null as string | null };
  } catch (error) {
    return { note, batches: [] as Array<{ batch_id: string; pending_items: number }>, running_before_the_run_not_counted: 0, read_error: safeRefusal(error) as string | null };
  }
}

/** The failed page read: host and reason class from the guard, the job from the RUNNING gate task(s) read after the worker stopped. */
async function pageFailureReport(
  prepared: Prepared,
  workspaceId: string,
  dependencies: RunDependencies,
  failure: PageReadFailure,
  events: readonly PageRequestEvent[],
  plan: { readonly jobIds: readonly string[]; readonly hostById: Readonly<Record<string, string>> } | null,
) {
  const last = events.at(-1);
  const base = { host: failure.host, reason: failure.reason, last_page_read_line: last ? `host=${last.host} n=${last.n} outcome=${last.outcome}` : null };
  try {
    const tasks = await read(prepared.args, prepared.connection, dependencies, (db) => readRunningGateTasks(db, workspaceId));
    return { ...base, ...attributeFailedRead(tasks, plan ? { jobIds: plan.jobIds, hostById: plan.hostById, host: failure.host } : undefined) };
  } catch (error) {
    return { ...base, attribution: `the running gate tasks could not be read (${safeRefusal(error)})`, job_ids: [] as string[], tasks: [] as ReturnType<typeof attributeFailedRead>["tasks"], other_running_gate_tasks_not_listed: 0 };
  }
}

const safeRefusal = (error: unknown): string => (error instanceof ProductionRunRefusal ? error.message : safeErrorText(error));

/** Exit code 0: planned or drained; 1: stopped, paused or out of passes; 2: refused before the first pass. */
export async function runProductionRun(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  dependencies: RunDependencies = {},
): Promise<0 | 1 | 2> {
  const callerEnv = { ...env };
  const restore = applyProcessSettings(process.env);
  try {
    return await execute(argv, callerEnv, dependencies);
  } catch (error) {
    (dependencies.log ?? console.log)(`REFUSED: ${safeRefusal(error)}`);
    return 2;
  } finally {
    restore();
  }
}
