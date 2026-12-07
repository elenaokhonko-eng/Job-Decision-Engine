import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { executeRegateCommand } from "../../../scripts/regate_job_ids.js";
import { KNOWN_PRODUCTION_BRANCH_ID } from "../../db/migrationTarget.js";
import { isLocalPostgresConnectionString } from "../../db/pgSsl.js";
import { STAGE1_3_STAGING_IDENTITY_EXPECTATIONS } from "../../db/stagingDatabaseIdentity.js";
import { STAGE3_SCHEMA_VERSION } from "../../policy/stage3Contracts.js";
import { saveWorkspacePreferenceRevision } from "../../policy/workspacePreferenceRegistry.js";
import { openPipelineStack, type PipelineStack, type StackJob } from "../fixtures/pipelineStackFixture.js";

// The re-gate command: it needs an explicit target, checks the branch identity, and its dry run shows each outcome
// without writing or requesting a page. Real PostgreSQL; synthetic jobs only.
const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "";
const skipReal = !databaseUrl || !isLocalPostgresConnectionString(databaseUrl);
if (process.env.REQUIRE_POSTGRES_INTEGRATION === "true" && skipReal) {
  throw new Error("CI must run the re-gate command tests against its PostgreSQL service.");
}

const BRANCH = "br-test-replay";
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "regate-command-"));
const idsFile = (ids: readonly string[]) => {
  const file = path.join(tempDir, `${randomUUID()}.txt`);
  fs.writeFileSync(file, ids.join("\n"));
  return file;
};

let output: string[] = [];
beforeEach(() => {
  output = [];
  const capture = (...parts: unknown[]) => { output.push(parts.join(" ")); };
  vi.spyOn(console, "log").mockImplementation(capture);
  vi.spyOn(console, "error").mockImplementation(capture);
});
const text = () => output.join("\n");

afterAll(() => fs.rmSync(tempDir, { recursive: true, force: true }));

describe("re-gate command target", () => {
  afterEach(() => vi.restoreAllMocks());
  const url = "postgres://user:secret@127.0.0.1:1/none";

  it.each([
    ["no target", [], { DATABASE_URL: url, DATABASE_URL_UNPOOLED: url }, "--target replay|production is required"],
    ["a replay target with only DATABASE_URL", ["--target", "replay"], { DATABASE_URL: url }, "needs REPLAY_DATABASE_URL"],
    ["a replay target naming the production branch", ["--target", "replay"],
      { REPLAY_DATABASE_URL: url, REPLAY_BRANCH_ID: KNOWN_PRODUCTION_BRANCH_ID }, "production branch"],
    ["a production target without confirmation", ["--target", "production"], { DATABASE_URL_UNPOOLED: url }, "--confirm-production"],
  ] as const)("refuses %s", async (_label, argv, env, message) => {
    expect(await executeRegateCommand([...argv, `--ids-file=${idsFile([randomUUID()])}`], env)).toBe(1);
    expect(text()).toContain(message);
    expect(text()).not.toContain("secret");
  });
});

describe.skipIf(skipReal)("re-gate command on a database", () => {
  let stack: PipelineStack | undefined;
  const s = (): PipelineStack => { if (!stack) throw new Error("not initialised"); return stack; };
  let rejected: StackJob;
  let unknown: StackJob;
  const requested: string[] = [];

  const replayEnv = (branch: string | null = BRANCH) => {
    const url = new URL(databaseUrl);
    url.searchParams.set("options", `-c search_path=${s().schemaName},public${branch ? ` -c neon.branch_id=${branch}` : ""}`);
    return { REPLAY_DATABASE_URL: url.toString(), REPLAY_BRANCH_ID: BRANCH };
  };
  const run = (extra: readonly string[], env: Record<string, string>) => executeRegateCommand(
    ["--target", "replay", `--ids-file=${idsFile([rejected.canonicalJobId, unknown.canonicalJobId])}`, ...extra],
    env,
    { approveReplayTarget: () => undefined },
  );
  const applyArgs = () => ["--apply", `--confirm-workspace=${s().ctx.workspaceId}`];

  /** Row count and content hash of every table of the test schema. */
  async function snapshot(): Promise<Record<string, string>> {
    const { rows: tables } = await s().db.query<{ name: string }>(
      `SELECT tablename AS name FROM pg_tables WHERE schemaname = $1 ORDER BY tablename`, [s().schemaName]);
    const result: Record<string, string> = {};
    for (const { name } of tables) {
      const { rows } = await s().db.query<{ state: string }>(
        `SELECT COUNT(*)::text || ':' || COALESCE(md5(string_agg(t::text, ',' ORDER BY t::text)), '') AS state FROM "${s().schemaName}"."${name}" t`);
      result[name] = rows[0]!.state;
    }
    return result;
  }

  beforeAll(async () => {
    stack = await openPipelineStack(databaseUrl, "regate_command");
    const job = async (key: string) => {
      const seeded = await s().seedRoutableJob(key);
      await s().db.query(`UPDATE canonical_jobs SET description_quality_status = 'COMPLETE' WHERE id = $1`, [seeded.canonicalJobId]);
      return seeded;
    };
    rejected = await job("rejected");
    unknown = await job("unknown");
    // Holds a stored result and is on-site abroad: the gate rejects it and clears that result.
    await s().db.query(
      `UPDATE canonical_jobs SET workplace_type = 'ONSITE', location = 'London', location_summary = 'London',
              recommendation_eligibility = 'ELIGIBLE', recommendation_outcome = 'PRIORITY' WHERE id = $1`,
      [rejected.canonicalJobId]);
    // Unknown work mode, no cached answer, a public job page: the gate would request it.
    await s().db.query(
      `UPDATE canonical_jobs SET workplace_type = NULL, location = 'Asia', location_summary = 'Asia',
              canonical_url = 'https://example.com/synthetic-job' WHERE id = $1`,
      [unknown.canonicalJobId]);
    // An active preference makes the gate store a preference context before its first job.
    await saveWorkspacePreferenceRevision(s().db, s().ctx, {
      preferenceDomain: "stage3", schemaVersion: STAGE3_SCHEMA_VERSION, activate: true,
      preferenceValue: { schema_version: STAGE3_SCHEMA_VERSION },
    });
  }, 180_000);

  afterAll(async () => { await stack?.close(); });

  beforeEach(() => {
    requested.length = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
      requested.push(String(input));
      return new Response("<html><body>No work mode here.</body></html>", { status: 200, headers: { "content-type": "text/html" } });
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each([["another branch", "br-some-other"], ["no branch id", null]] as const)(
    "refuses an apply on a database that reports %s, before any write", async (_label, branch) => {
      const before = await snapshot();
      vi.stubEnv("REGATE_APPLY_ALLOWED", "true");
      expect(await run(applyArgs(), { ...replayEnv(branch), REGATE_APPLY_ALLOWED: "true" })).toBe(1);
      expect(text()).toContain("is not the replay branch");
      expect(await snapshot()).toEqual(before);
      vi.unstubAllEnvs();
    }, 60_000);

  it("a dry run shows each outcome, writes nothing and requests no page", async () => {
    const before = await snapshot();
    expect(await run([], replayEnv()), text()).toBe(0);
    expect(await snapshot()).toEqual(before);
    expect(requested).toEqual([]);
    const line = (target: StackJob) => output.find((entry) => entry.startsWith(`  ${target.canonicalJobId}:`));
    expect(line(rejected)).toContain("gate PASS -> HARD_REJECT");
    expect(line(rejected)).toContain("recommendation ELIGIBLE/PRIORITY -> none/none");
    expect(line(rejected)).not.toContain("[PAGE NOT REQUESTED]");
    expect(line(unknown)).toContain("[PAGE NOT REQUESTED]");
    expect(text()).toContain("Preview: no job page is requested.");
    expect(text()).toContain("hard-reject=1");
  }, 60_000);

  it("stops when the replay guard refuses, with a readable reason and no host", async () => {
    const before = await snapshot();
    const refuse = vi.fn(() => { throw new Error("Refusing to replay: db.example.invalid is not approved"); });
    const code = await executeRegateCommand(
      ["--target", "replay", `--ids-file=${idsFile([rejected.canonicalJobId])}`, ...applyArgs()],
      { ...replayEnv(), REGATE_APPLY_ALLOWED: "true" },
      { approveReplayTarget: refuse },
    );
    expect(code).toBe(1);
    expect(refuse).toHaveBeenCalledOnce();
    expect(text()).toContain("not an approved replay target");
    expect(text()).not.toContain("example.invalid");
    expect(text()).not.toContain("[APPLY]");
    expect(await snapshot()).toEqual(before);
  }, 60_000);

  // The default guard accepts only the database name of a Neon replay branch; a local test database may carry it.
  it.skipIf(!skipReal && new URL(databaseUrl).pathname === `/${STAGE1_3_STAGING_IDENTITY_EXPECTATIONS.expectedDatabaseName}`)(
    "uses the repository's replay guard by default", async () => {
      expect(await executeRegateCommand(
        ["--target", "replay", `--ids-file=${idsFile([rejected.canonicalJobId])}`], replayEnv())).toBe(1);
      expect(text()).toContain("not an approved replay target");
    }, 60_000);

  it("refuses a production dry run whose workspace id is not the database's, before reading a job", async () => {
    const env = { DATABASE_URL_UNPOOLED: replayEnv(KNOWN_PRODUCTION_BRANCH_ID).REPLAY_DATABASE_URL };
    const argv = (workspaceId: string) => ["--target", "production", "--confirm-production",
      `--confirm-workspace=${workspaceId}`, `--ids-file=${idsFile([rejected.canonicalJobId])}`];
    expect(await executeRegateCommand(argv(randomUUID()), env)).toBe(1);
    expect(text()).toContain("--confirm-workspace must equal");
    expect(text()).not.toContain("[DRY RUN]");
    // The same command with the right id runs, so the refusal above is the workspace check.
    expect(await executeRegateCommand(argv(s().ctx.workspaceId), env), text()).toBe(0);
  }, 60_000);

  it("refuses an apply whose --confirm-workspace is missing or wrong, before any write", async () => {
    const before = await snapshot();
    const env = { ...replayEnv(), REGATE_APPLY_ALLOWED: "true" };
    for (const args of [["--apply"], ["--apply", `--confirm-workspace=${randomUUID()}`]]) {
      output = [];
      expect(await run(args, env)).toBe(1);
      expect(text()).toContain("--confirm-workspace must equal");
      expect(await snapshot()).toEqual(before);
    }
  }, 60_000);

  it("a dry run with a job that fails exits non-zero, still gates the others and writes nothing", async () => {
    await s().db.query(`CREATE FUNCTION ${s().schemaName}.fail_one_gate_row() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.canonical_job_id = '${rejected.canonicalJobId}' THEN RAISE EXCEPTION 'synthetic failure'; END IF; RETURN NEW; END $$`);
    await s().db.query(`CREATE TRIGGER fail_one_gate_row BEFORE INSERT ON ${s().schemaName}.gate_decisions
      FOR EACH ROW EXECUTE FUNCTION ${s().schemaName}.fail_one_gate_row()`);
    try {
      const before = await snapshot();
      expect(await run([], replayEnv())).toBe(1);
      expect(text()).toContain("errors=1");
      expect(text()).toContain("Preview incomplete");
      expect(text()).toContain("An apply stops at the first batch with a failed job");
      expect(output.some((entry) => entry.startsWith(`  ${unknown.canonicalJobId}:`))).toBe(true);
      expect(await snapshot()).toEqual(before);
    } finally {
      await s().db.query(`DROP TRIGGER fail_one_gate_row ON ${s().schemaName}.gate_decisions`);
      await s().db.query(`DROP FUNCTION ${s().schemaName}.fail_one_gate_row()`);
    }
  }, 60_000);

  // A separate process, so the gate modules are first imported by the command itself. The dry run goes all the way
  // through, so a module loaded at any point with .env loading on would be seen.
  it("loads no .env file in a whole dry run, also not through the modules it imports", () => {
    const dir = fs.mkdtempSync(path.join(tempDir, "envfile-"));
    fs.writeFileSync(path.join(dir, ".env"), "REGATE_ENVFILE_PROBE=from-env\n");
    fs.writeFileSync(path.join(dir, ".env.local"), "REGATE_ENVFILE_PROBE_LOCAL=from-env-local\n");
    // The gate reads its policy files relative to the working directory.
    fs.cpSync(path.resolve("config"), path.join(dir, "config"), { recursive: true });
    const script = pathToFileURL(path.resolve("scripts/regate_job_ids.ts")).href;
    const argv = ["--target", "replay", `--ids-file=${idsFile([rejected.canonicalJobId])}`];
    fs.writeFileSync(path.join(dir, "run.mts"), `
      const { executeRegateCommand } = await import(${JSON.stringify(script)});
      const code = await executeRegateCommand(${JSON.stringify(argv)}, ${JSON.stringify(replayEnv())},
        { approveReplayTarget: () => undefined });
      process.stdout.write("RESULT " + JSON.stringify([code, process.env.REGATE_ENVFILE_PROBE ?? null, process.env.REGATE_ENVFILE_PROBE_LOCAL ?? null]));
    `);
    const env = { ...process.env };
    delete env.REGATE_ENVFILE_PROBE;
    delete env.REGATE_ENVFILE_PROBE_LOCAL;
    const stdout = execFileSync(process.execPath, [path.resolve("node_modules/tsx/dist/cli.mjs"), path.join(dir, "run.mts")],
      { cwd: dir, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    expect(stdout).toContain("Preview totals:");
    expect(stdout).toContain("RESULT [0,null,null]");
  }, 90_000);

  it("an apply still needs the owner's approval, then writes what the dry run showed and requests no page: an unknown work mode needs verification", async () => {
    const before = await snapshot();
    expect(await run(applyArgs(), replayEnv())).toBe(1);
    expect(text()).toContain("REGATE_APPLY_ALLOWED");
    expect(await snapshot()).toEqual(before);

    expect(await run(applyArgs(), { ...replayEnv(), REGATE_APPLY_ALLOWED: "true" }), text()).toBe(0);
    expect(requested).toEqual([]);
    const unknownRow = await s().db.query(
      `SELECT gate_decision, workplace_type FROM canonical_jobs WHERE id = $1`, [unknown.canonicalJobId]);
    expect(unknownRow.rows[0]).toEqual({ gate_decision: "NEEDS_VERIFICATION", workplace_type: null });
    expect((await s().db.query(`SELECT 1 FROM work_mode_enrichments WHERE canonical_job_id = $1`, [unknown.canonicalJobId])).rows).toEqual([]);
    const { rows } = await s().db.query(
      `SELECT gate_decision, recommendation_outcome FROM canonical_jobs WHERE id = $1`, [rejected.canonicalJobId]);
    expect(rows[0]).toEqual({ gate_decision: "HARD_REJECT", recommendation_outcome: null });
  }, 120_000);
});
