import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { GATE_VERSION } from "../../contracts/version.js";
import { runProductionRun, type RunDependencies } from "../../app/productionRun/run.js";
import { claimPipelineTasks } from "../../tasks/pipelineTasks.js";
import { KNOWN_PRODUCTION_BRANCH_ID } from "../../db/migrationTarget.js";
import { isLocalPostgresConnectionString, pgConnectionConfig } from "../../db/pgSsl.js";
import { STAGE1_3_STAGING_IDENTITY_EXPECTATIONS } from "../../db/stagingDatabaseIdentity.js";
import { repairProfileEmbeddings } from "../../embeddings/profileEmbeddingRepair.js";
import { seedEmbeddingSpaces } from "../../embeddings/spaceRegistry.js";
import { APPROVED_STAGE2_LANE_WEIGHTS, LANE_INTENT_SCHEMA_VERSION } from "../../policy/laneIntentContracts.js";
import { STAGE3_SCHEMA_VERSION } from "../../policy/stage3Contracts.js";
import { saveWorkspacePreferenceRevision } from "../../policy/workspacePreferenceRegistry.js";
import { openPipelineStack, type PipelineStack, type StackJob } from "../fixtures/pipelineStackFixture.js";

// The production run command end to end: real PostgreSQL, the real command, the real worker process and network
// guard. The embedding provider is a stub loaded in the worker where the network would be. Synthetic jobs only.
const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "";
const skipReal = !databaseUrl || !isLocalPostgresConnectionString(databaseUrl);
if (process.env.REQUIRE_POSTGRES_INTEGRATION === "true" && skipReal) {
  throw new Error("CI must run the production run tests against its PostgreSQL service.");
}

const BRANCH = "br-test-replay";
const COMMIT = "b".repeat(40);
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "production-run-"));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

const write = (name: string, content: string) => {
  const file = path.join(temp, `${randomUUID()}-${name}`);
  fs.writeFileSync(file, content);
  return file;
};
const preload = (code: string) => pathToFileURL(write("preload.mjs", code)).href;

/** A worker that only prints a summary: the database stays as the test left it. */
const idleWorker = (claimed = 0) => preload(
  `console.log("Pipeline task worker summary:", JSON.stringify({ claimed: ${claimed}, completed: ${claimed}, failed: 0, deadLettered: 0 }, null, 2));
   process.exit(0);`);

const callsFile = path.join(temp, "provider-calls.txt");
/** The provider, standing where the network is: the guard is loaded after it. */
const provider = (fail: boolean) => preload(`
  import fs from "node:fs";
  const vector = (text) => { const hot = String(text).toLowerCase().includes("zebra") ? 0 : 1; return Array.from({ length: 768 }, (_, i) => (i === hot ? 1 : 0)); };
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    fs.appendFileSync(${JSON.stringify(callsFile)}, url.hostname + url.pathname + "\\n");
    const json = (body, status) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (${fail}) return json({ error: { code: 400, status: "INVALID_ARGUMENT", message: "synthetic provider failure" } }, 400);
    const body = JSON.parse(init.body);
    if (body.requests) return json({ embeddings: body.requests.map((r) => ({ values: vector(r.content?.parts?.[0]?.text) })) }, 200);
    return json({ embedding: { values: vector(body.content?.parts?.[0]?.text) } }, 200);
  };`);

describe.skipIf(skipReal)("production run on a database", () => {
  let stack: PipelineStack | undefined;
  const s = (): PipelineStack => { if (!stack) throw new Error("not initialised"); return stack; };
  const sql = async (text: string, params: unknown[] = []) => (await s().db.query(text, params)).rows;
  const jobs: StackJob[] = [];
  let saved: StackJob;
  let plain: StackJob;
  let hashes: { stage3: string; laneIntent: string };
  let ratedFile: string;
  const idle = idleWorker();

  // The branch a connection reports is the database's own setting: the command refuses URLs that could set it.
  const databaseName = `prodrun_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const urlOn = (host: string) => {
    const url = new URL(databaseUrl);
    url.pathname = `/${databaseName}`;
    url.hostname = host;
    return url.toString();
  };
  const connection = () => urlOn(new URL(databaseUrl).hostname);
  /** The same database under another host name: a second URL, as a pooled and a direct endpoint are. */
  const secondConnection = () => urlOn(new URL(databaseUrl).hostname === "127.0.0.1" ? "localhost" : "127.0.0.1");
  async function admin<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client(pgConnectionConfig(databaseUrl));
    await client.connect();
    try { return await work(client); } finally { await client.end(); }
  }
  const setBranch = (branch: string | null) => admin((client) => client.query(
    branch ? `ALTER DATABASE ${databaseName} SET neon.branch_id = '${branch}'` : `ALTER DATABASE ${databaseName} RESET neon.branch_id`));
  /** Runs `work` while the database reports `branch` (null: none), then reports the replay branch again. */
  async function reporting<T>(branch: string | null, work: () => Promise<T>): Promise<T> {
    await setBranch(branch);
    try { return await work(); } finally { await setBranch(BRANCH); }
  }
  const environment = () => ({
    ...process.env, DATABASE_URL: undefined, REPLAY_DATABASE_URL: connection(), REPLAY_BRANCH_ID: undefined,
    GEMINI_API_KEY: "dummy-not-a-key",
  });
  const argv = (extra: readonly string[] = [], over: Record<string, string> = {}) => {
    const values: Record<string, string> = {
      target: "replay", "expect-branch": BRANCH, commit: COMMIT, "stage3-preferences": hashes.stage3.slice(0, 12),
      "lane-intent-preferences": hashes.laneIntent, "rated-yes-file": ratedFile, ...over,
    };
    return [...Object.entries(values).map(([key, value]) => `--${key}=${value}`), ...extra];
  };
  const logDir = () => path.join(temp, `log-${randomUUID()}`);
  const applying = (dir: string, extra: readonly string[] = []) => ["--apply", `--log-dir=${dir}`, ...extra];

  async function run(
    args: readonly string[],
    dependencies: RunDependencies = {},
    env: Record<string, string | undefined> = environment(),
  ) {
    const output: string[] = [];
    const code = await runProductionRun(args, env, {
      log: (line) => output.push(line),
      inspectCheckout: () => undefined,
      approveReplayTarget: () => undefined,
      workerPreloads: [idle],
      ...dependencies,
    });
    return { code, text: output.join("\n") };
  }

  const files = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);
  const passLogs = (dir: string) => files(dir).filter((name) => /^pass_\d+\.log$/.test(name));
  const report = (dir: string) => {
    const name = files(dir).filter((file) => file.startsWith("result_")).at(-1)!;
    return JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
  };

  /** Row count and content hash of every table of the test schema. */
  async function snapshot(): Promise<Record<string, string>> {
    const tables = await sql(`SELECT tablename AS name FROM pg_tables WHERE schemaname = $1 ORDER BY tablename`, [s().schemaName]);
    const result: Record<string, string> = {};
    for (const { name } of tables) {
      const rows = await sql(
        `SELECT COUNT(*)::text || ':' || COALESCE(md5(string_agg(t::text, ',' ORDER BY t::text)), '') AS state FROM "${s().schemaName}"."${name}" t`);
      result[name] = rows[0].state;
    }
    return result;
  }

  const gate = (job: StackJob, decision: string) => sql(
    `INSERT INTO gate_decisions (canonical_job_id, job_version_id, decision, workspace_id) VALUES ($1, $2, $3, $4) RETURNING id`,
    [job.canonicalJobId, job.jobVersionId, decision, s().ctx.workspaceId]);
  const removeGates = () => sql(`DELETE FROM gate_decisions WHERE canonical_job_id = ANY($1::uuid[])`, [[saved.canonicalJobId, plain.canonicalJobId]]);
  const insertTask = (taskType: string, status: string) => sql(
    `INSERT INTO pipeline_tasks (workspace_id, task_type, task_key, payload, status)
     VALUES ($1, $2, $3, '{}'::jsonb, $4) RETURNING id::text AS id`,
    [s().ctx.workspaceId, taskType, `synthetic-${randomUUID()}`, status]);
  const removeTasks = () => sql(`DELETE FROM pipeline_tasks WHERE task_key LIKE 'synthetic-%'`);

  beforeAll(async () => {
    await admin((client) => client.query(`CREATE DATABASE ${databaseName}`));
    stack = await openPipelineStack(connection(), "production_run", 768);
    await admin((client) => client.query(`ALTER DATABASE ${databaseName} SET search_path = ${s().schemaName}, public`));
    await setBranch(BRANCH);
    const save = (preferenceDomain: "stage3" | "lane_intent", schemaVersion: string, preferenceValue: unknown) =>
      saveWorkspacePreferenceRevision(s().db, s().ctx, { preferenceDomain, schemaVersion, preferenceValue, activate: true } as never);
    hashes = {
      stage3: (await save("stage3", STAGE3_SCHEMA_VERSION, { schema_version: STAGE3_SCHEMA_VERSION })).preferenceHash,
      laneIntent: (await save("lane_intent", LANE_INTENT_SCHEMA_VERSION,
        { schema_version: LANE_INTENT_SCHEMA_VERSION, lane_weights: APPROVED_STAGE2_LANE_WEIGHTS })).preferenceHash,
    };
    await seedEmbeddingSpaces(s().db, { context: s().ctx });
    const repaired = await repairProfileEmbeddings(s().db, { context: s().ctx, apply: true });
    expect(repaired.embeddingsPublished).toBeGreaterThan(0);
    for (const key of ["one", "two", "three"]) jobs.push(await s().seedRoutableJob(key));
    // Two jobs the worker has nothing to do with, for the stop rules: the owner removed them.
    saved = await s().seedRoutableJob("saved");
    plain = await s().seedRoutableJob("plain");
    await sql(`UPDATE canonical_jobs SET processing_state = 'MANUALLY_REMOVED', processing_status = 'MANUALLY_REMOVED' WHERE id = ANY($1::uuid[])`,
      [[saved.canonicalJobId, plain.canonicalJobId]]);
    await sql(
      `INSERT INTO raw_job_observations (id, workspace_id, source_name, source_external_id, source_url, retrieved_at,
         company_name, title, description_raw, raw_payload, raw_payload_hash, processing_status, job_version_id)
       VALUES ($1, $2, 'LINKEDIN_SAVED', $3, 'https://example.test/saved', NOW(), 'Synthetic', 'Synthetic', 'Synthetic',
         '{}'::jsonb, $4, 'PROCESSED', $5)`,
      [randomUUID(), s().ctx.workspaceId, `saved-${randomUUID()}`, createHash("sha256").update("saved").digest("hex"), saved.jobVersionId]);
    ratedFile = write("rated.json", JSON.stringify({ yes: [] }));
    // The command runs on its own settings; the fixture's spies stay in this process only.
  }, 300_000);

  afterAll(async () => {
    await stack?.close();
    await admin((client) => client.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`));
  });
  afterEach(() => vi.unstubAllGlobals());

  describe("refusals write nothing", () => {
    async function refused(
      message: string,
      options: { args?: string[]; dependencies?: RunDependencies; env?: Record<string, string | undefined> } = {},
    ) {
      const before = await snapshot();
      const dir = logDir();
      const result = await run([...(options.args ?? argv()), ...applying(dir)], options.dependencies, options.env);
      expect(result.code, result.text).toBe(2);
      expect(result.text).toContain(message);
      expect(files(dir)).toEqual([]);
      expect(await snapshot()).toEqual(before);
      expect(result.text).not.toContain("password");
    }

    it.each([["another branch", "br-some-other"], ["no branch id", null]] as const)(
      "on a database that reports %s", async (_label, branch) => {
        await reporting(branch, () => refused("is not the replay branch"));
      }, 60_000);

    it.skipIf(!skipReal && new URL(databaseUrl).pathname === `/${STAGE1_3_STAGING_IDENTITY_EXPECTATIONS.expectedDatabaseName}`)(
      "on a database the repository's replay guard does not approve", async () => {
        await refused("is not the replay branch", { dependencies: { approveReplayTarget: undefined } });
      }, 60_000);

    const productionArgs = (workspaceId: string) => argv(
      ["--confirm-production", `--confirm-workspace=${workspaceId}`], { target: "production", "expect-branch": KNOWN_PRODUCTION_BRANCH_ID });
    const productionEnv = () => ({ ...environment(), REPLAY_DATABASE_URL: undefined, DATABASE_URL_UNPOOLED: connection() });

    it("production on another branch, or with another workspace id", async () => {
      await refused("is not the production branch", { args: productionArgs(s().ctx.workspaceId), env: productionEnv() });
      await reporting(KNOWN_PRODUCTION_BRANCH_ID, () => refused("--confirm-workspace is not the workspace", {
        args: productionArgs(randomUUID()), env: productionEnv(),
      }));
    }, 60_000);

    it("but plans production when branch, confirmations and workspace id agree", async () => {
      const result = await reporting(KNOWN_PRODUCTION_BRANCH_ID, () => run(productionArgs(s().ctx.workspaceId), {}, productionEnv()));
      expect(result.code, result.text).toBe(0);
      expect(result.text).toContain("mode=PLAN target=production");
    }, 60_000);

    it("when a migration of the checkout is not applied, or an applied one is not in the checkout", async () => {
      const [{ version }] = await sql(`SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1`);
      await sql(`DELETE FROM schema_migrations WHERE version = $1`, [version]);
      try {
        await refused(`not applied 1 (${version})`);
      } finally {
        await sql(`INSERT INTO schema_migrations (version, applied_at) VALUES ($1, NOW())`, [version]);
      }
      await sql(`INSERT INTO schema_migrations (version, applied_at) VALUES ('999_synthetic.sql', NOW())`);
      try {
        await refused("applied but not in the checkout 1 (999_synthetic.sql)");
      } finally {
        await sql(`DELETE FROM schema_migrations WHERE version = '999_synthetic.sql'`);
      }
    }, 60_000);

    const activePrimary = `workspace_id = $1 AND active AND NOT is_fallback_space`;

    it("when there is not exactly one active non-fallback embedding space, or it is another one", async () => {
      const ws = [s().ctx.workspaceId];
      const [space] = await sql(`SELECT id FROM embedding_spaces WHERE ${activePrimary}`, ws);
      await sql(
        `INSERT INTO embedding_spaces (workspace_id, space_key, provider, model, dimensions, normalization, distance_metric, is_fallback_space, active)
         VALUES ($1, 'synthetic_second', 'gemini', 'synthetic-model', 768, 'L2', 'COSINE', FALSE, TRUE)`, ws);
      try {
        await refused("embedding spaces: 2, exactly 1");
        await sql(`UPDATE embedding_spaces SET active = FALSE WHERE id = $1`, [space.id]);
        await refused("is not the one the run publishes into");
        await sql(`UPDATE embedding_spaces SET active = FALSE WHERE space_key = 'synthetic_second'`);
        await refused("embedding spaces: 0, exactly 1");
      } finally {
        await sql(`DELETE FROM embedding_spaces WHERE space_key = 'synthetic_second'`);
        await sql(`UPDATE embedding_spaces SET active = TRUE WHERE id = $1`, [space.id]);
      }
    }, 90_000);

    it("when a profile fact the matcher uses is not embedded, including one the repair does not expect", async () => {
      // An internal fact is not expected by the embedding repair, but the matcher compares it.
      for (const confidentiality of ["PRIVATE_REUSABLE", "PRIVATE_INTERNAL"]) {
        const [fact] = await sql(
          `INSERT INTO profile_facts (workspace_id, profile_version_id, fact_key, fact_type, statement, structured_value, evidence_tier, verification_status, confidentiality)
           VALUES ($1, $2, 'synthetic-extra', 'SKILL', 'Synthetic extra skill', '{}'::jsonb, 'PROFESSIONAL_PRODUCTION', 'VERIFIED', $3) RETURNING id`,
          [s().ctx.workspaceId, s().profileVersionId, confidentiality]);
        try {
          await refused("profile facts the matcher uses: 2, embedded: 1");
        } finally {
          await sql(`DELETE FROM profile_facts WHERE id = $1`, [fact.id]);
        }
      }
    }, 90_000);

    it("when a profile fact changed after it was embedded, or the profile has none to compare", async () => {
      const [fact] = await sql(`SELECT id, statement, fact_type FROM profile_facts WHERE profile_version_id = $1`, [s().profileVersionId]);
      try {
        await sql(`UPDATE profile_facts SET statement = 'Synthetic statement edited after embedding' WHERE id = $1`, [fact.id]);
        await refused("profile embedding readiness is PROFILE_FACTS_UNEMBEDDED");
        await sql(`UPDATE profile_facts SET statement = $2, fact_type = 'CONTACT' WHERE id = $1`, [fact.id, fact.statement]);
        await refused("profile facts the matcher uses: 0, embedded: 0");
      } finally {
        await sql(`UPDATE profile_facts SET statement = $2, fact_type = $3 WHERE id = $1`, [fact.id, fact.statement, fact.fact_type]);
      }
    }, 90_000);

    it("when a preference revision is not the one given", async () => {
      await refused("active stage3 preference revision is", { args: argv([], { "stage3-preferences": "0".repeat(12) }) });
      await refused("active lane_intent preference revision is", { args: argv([], { "lane-intent-preferences": "0".repeat(12) }) });
    }, 60_000);
  });

  it("plans without writing a row, a file or a request, and prints what the owner needs", async () => {
    const before = await snapshot();
    const requests = vi.fn(() => { throw new Error("a plan makes no request"); });
    vi.stubGlobal("fetch", requests);
    const dir = logDir();
    const result = await run([...argv(), `--log-dir=${dir}`], { workerPreloads: [preload(`throw new Error("no worker in a plan");`)] });
    expect(result.code, result.text).toBe(0);
    expect(result.text).toContain("preflight passed");
    expect(result.text).toContain("PLAN only");
    expect(result.text).toContain("profile facts used by the matcher=1 embedded=1");
    expect(result.text).toContain("jobs whose gate run would ask for a posting page=0");
    expect(files(dir)).toEqual([]);
    expect(requests).not.toHaveBeenCalled();
    expect(await snapshot()).toEqual(before);
    // The plan's own settings are put back.
    expect(process.env.EMBEDDING_PRIMARY_DIMENSIONS).toBe("768");
  }, 60_000);

  describe("the pass loop", () => {
    it("pauses on a STOP file, then resumes the same folder and drains", async () => {
      const dir = logDir();
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "STOP"), "");
      const paused = await run([...argv(), ...applying(dir)]);
      expect(paused.code, paused.text).toBe(1);
      expect(report(dir)).toMatchObject({ outcome: "STOP_FILE", passes_this_invocation: 0 });
      expect(passLogs(dir)).toEqual([]);
      fs.rmSync(path.join(dir, "STOP"));
      // A STOP file written during a pass takes effect before the next one.
      const again = await run([...argv(), ...applying(dir)], {
        afterWorker: async () => { fs.writeFileSync(path.join(dir, "STOP"), ""); },
      });
      expect(report(dir)).toMatchObject({ outcome: "STOP_FILE", passes_this_invocation: 1, last_pass: 1 });
      expect(again.text).toContain("resuming after pass 0");
      fs.rmSync(path.join(dir, "STOP"));
      const drained = await run([...argv(), ...applying(dir)]);
      expect(drained.code, drained.text).toBe(0);
      expect(report(dir)).toMatchObject({ outcome: "DRAINED", passes_this_invocation: 3, last_pass: 4, reasons: [] });
      expect(passLogs(dir)).toEqual(["pass_1.log", "pass_2.log", "pass_3.log", "pass_4.log"]);
    }, 120_000);

    /** One apply whose first pass is followed by `mutate`; the database is put back by `restore`. */
    async function stops(
      message: string,
      mutate: () => Promise<unknown>,
      restore: () => Promise<unknown>,
      options: { before?: () => Promise<unknown>; extra?: string[] } = {},
    ) {
      const dir = logDir();
      try {
        await options.before?.();
        const result = await run([...argv(options.extra ?? []), ...applying(dir)], { afterWorker: async () => { await mutate(); } });
        expect(result.code, result.text).toBe(1);
        expect(report(dir).outcome).toBe("STOPPED");
        expect(report(dir).reasons.join(" | ")).toContain(message);
        expect(passLogs(dir)).toEqual(["pass_1.log"]);
        return dir;
      } finally {
        await restore();
      }
    }

    it("stops on a new dead letter, and a resume stops again before any pass", async () => {
      const dir = logDir();
      try {
        const first = await run([...argv(), ...applying(dir)], { afterWorker: async () => { await insertTask("MATCH_PROFILE_EVIDENCE", "DEAD_LETTER"); } });
        expect(first.code, first.text).toBe(1);
        expect(report(dir).reasons.join()).toContain("new dead letter(s): 1");
        expect(report(dir).new_dead_letter_ids).toHaveLength(1);
        const resumed = await run([...argv(), ...applying(dir)]);
        expect(resumed.code, resumed.text).toBe(1);
        expect(report(dir).reasons.join()).toContain("before any pass: new dead letter(s): 1");
        expect(passLogs(dir)).toEqual(["pass_1.log"]);
        // The folder belongs to this target, branch, workspace and commit only.
        const other = await run([...argv([], { commit: "c".repeat(40) }), ...applying(dir)]);
        expect(other.code, other.text).toBe(2);
        expect(other.text).toContain("belongs to a run of another target, branch, workspace or commit");
      } finally {
        await removeTasks();
      }
    }, 120_000);

    it("stops when processing errors rise", async () => {
      const set = (state: string) => sql(`UPDATE canonical_jobs SET processing_state = $2, processing_status = $2 WHERE id = $1`, [plain.canonicalJobId, state]);
      await stops("PROCESSING_ERROR jobs rose: 0 to 1", () => set("PROCESSING_ERROR"), () => set("MANUALLY_REMOVED"));
    }, 60_000);

    it("stops when a saved or rated-yes job is newly rejected, unless the private file allows it", async () => {
      await stops(`newly rejected without approval: ${saved.canonicalJobId}`, () => gate(saved, "HARD_REJECT"), removeGates);
      ratedFile = write("rated.json", JSON.stringify({ yes: [plain.canonicalJobId] }));
      try {
        await stops(`newly rejected without approval: ${plain.canonicalJobId}`, () => gate(plain, "HARD_REJECT"), removeGates);
      } finally {
        ratedFile = write("rated.json", JSON.stringify({ yes: [] }));
      }
      const dir = logDir();
      try {
        const allowed = write("allow.txt", `${saved.canonicalJobId}\n`);
        const result = await run([...argv([`--allow-reject-file=${allowed}`]), ...applying(dir)], {
          afterWorker: async (pass) => { if (pass === 1) await gate(saved, "HARD_REJECT"); },
        });
        expect(result.code, result.text).toBe(0);
        // Allowed rejections are still reported.
        expect(report(dir).saved_or_yes_newly_rejected_ids).toEqual([saved.canonicalJobId]);
      } finally {
        await removeGates();
      }
    }, 180_000);

    it("stops when a saved or rated-yes job that passed leaves PASS for needs-verification, unless the private file allows it", async () => {
      const passing = () => gate(saved, "PASS");
      await stops(`left PASS without approval: ${saved.canonicalJobId}`, () => gate(saved, "NEEDS_VERIFICATION"), removeGates, { before: passing });
      // To a hard reject it stops as well (reported as newly rejected, once).
      const toReject = await stops(`newly rejected without approval: ${saved.canonicalJobId}`, () => gate(saved, "HARD_REJECT"), removeGates, { before: passing });
      expect(report(toReject).reasons.join(" | ")).not.toContain("left PASS");
      // A job that is not saved or rated-yes may leave PASS.
      const plainPass = await run([...argv(), ...applying(logDir())], { afterWorker: async (pass) => { if (pass === 1) await gate(plain, "NEEDS_VERIFICATION"); } });
      expect(plainPass.code, plainPass.text).toBe(0);
      await removeGates();
      // The private allow file accepts the move; it is still reported through the state.
      const dir = logDir();
      try {
        await passing();
        const allowed = write("allow-pass.txt", `${saved.canonicalJobId}\n`);
        const result = await run([...argv([`--allow-reject-file=${allowed}`]), ...applying(dir)], {
          afterWorker: async (pass) => { if (pass === 1) await gate(saved, "NEEDS_VERIFICATION"); },
        });
        expect(result.code, result.text).toBe(0);
        expect(report(dir).reasons).toEqual([]);
      } finally {
        await removeGates();
      }
    }, 240_000);

    it("the plan prints the count of live jobs due for the gate version refresh, and writes nothing", async () => {
      const dueLine = /live jobs due for the gate version refresh \(gate version older than [^)]*\)=(\d+)/;
      const countIn = (text: string) => Number(text.match(dueLine)?.[1] ?? "missing");
      const before = countIn((await run(argv())).text);
      expect(before).not.toBeNaN();
      const job = await s().seedRoutableJob("version-due");
      await sql(`UPDATE canonical_jobs SET description_quality_status = 'COMPLETE' WHERE id = $1`, [job.canonicalJobId]);
      await sql(
        `INSERT INTO raw_job_observations (id, workspace_id, source_name, source_external_id, source_url, retrieved_at,
           company_name, title, description_raw, raw_payload, raw_payload_hash, processing_status, job_version_id)
         VALUES ($1, $2, 'SYNTHETIC_BOARD', $3, 'https://example.test/due', NOW(), 'Synthetic', 'Synthetic', 'Synthetic',
           '{}'::jsonb, $4, 'PROCESSED', $5)`,
        [randomUUID(), s().ctx.workspaceId, `due-${randomUUID()}`, createHash("sha256").update(job.canonicalJobId).digest("hex"), job.jobVersionId]);
      try {
        // Gated under an older version: due. Under the current version: not due.
        const decision = await sql(
          `INSERT INTO gate_decisions (canonical_job_id, job_version_id, decision, workspace_id, gate_version) VALUES ($1, $2, 'PASS', $3, 'gate-2026-11.7') RETURNING id`,
          [job.canonicalJobId, job.jobVersionId, s().ctx.workspaceId]);
        const snapshotBefore = await snapshot();
        const due = await run(argv());
        expect(due.code, due.text).toBe(0);
        expect(countIn(due.text)).toBe(before + 1);
        expect(await snapshot()).toEqual(snapshotBefore);
        await sql(`UPDATE gate_decisions SET gate_version = $2 WHERE id = $1`, [decision[0].id, GATE_VERSION]);
        expect(countIn((await run(argv())).text)).toBe(before);
        // An incomplete posting is not due.
        await sql(`UPDATE gate_decisions SET gate_version = 'gate-2026-11.7' WHERE id = $1`, [decision[0].id]);
        await sql(`UPDATE canonical_jobs SET description_quality_status = 'INCOMPLETE' WHERE id = $1`, [job.canonicalJobId]);
        expect(countIn((await run(argv())).text)).toBe(before);
      } finally {
        await sql(`DELETE FROM gate_decisions WHERE canonical_job_id = $1`, [job.canonicalJobId]);
        await sql(`UPDATE canonical_jobs SET processing_state = 'MANUALLY_REMOVED', processing_status = 'MANUALLY_REMOVED' WHERE id = $1`, [job.canonicalJobId]);
      }
    }, 180_000);

    it("stops when a requirement score is lost without a hard reject", async () => {
      const set = (score: number | null) => sql(`UPDATE canonical_jobs SET recommendation_requirement_score = $2 WHERE id = $1`, [plain.canonicalJobId, score]);
      await stops(`requirement score lost without a hard reject: 1, first ${plain.canonicalJobId}`, () => set(null), () => set(null), { before: () => set(0.5) });
    }, 60_000);

    it("stops when a zero check leaves zero", async () => {
      const set = (outcome: string | null) => sql(`UPDATE canonical_jobs SET recommendation_outcome = $2 WHERE id = $1`, [plain.canonicalJobId, outcome]);
      const dir = await stops("zero check rejected_job_with_recommendation went from 0 to 1",
        async () => { await gate(plain, "HARD_REJECT"); await set("PRIORITY"); },
        async () => { await removeGates(); await set(null); });
      expect(report(dir).zero_sample_ids.rejected_job_with_recommendation).toEqual([plain.canonicalJobId]);
    }, 60_000);

    it("stops on provider-backed task failures", async () => {
      await stops("provider-backed task failures 3 of 3",
        async () => {
          const [task] = await insertTask("PUBLISH_EMBEDDING", "COMPLETED");
          for (const attempt of [1, 2, 3]) {
            await sql(`INSERT INTO pipeline_task_attempts (workspace_id, task_id, attempt_number, status) VALUES ($1, $2, $3, 'FAILED')`,
              [s().ctx.workspaceId, task.id, attempt]);
          }
          // A designed completion, so that only the provider rule can fire.
          await sql(`UPDATE pipeline_tasks SET repair_action = 'RECONCILED_SYNTHETIC' WHERE id = $1`, [task.id]);
        }, removeTasks);
    }, 60_000);

    it("stops when the state cannot be read after a pass", async () => {
      await stops("after pass 1: the state could not be read",
        // A column of a table of the test schema: another schema's copy of a view could answer in its place.
        () => sql(`ALTER TABLE "${s().schemaName}".pipeline_task_attempts RENAME COLUMN started_at TO synthetic_hidden`),
        () => sql(`ALTER TABLE "${s().schemaName}".pipeline_task_attempts RENAME COLUMN synthetic_hidden TO started_at`));
    }, 60_000);

    const identityOnCall = (wrong: number, value: "other" | "unreadable") => {
      let calls = 0;
      return async () => {
        calls += 1;
        if (calls !== wrong) return { databaseName: "testdb", branchId: BRANCH };
        if (value === "unreadable") throw new Error("connection lost");
        return { databaseName: "testdb", branchId: "br-some-other" };
      };
    };

    it.each(["other", "unreadable"] as const)("checks the branch before a pass and runs none when it is %s", async (value) => {
      const dir = logDir();
      const result = await run([...argv(), ...applying(dir)], { readIdentity: identityOnCall(2, value) });
      expect(result.code, result.text).toBe(1);
      expect(report(dir).reasons.join()).toContain("before pass 1:");
      expect(passLogs(dir)).toEqual([]);
    }, 60_000);

    it.each(["other", "unreadable"] as const)("checks the branch after a pass and stops when it is %s", async (value) => {
      const dir = logDir();
      const result = await run([...argv(), ...applying(dir)], { readIdentity: identityOnCall(3, value) });
      expect(result.code, result.text).toBe(1);
      expect(report(dir).reasons.join()).toContain("after pass 1:");
      expect(passLogs(dir)).toEqual(["pass_1.log"]);
    }, 60_000);

    // The pooled and the direct endpoint are two connections of the worker: each is read before and after every pass.
    const READS = { before: 2, after: 3 };
    it.each([["pooled", 0], ["direct", 1]] as const)("checks the %s connection before and after a pass", async (label, which) => {
      for (const [phase, call] of [["before pass 1:", READS.before], ["after pass 1:", READS.after]] as const) {
        const urls = [connection(), secondConnection()];
        const calls = new Map<string, number>();
        const dir = logDir();
        const result = await run([...argv(), ...applying(dir)], {
          directReplayUrl: () => urls[1]!,
          readIdentity: async (url) => {
            const count = (calls.get(url) ?? 0) + 1;
            calls.set(url, count);
            return { databaseName, branchId: url === urls[which] && count === call ? "br-some-other" : BRANCH };
          },
        });
        expect([...calls.keys()].sort(), result.text).toEqual([...urls].sort());
        expect(result.code, result.text).toBe(1);
        expect(report(dir).reasons.join(), `${phase} on the ${label} connection`).toContain(phase);
        expect(passLogs(dir)).toEqual(phase.startsWith("before") ? [] : ["pass_1.log"]);
      }
    }, 120_000);

    it("does not keep a stopped pass as the state to compare with", async () => {
      const set = (score: number | null) => sql(`UPDATE canonical_jobs SET recommendation_requirement_score = $2 WHERE id = $1`, [plain.canonicalJobId, score]);
      const dir = logDir();
      try {
        await set(0.5);
        // Pass 1 is quiet and saved; pass 2 loses the score and stops the run.
        const first = await run([...argv(), ...applying(dir)], { afterWorker: async (pass) => { if (pass === 2) await set(null); } });
        expect(first.code, first.text).toBe(1);
        expect(report(dir).reasons.join()).toContain("requirement score lost without a hard reject");
        expect(JSON.parse(fs.readFileSync(path.join(dir, "last_state.json"), "utf8")).pass).toBe(1);
        // The score is still gone, so the same rule must hold again before any pass.
        const resumed = await run([...argv(), ...applying(dir)]);
        expect(resumed.code, resumed.text).toBe(1);
        expect(report(dir).reasons.join()).toContain("before any pass: requirement score lost without a hard reject");
        expect(passLogs(dir)).toEqual(["pass_1.log", "pass_2.log"]);
      } finally {
        await set(null);
      }
    }, 120_000);

    it("hides the provider key and the connection strings in what the worker prints", async () => {
      const dir = logDir();
      const printing = preload(`console.log("key=" + process.env.GEMINI_API_KEY + " url=" + process.env.DATABASE_URL + " direct=" + process.env.DATABASE_URL_UNPOOLED);
        console.log("Pipeline task worker summary:", JSON.stringify({ claimed: 0, completed: 0, failed: 0, deadLettered: 0 }, null, 2));
        process.exit(0);`);
      const result = await run([...argv(), ...applying(dir, ["--max-passes=1"])], { workerPreloads: [printing] });
      expect(result.code, result.text).toBe(1);
      const log = fs.readFileSync(path.join(dir, "pass_1.log"), "utf8");
      expect(log).toContain("key=<hidden>");
      expect(log).not.toMatch(/dummy-not-a-key|password|postgres:\/\//);
    }, 60_000);

    it("checks the checkout again before every pass", async () => {
      const dir = logDir();
      let calls = 0;
      const result = await run([...argv(), ...applying(dir)], {
        inspectCheckout: () => { calls += 1; if (calls === 3) throw new Error("changed"); },
      });
      expect(result.code, result.text).toBe(1);
      expect(report(dir).reasons.join()).toContain("before pass 2:");
      expect(passLogs(dir)).toEqual(["pass_1.log"]);
    }, 60_000);

    it("stops when the worker prints no summary, or is ended for taking too long", async () => {
      for (const [options, message] of [
        [{ workerPreloads: [preload(`process.exit(3);`)] }, "printed no summary (exit 3)"],
        [{ workerPreloads: [preload(`setInterval(() => {}, 1000); await new Promise(() => {});`)], passTimeoutMs: 4000 }, "it was ended"],
      ] as const) {
        const dir = logDir();
        const result = await run([...argv(), ...applying(dir)], options);
        expect(result.code, result.text).toBe(1);
        expect(report(dir).reasons.join()).toContain(message);
      }
    }, 90_000);

    it("stops when counts stay unchanged while tasks are claimed, and at the pass limit", async () => {
      const dir = logDir();
      const busy = await run([...argv(), ...applying(dir)], { workerPreloads: [idleWorker(5)] });
      expect(busy.code, busy.text).toBe(1);
      expect(report(dir)).toMatchObject({ outcome: "STOPPED", passes_this_invocation: 4, reasons: ["counts unchanged for 3 passes while claiming 5"] });
      const limited = logDir();
      const result = await run([...argv(), ...applying(limited, ["--max-passes=2"])]);
      expect(result.code, result.text).toBe(1);
      expect(report(limited)).toMatchObject({ outcome: "MAX_PASSES", passes_this_invocation: 2 });
    }, 120_000);

    it("reports a job that passes the gate with no match or decision and no open task", async () => {
      const set = (state: string) => sql(`UPDATE canonical_jobs SET processing_state = $2, processing_status = $2 WHERE id = $1`, [plain.canonicalJobId, state]);
      await set("PREQUALIFIED");
      await gate(plain, "PASS");
      try {
        let result = await run(argv());
        expect(result.text).toContain("no match or decision and no open task=1");
        // A blocked AI step does not carry a job on; an open match task does.
        await sql(`INSERT INTO pipeline_tasks (workspace_id, task_type, task_key, payload, status) VALUES ($1, 'ENQUEUE_EXPLANATION', 'synthetic-ai', $2::jsonb, 'BLOCKED_DEPENDENCY')`,
          [s().ctx.workspaceId, JSON.stringify({ job_version_id: plain.jobVersionId })]);
        result = await run(argv());
        expect(result.text).toContain("no open task=1");
        await sql(`INSERT INTO pipeline_tasks (workspace_id, task_type, task_key, payload, status) VALUES ($1, 'MATCH_PROFILE_EVIDENCE', 'synthetic-match', $2::jsonb, 'PENDING')`,
          [s().ctx.workspaceId, JSON.stringify({ job_version_id: plain.jobVersionId })]);
        result = await run(argv());
        expect(result.text).toContain("no open task=0");
      } finally {
        await removeTasks();
        await removeGates();
        await set("MANUALLY_REMOVED");
      }
    }, 90_000);
  });

  describe("with the real worker", () => {
    it("stops when another worker holds the lock", async () => {
      await sql(`SELECT pg_advisory_lock(1001)`);
      try {
        const dir = logDir();
        const result = await run([...argv(), ...applying(dir)], { workerPreloads: [provider(false)] });
        expect(result.code, result.text).toBe(1);
        expect(report(dir).reasons.join()).toContain("another pipeline worker holds the lock");
      } finally {
        await sql(`SELECT pg_advisory_unlock(1001)`);
      }
    }, 90_000);

    it("re-scores the database to the end: embedding requests only, AI held, counts and ids only", async () => {
      fs.rmSync(callsFile, { force: true });
      // An older gate version, so that the run gates each job again: a real re-score.
      for (const job of jobs) {
        await sql(`INSERT INTO gate_decisions (canonical_job_id, job_version_id, gate_version, decision, workspace_id)
                   VALUES ($1, $2, 'gate-2020-01.1', 'PASS', $3)`, [job.canonicalJobId, job.jobVersionId, s().ctx.workspaceId]);
      }
      const dir = logDir();
      const result = await run([...argv(), ...applying(dir)], { workerPreloads: [provider(false)] });
      expect(result.code, `${result.text}\n${passLogs(dir).map((name) => fs.readFileSync(path.join(dir, name), "utf8").slice(-3000)).join("\n")}`).toBe(0);
      const done = report(dir);
      expect(done).toMatchObject({ outcome: "DRAINED", reasons: [], new_dead_letter_ids: [], left_behind: { count: 0, ids: [] } });
      expect(done.stale_by_stage).toEqual({ extractor: 0, matcher: 0, lane_router: 0, decider: 0, gate: 0 });
      for (const job of jobs) {
        expect(await sql(`SELECT 1 FROM match_runs WHERE canonical_job_id = $1 AND status = 'COMPLETED'`, [job.canonicalJobId])).not.toHaveLength(0);
        expect(await sql(`SELECT 1 FROM deterministic_decisions WHERE canonical_job_id = $1`, [job.canonicalJobId])).not.toHaveLength(0);
      }
      const calls = fs.readFileSync(callsFile, "utf8").trim().split("\n");
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) expect(call).toMatch(/^generativelanguage\.googleapis\.com\/v1(beta)?\/models\/gemini-embedding-001:(batchE|e)mbedContents?$/);
      expect(await sql(`SELECT 1 FROM evaluation_queue`)).toEqual([]);
      expect(await sql(`SELECT 1 FROM ai_evaluations`)).toEqual([]);
      expect(await sql(`SELECT 1 FROM pipeline_tasks t JOIN pipeline_task_attempts a ON a.task_id = t.id WHERE t.task_type IN ('ENQUEUE_EXPLANATION', 'EXTRACT_QUOTED_REQUIREMENTS', 'RECHECK_AVAILABILITY', 'FETCH_JOB_CONTENT', 'NORMALIZE_OBSERVATION')`)).toEqual([]);
      const everything = `${result.text}\n${files(dir).map((name) => fs.readFileSync(path.join(dir, name), "utf8")).join("\n")}`;
      expect(everything).not.toContain("dummy-not-a-key");
      expect(everything).not.toContain("postgres://");
      // The console and the report hold counts and ids: no title or employer.
      expect(`${result.text}\n${JSON.stringify(done)}`).not.toMatch(/Zebra|Synthetic/);
    }, 300_000);

    it("stops on provider failures reported by the real worker", async () => {
      const job = await s().seedRoutableJob("failing");
      const dir = logDir();
      const result = await run([...argv(), ...applying(dir, ["--max-passes=4"])], { workerPreloads: [provider(true)] });
      expect(result.code, result.text).toBe(1);
      expect(report(dir).reasons.join()).toContain("provider-backed task failures");
      await sql(`UPDATE canonical_jobs SET processing_state = 'MANUALLY_REMOVED', processing_status = 'MANUALLY_REMOVED' WHERE id = $1`, [job.canonicalJobId]);
      await sql(`UPDATE pipeline_tasks SET status = 'COMPLETED', repair_action = 'RECONCILED_SYNTHETIC' WHERE payload->>'job_version_id' = $1`, [job.jobVersionId]);
    }, 300_000);

    it("a stop in the middle of PUBLISH_EMBEDDING leaves a RUNNING batch that the report counts, and the next run is neither blocked nor misled", async () => {
      const job = await s().seedRoutableJob("orphan-batch");
      // The first embedding request ends the worker with the guard's exit code, as the guard does on a blocked request.
      const killOnEmbedding = preload(`
        globalThis.fetch = async () => { process.stderr.write("NETWORK BLOCKED host=generativelanguage.googleapis.com synthetic stop\\n"); process.exit(97); };`);
      const dir = logDir();
      const stopped = await run([...argv(), ...applying(dir, ["--max-passes=1"])], { workerPreloads: [killOnEmbedding] });
      expect(stopped.code, stopped.text).toBe(1);
      const left = report(dir).embedding_batches_left_running;
      expect(left.note).toBe("left by the stop; inputs are redone on the next run");
      expect(left.read_error).toBeNull();
      expect(left.batches.length).toBeGreaterThan(0);
      const rows = await sql(`SELECT batch.id::text AS id,
          (SELECT COUNT(*)::int FROM embedding_batch_items i WHERE i.embedding_batch_id = batch.id AND i.status = 'PENDING') AS pending
        FROM embedding_batches batch WHERE batch.status = 'RUNNING' ORDER BY batch.created_at, batch.id`);
      expect(left.batches).toEqual(rows.map((row: { id: string; pending: number }) => ({ batch_id: row.id, pending_items: row.pending })));
      expect(left.batches.some((batch: { pending_items: number }) => batch.pending_items > 0)).toBe(true);
      // The stop left the interrupted tasks RUNNING; let their leases lapse, as they do in time.
      await sql(`UPDATE pipeline_tasks SET lease_expires_at = NOW() - INTERVAL '1 second' WHERE status = 'RUNNING'`);
      // The orphan does not block the next run's preflight, and its zero checks do not count it.
      const plan = await run(argv());
      expect(plan.code, plan.text).toBe(0);
      expect(plan.text).not.toContain("PREFLIGHT FAILED");
      expect(plan.text).not.toMatch(/zero checks not zero=\{[^}]*embed/);
      const again = logDir();
      const next = await run([...argv(), ...applying(again)], { workerPreloads: [provider(false)] });
      expect(next.code, next.text).toBe(0);
      expect(report(again)).toMatchObject({ outcome: "DRAINED", reasons: [], new_dead_letter_ids: [], embedding_batches_left_running: null });
      // The inputs are redone: a COMPLETED batch with COMPLETED items publishes them; the orphan stays RUNNING and is not read.
      expect(await sql(`SELECT 1 FROM v_published_semantic_embeddings`)).not.toHaveLength(0);
      expect(await sql(`SELECT 1 FROM embedding_batches WHERE status = 'COMPLETED'`)).not.toHaveLength(0);
      await sql(`UPDATE canonical_jobs SET processing_state = 'MANUALLY_REMOVED', processing_status = 'MANUALLY_REMOVED' WHERE id = $1`, [job.canonicalJobId]);
      await sql(`UPDATE pipeline_tasks SET status = 'COMPLETED', repair_action = 'RECONCILED_SYNTHETIC' WHERE payload->>'job_version_id' = $1 AND status <> 'COMPLETED'`, [job.jobVersionId]);
    }, 300_000);

    it("makes no page request without approved hosts: the plan names the job, the gate sends it to needs-verification and the run goes on", async () => {
      const job = await s().seedRoutableJob("unknown-mode", { workplaceType: "", location: "Asia" });
      // Not gated yet, work mode unknown, a public job page: without an approval the gate does not read it.
      await sql(`UPDATE canonical_jobs SET workplace_type = NULL, canonical_url = 'https://jobs.example.test/synthetic-posting',
          processing_state = 'RAW_STAGED', processing_status = 'RAW_STAGED', gate_decision = NULL WHERE id = $1`, [job.canonicalJobId]);
      const plan = await run(argv());
      expect(plan.text).toContain("jobs whose gate run would ask for a posting page=1, of them due to be gated=1");
      expect(plan.text).toContain("no --allow-page-hosts: no page is requested; these jobs go to needs-verification");
      expect(plan.text).toContain(job.canonicalJobId);
      fs.rmSync(callsFile, { force: true });
      const dir = logDir();
      const result = await run([...argv(), ...applying(dir)], { workerPreloads: [provider(false)] });
      expect(result.code, result.text).toBe(0);
      expect(fs.readFileSync(path.join(dir, "pass_1.log"), "utf8")).not.toContain("NETWORK BLOCKED");
      expect(report(dir).reasons.join()).not.toContain("a request other than the embedding request was blocked");
      expect(fs.existsSync(callsFile) ? fs.readFileSync(callsFile, "utf8") : "").not.toContain("jobs.example.test");
      expect(result.text).not.toContain("jobs.example.test");
      // The gate's own result: unknown work mode needs verification (the later stages may move a flagged job on), never a rejection.
      const gated = (await sql(`SELECT processing_state, gate_decision, rejection_reason FROM canonical_jobs WHERE id = $1`, [job.canonicalJobId]))[0];
      expect(gated.processing_state).not.toBe("HARD_REJECTED");
      expect(gated.gate_decision).not.toBe("HARD_REJECT");
      expect(await sql(`SELECT 1 FROM gate_decisions WHERE canonical_job_id = $1 AND decision = 'NEEDS_VERIFICATION' AND rejection_codes::text LIKE '%GATE_UNKNOWN_WORK_MODE%'`, [job.canonicalJobId])).not.toHaveLength(0);
      expect(await sql(`SELECT 1 FROM work_mode_enrichments WHERE canonical_job_id = $1`, [job.canonicalJobId])).toEqual([]);
      // A later plan does not count it as a page-read job of the run (it is not due and the run does not read it): it is information only,
      // so the forecast equals what an approved apply would read (nothing for this job).
      const again = await run(argv());
      expect(again.text).toContain("jobs whose gate run would ask for a posting page=0");
      expect(again.text).toContain("needs verification because their page was not read: 1 (jobs.example.test=1); not read by this run");
      expect(again.text).not.toContain("--expect-page-reads=");
    }, 300_000);

    describe("with approved posting-page hosts (--allow-page-hosts, --expect-page-reads)", () => {
      /** Serves a synthetic posting page for the approved host and leaves everything else to the provider stub loaded before it. */
      const pageServer = preload(`
        import fs from "node:fs";
        const prior = globalThis.fetch;
        globalThis.fetch = async (input, init) => {
          const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
          if (url.hostname !== "jobs.example.test") return prior(input, init);
          fs.appendFileSync(${JSON.stringify(callsFile)}, "PAGE " + url.hostname + " " + (init?.method ?? "GET") + " " + init?.redirect + "\\n");
          return new Response('<html><script type="application/ld+json">{"@type":"JobPosting","jobLocationType":"TELECOMMUTE"}</script></html>',
            { status: 200, headers: { "content-type": "text/html" } });
        };`);
      let pageJob: StackJob;

      // The earlier page-read test leaves its job waiting to be gated; this block names its own single job.
      const retire = async () => {
        await sql(`UPDATE canonical_jobs SET processing_state = 'MANUALLY_REMOVED', processing_status = 'MANUALLY_REMOVED'
                    WHERE canonical_url LIKE 'https://jobs.example.test/%'`);
        await sql(`UPDATE pipeline_tasks SET status = 'COMPLETED', repair_action = 'RECONCILED_SYNTHETIC'
                    WHERE status IN ('PENDING', 'RUNNING', 'RETRY_WAIT') AND payload->>'job_version_id' IN
                      (SELECT latest_job_version_id::text FROM canonical_jobs WHERE canonical_url LIKE 'https://jobs.example.test/%')`);
      };

      it("plans the host with its count, and refuses a wrong count, an extra host or a missing host before any worker starts", async () => {
        await retire();
        pageJob = await s().seedRoutableJob("approved-page", { workplaceType: "", location: "London" });
        await sql(`UPDATE canonical_jobs SET workplace_type = NULL, canonical_url = 'https://Jobs.Example.Test/synthetic-approved-posting',
            processing_state = 'RAW_STAGED', processing_status = 'RAW_STAGED', gate_decision = NULL WHERE id = $1`, [pageJob.canonicalJobId]);
        const plan = await run(argv());
        expect(plan.text).toContain("jobs whose gate run would ask for a posting page=1, of them due to be gated=1");
        expect(plan.text).toContain("hosts of those jobs (for --allow-page-hosts=<hosts> --expect-page-reads=1): jobs.example.test=1");
        expect(plan.text).not.toContain("synthetic-approved-posting");
        const before = await snapshot();
        const cases: Array<[string, string, string, string]> = [
          ["a count that is too high", "jobs.example.test", "2", "--expect-page-reads=2 but 1 job(s) would ask for a posting page (hosts: jobs.example.test=1)."],
          ["a count that is too low", "jobs.example.test", "1", ""],
          ["an extra host", "jobs.example.test,more.example.test", "1", "extra [more.example.test], missing [none]"],
          ["a missing host", "other.example.test", "1", "extra [other.example.test], missing [jobs.example.test]"],
          ["a suffix lookalike of the host", "evil.jobs.example.test", "1", "extra [evil.jobs.example.test], missing [jobs.example.test]"],
        ];
        for (const [label, hosts, count, message] of cases.filter(([, , , text]) => text)) {
          const dir = logDir();
          const result = await run([...argv(), ...applying(dir, [`--allow-page-hosts=${hosts}`, `--expect-page-reads=${count}`])], { workerPreloads: [provider(false), pageServer] });
          expect(result.code, label).toBe(2);
          expect(result.text, label).toContain(`REFUSED: ${message.startsWith("--") ? "" : "--allow-page-hosts must equal the hosts of the page-read jobs: "}${message}`);
          expect(passLogs(dir), label).toEqual([]);
          expect(result.text).not.toContain("synthetic-approved-posting");
        }
        expect(await snapshot()).toEqual(before);
      }, 300_000);

      it("reads the approved page in the run, records it as normal evidence and counts it in the report", async () => {
        fs.rmSync(callsFile, { force: true });
        const dir = logDir();
        const result = await run(
          [...argv(), ...applying(dir, ["--allow-page-hosts=jobs.example.test", "--expect-page-reads=1"])],
          { workerPreloads: [provider(false), pageServer] },
        );
        const logs = passLogs(dir).map((name) => fs.readFileSync(path.join(dir, name), "utf8").slice(-3000)).join("\n");
        expect(result.code, `${result.text}\n${logs}`).toBe(0);
        const done = report(dir);
        expect(done).toMatchObject({ outcome: "DRAINED", reasons: [], new_dead_letter_ids: [] });
        expect(done.page_reads).toEqual({
          allowed_hosts: ["jobs.example.test"],
          expected: 1,
          requests_by_host: { "jobs.example.test": 1 },
          request_outcomes: ["jobs.example.test n=1 200"],
          jobs: [{
            id: pageJob.canonicalJobId, host: "jobs.example.test", request_outcomes: ["200"], attribution: "unique host",
            enrichment_status: "ENRICHED", enrichment_source_type: "CANONICAL_PAGE", has_current_gate_result: true, verdict: "read ok",
          }],
          read_error: null,
        });
        expect(result.text).toContain("page reads approved: hosts=jobs.example.test jobs=1");
        expect(result.text).toContain(`${pageJob.canonicalJobId} host=jobs.example.test verdict=read ok requests=[200] (unique host) enrichment=ENRICHED source=CANONICAL_PAGE current gate result=true`);
        const calls = fs.readFileSync(callsFile, "utf8");
        expect(calls).toContain("PAGE jobs.example.test GET manual");
        expect(calls).not.toMatch(/PAGE jobs\.example\.test GET (follow|undefined)/);
        const stored = await sql(`SELECT status, source_type, workplace_type FROM work_mode_enrichments WHERE canonical_job_id = $1`, [pageJob.canonicalJobId]);
        expect(stored).toEqual([{ status: "ENRICHED", source_type: "CANONICAL_PAGE", workplace_type: "REMOTE" }]);
        expect(await sql(`SELECT 1 FROM gate_decisions WHERE job_version_id = $1`, [pageJob.jobVersionId])).not.toHaveLength(0);
        // No path, title or employer anywhere the owner reads.
        const everything = `${result.text}\n${files(dir).map((name) => fs.readFileSync(path.join(dir, name), "utf8")).join("\n")}`;
        expect(everything).not.toContain("synthetic-approved-posting");
        expect(everything).toMatch(/PAGE READ host=jobs\.example\.test n=1 outcome=200/);
        await retire();
      }, 300_000);

      it("does not treat an approval as permission for another host: the same job on an unlisted host still stops the run", async () => {
        await retire();
        const job = await s().seedRoutableJob("approved-other", { workplaceType: "", location: "London" });
        await sql(`UPDATE canonical_jobs SET workplace_type = NULL, canonical_url = 'https://jobs.example.test/synthetic-second',
            processing_state = 'RAW_STAGED', processing_status = 'RAW_STAGED', gate_decision = NULL WHERE id = $1`, [job.canonicalJobId]);
        const dir = logDir();
        // The worker's guard allows the approved host only: a stub that redirects to another host would be blocked at the hop.
        const redirecting = preload(`
          const prior = globalThis.fetch;
          globalThis.fetch = async (input, init) => {
            const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
            if (url.hostname === "jobs.example.test") return new Response(null, { status: 302, headers: { location: "https://elsewhere.example.test/x" } });
            return prior(input, init);
          };`);
        const result = await run([...argv(), ...applying(dir, ["--allow-page-hosts=jobs.example.test", "--expect-page-reads=1"])],
          { workerPreloads: [provider(false), redirecting] });
        expect(result.code).toBe(1);
        expect(fs.readFileSync(path.join(dir, "pass_1.log"), "utf8")).toContain("NETWORK BLOCKED host=jobs.example.test page read failed: redirect blocked");
        expect(report(dir).reasons.join()).toContain("STOPPED: page read failed (host jobs.example.test, redirect blocked)");
        await retire();
      }, 300_000);

      // The guard ends the worker before the reader gets a response, so the gate's open transaction is rolled back.
      const pagesByPath = preload(`
        const prior = globalThis.fetch;
        const stream = (error) => new ReadableStream({ pull(controller) { if (error) controller.error(new Error("synthetic body failure")); else controller.close(); } });
        globalThis.fetch = async (input, init) => {
          const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
          if (url.hostname !== "jobs.example.test") return prior(input, init);
          const html = (body) => new Response(body, { status: 200, headers: { "content-type": "text/html" } });
          switch (url.pathname) {
            case "/remote": return html('<html><script type="application/ld+json">{"@type":"JobPosting","jobLocationType":"TELECOMMUTE"}</script></html>');
            case "/nothing": return html("<html><body>A synthetic posting that says nothing about where it is done.</body></html>");
            case "/http500": return new Response("no", { status: 500 });
            case "/timeout": throw Object.assign(new Error("synthetic"), { name: "AbortError" });
            case "/badbody": return new Response(stream(true), { status: 200 });
            case "/unlisted": return new Response(null, { status: 302, headers: { location: "https://elsewhere.example.test/x" } });
            default: return new Response("no", { status: 404 });
          }
        };`);
      const TASK_CLAIM_FIELDS = ["status", "lease_id", "lease_expires_at", "heartbeat_at", "claimed_by", "attempt_count", "last_error", "updated_at"];
      const withoutClaimFields = (row: Record<string, unknown>) =>
        Object.fromEntries(Object.entries(row).filter(([key]) => !TASK_CLAIM_FIELDS.includes(key)));

      async function seedPageJob(label: string, pagePath: string): Promise<StackJob> {
        await retire();
        const job = await s().seedRoutableJob(label, { workplaceType: "", location: "London" });
        await sql(`UPDATE canonical_jobs SET workplace_type = NULL, canonical_url = $2,
            processing_state = 'RAW_STAGED', processing_status = 'RAW_STAGED', gate_decision = NULL WHERE id = $1`,
          [job.canonicalJobId, `https://jobs.example.test${pagePath}`]);
        return job;
      }
      const gateTask = async (job: StackJob) =>
        (await sql(`SELECT * FROM pipeline_tasks WHERE task_type = 'APPLY_HARD_GATES' AND payload->>'job_version_id' = $1`, [job.jobVersionId]));
      const jobRows = async (job: StackJob) => ({
        job: await sql(`SELECT * FROM canonical_jobs WHERE id = $1`, [job.canonicalJobId]),
        // active_requirement_set_id is left out: the extract stage of the same run commits the job's requirement set before the
        // gate, so it legitimately changes between the two reads (the stop does not touch it).
        version: (await sql(`SELECT * FROM job_versions WHERE id = $1`, [job.jobVersionId])).map(({ active_requirement_set_id: _unused, ...rest }) => rest),
        enrichments: await sql(`SELECT * FROM work_mode_enrichments WHERE canonical_job_id = $1`, [job.canonicalJobId]),
        gates: await sql(`SELECT * FROM gate_decisions WHERE job_version_id = $1`, [job.jobVersionId]),
      });

      describe("a failed page read stops the run before anything is stored", () => {
        it.each([
          ["timeout", "/timeout", "timeout"],
          ["an HTTP error", "/http500", "HTTP 500"],
          ["a blocked redirect", "/unlisted", "redirect blocked"],
          ["a body that fails to read", "/badbody", "body error"],
        ])("%s: conditions 1 to 4 (no row stored, nothing written before the read, task re-runnable, report names job, host and reason)", async (_label, pagePath, reason) => {
          const job = await seedPageJob(`failed-read-${reason.replace(/\W/g, "")}`, pagePath);
          // The run's own seed creates the job's gate task: there is none before it.
          expect(await gateTask(job)).toEqual([]);
          const before = await snapshot();
          const rowsBefore = await jobRows(job);
          const dir = logDir();
          const result = await run(
            [...argv(), ...applying(dir, ["--allow-page-hosts=jobs.example.test", "--expect-page-reads=1"])],
            { workerPreloads: [provider(false), pagesByPath] },
          );
          const passLog = fs.readFileSync(path.join(dir, "pass_1.log"), "utf8");
          expect(result.code, `${result.text}\n${passLog.slice(-2000)}`).toBe(1);

          // Condition 4: the report names the job, the host and the reason class, with a stop reason of its own.
          const done = report(dir);
          expect(done.outcome).toBe("STOPPED");
          expect(done.reasons.join("|")).toContain(`STOPPED: page read failed (host jobs.example.test, ${reason})`);
          expect(done.reasons.join("|")).not.toContain("a request other than the embedding request was blocked");
          expect(done.page_read_failure).toMatchObject({
            host: "jobs.example.test", reason, attribution: "one gate task of a page-read job on this host was RUNNING", job_ids: [job.canonicalJobId],
            tasks: [{ job_id: job.canonicalJobId, attempt: 1 }],
          });
          expect(result.text).toContain(`PAGE READ FAILED: host jobs.example.test, reason: ${reason}; one gate task of a page-read job on this host was RUNNING; job ids: ${job.canonicalJobId}`);
          expect(done.page_reads.jobs[0]).toMatchObject({ id: job.canonicalJobId, verdict: "not read", enrichment_status: null });

          // Condition 1: nothing from the read was stored.
          const rowsAfter = await jobRows(job);
          expect(rowsAfter.enrichments).toEqual([]);
          expect(rowsAfter.gates).toEqual([]);
          // Condition 2: the job's rows are byte-identical, and so is every table but the task tables (the seed and the claim).
          expect(rowsAfter).toEqual(rowsBefore);
          const after = await snapshot();
          const changed = Object.keys(after).filter((table) => after[table] !== before[table]).sort();
          // Besides the task seed and claim, the worker's start stores workspace-level rows before it reaches any job (the preference
          // context it resolves and the embedding-space seed): the same rows any pass writes, none of them about this job.
          const WORKSPACE_LEVEL = ["embedding_spaces", "workspace_user_preference_context_revisions", "workspace_user_preference_contexts"];
          expect(changed).toEqual(expect.arrayContaining(["pipeline_task_attempts", "pipeline_tasks"]));
          expect(changed.filter((table) => !WORKSPACE_LEVEL.includes(table))).toEqual(["pipeline_task_attempts", "pipeline_tasks"]);

          // Condition 3: the task is RUNNING with its lease, not finished and not dead-lettered; only its claim fields moved.
          const [task] = await gateTask(job);
          expect(task.status).toBe("RUNNING");
          expect(new Date(task.lease_expires_at).getTime()).toBeGreaterThan(Date.now());
          expect(task.attempt_count).toBe(1);
          expect(task).toMatchObject({ completed_at: null });
          expect(task.payload).toMatchObject({ job_version_id: job.jobVersionId });
          expect(await sql(`SELECT 1 FROM pipeline_tasks WHERE id = $1 AND status IN ('DEAD_LETTER', 'COMPLETED')`, [task.id])).toEqual([]);

          // It can be claimed again once its lease has expired, and that uses one more attempt.
          await sql(`UPDATE pipeline_tasks SET lease_expires_at = NOW() - INTERVAL '1 second' WHERE id = $1`, [task.id]);
          const claimed = await claimPipelineTasks({ taskType: "APPLY_HARD_GATES", jobVersionIds: [job.jobVersionId] }, s().db, { context: s().ctx });
          expect(claimed.map((claim) => claim.taskId)).toEqual([task.id]);
          expect(claimed[0]!.attemptNumber).toBe(task.attempt_count + 1);
          await retire();
        }, 300_000);

        it("running again repeats the page read with a fresh approval, and a task at max_attempts is still claimed (the attempt ceiling is the worker's)", async () => {
          const job = await seedPageJob("failed-read-last-attempt", "/http500");
          const args = (dir: string) => [...argv(), ...applying(dir, ["--allow-page-hosts=jobs.example.test", "--expect-page-reads=1"])];
          const first = await run(args(logDir()), { workerPreloads: [provider(false), pagesByPath] });
          expect(first.code, first.text).toBe(1);
          const [stopped] = await gateTask(job);
          expect(stopped).toMatchObject({ status: "RUNNING", attempt_count: 1 });
          // The stop left a plan that still names the job: the read has not happened, so it must be approved again.
          expect((await run(argv())).text).toContain("jobs whose gate run would ask for a posting page=1");
          // With one task at a time the page-read pass claims the gate task before the job's extraction task; the extraction is done here
          // so that a later pass enqueues no second gate task and the held one is the only task that can read the page.
          await sql(`UPDATE pipeline_tasks SET status = 'COMPLETED', repair_action = 'RECONCILED_SYNTHETIC'
                      WHERE task_type = 'EXTRACT_DETERMINISTIC_REQUIREMENTS' AND payload->>'job_version_id' = $1 AND status = 'PENDING'`, [job.jobVersionId]);
          // Before the lease expires nothing can claim it: a second run claims nothing and makes no request.
          // (The test holds the lease itself: a slow machine must not let it expire first.)
          await sql(`UPDATE pipeline_tasks SET lease_expires_at = NOW() + INTERVAL '1 hour' WHERE id = $1`, [stopped.id]);
          const waiting = logDir();
          const early = await run(args(waiting), { workerPreloads: [provider(false), pagesByPath] });
          expect(passLogs(waiting).map((name) => fs.readFileSync(path.join(waiting, name), "utf8")).join("")).not.toContain("PAGE READ");
          expect(early.text).not.toContain("PAGE READ FAILED");
          // Once the lease has expired the second run claims the task (attempt 2), reads the page again and stops again.
          await sql(`UPDATE pipeline_tasks SET lease_expires_at = NOW() - INTERVAL '1 second' WHERE id = $1`, [stopped.id]);
          const again = logDir();
          const second = await run(args(again), { workerPreloads: [provider(false), pagesByPath] });
          expect(second.code, second.text).toBe(1);
          expect(report(again).page_read_failure).toMatchObject({ reason: "HTTP 500", job_ids: [job.canonicalJobId], tasks: [{ attempt: 2, max_attempts: stopped.max_attempts }] });
          const [last] = await gateTask(job);
          expect(last).toMatchObject({ status: "RUNNING", attempt_count: 2 });
          // The claim has no attempt ceiling: a task already at max_attempts is claimed again as attempt max + 1, and the worker
          // dead-letters a failure at or beyond max_attempts. This is why the run refuses tasks with fewer than 3 attempts left.
          await sql(`UPDATE pipeline_tasks SET attempt_count = max_attempts, lease_expires_at = NOW() - INTERVAL '1 second' WHERE id = $1`, [last.id]);
          const claimed = await claimPipelineTasks({ taskType: "APPLY_HARD_GATES", jobVersionIds: [job.jobVersionId] }, s().db, { context: s().ctx });
          expect(claimed).toHaveLength(1);
          expect(claimed[0]!.attemptNumber).toBe(claimed[0]!.maxAttempts + 1);
          await retire();
        }, 600_000);

        it("condition 6: the plan shows each page-read job's open gate task and attempts left; apply refuses below 3 left and starts at 3; no arguments change nothing", async () => {
          const job = await seedPageJob("attempts-boundary", "/http500");
          const noTask = await run(argv());
          expect(noTask.text).toContain(`job ${job.canonicalJobId}: no open task (the worker will seed one with a full budget)`);
          const args = (dir: string) => [...argv(), ...applying(dir, ["--allow-page-hosts=jobs.example.test", "--expect-page-reads=1"])];
          // The first stop creates the task (attempt 1 of 8) and leaves it RUNNING.
          expect((await run(args(logDir()), { workerPreloads: [provider(false), pagesByPath] })).code).toBe(1);
          const [task] = await gateTask(job);
          expect(task).toMatchObject({ status: "RUNNING", attempt_count: 1, max_attempts: 8 });
          const plan = await run(argv());
          expect(plan.text).toContain(`job ${job.canonicalJobId}: open gate task ${task.id} status=RUNNING attempt_count=1 waits=0 max_attempts=8 attempts left=7`);
          expect(plan.text).not.toContain("a stop could end");

          const setAttempts = (used: number) => sql(`UPDATE pipeline_tasks SET attempt_count = $2, lease_expires_at = NOW() + INTERVAL '1 hour' WHERE id = $1`, [task.id, used]);
          // 2 left: one stop and one re-claim leave no attempt for a failure of the re-claim, so the run does not start.
          await setAttempts(6);
          const lowPlan = await run(argv());
          expect(lowPlan.text).toContain(`attempt_count=6 waits=0 max_attempts=8 attempts left=2 (fewer than 3: a stop could end in a dead letter)`);
          const refusedDir = logDir();
          const refused = await run(args(refusedDir), { workerPreloads: [provider(false), pagesByPath] });
          expect(refused.code).toBe(2);
          expect(refused.text).toContain(`REFUSED: 1 open gate task(s) of the page-read jobs have fewer than 3 attempts left`);
          expect(refused.text).toContain(`${task.id} (job ${job.canonicalJobId}, 2 left)`);
          expect(passLogs(refusedDir)).toEqual([]);
          expect(refused.text).not.toContain("jobs.example.test/");
          // 3 left: it starts (the task's lease is still held, so nothing is claimed and no request is made).
          await setAttempts(5);
          const okDir = logDir();
          const started = await run(args(okDir), { workerPreloads: [provider(false), pagesByPath] });
          expect(started.text).not.toContain("REFUSED");
          expect(passLogs(okDir)).not.toEqual([]);
          expect(started.text).toContain("attempts left=3");
          // Without the two arguments nothing changes: no task lines, no new refusal.
          await setAttempts(7);
          const plainDir = logDir();
          const plain = await run([...argv(), ...applying(plainDir)], { workerPreloads: [provider(false), pagesByPath] });
          expect(plain.text).not.toMatch(/open gate task|attempts left|REFUSED/);
          await retire();
        }, 600_000);

        // The page-request allowance is for the whole run (expected x 6), carried from pass to pass.
        const chainPages = preload(`
          const prior = globalThis.fetch;
          globalThis.fetch = async (input, init) => {
            const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
            if (url.hostname !== "jobs.example.test") return prior(input, init);
            const [, total, step] = /^\\/chain\\/(\\d+)\\/(\\d+)$/.exec(url.pathname) ?? [];
            if (step !== undefined && Number(step) < Number(total)) {
              return new Response(null, { status: 302, headers: { location: "/chain/" + total + "/" + (Number(step) + 1) } });
            }
            return new Response('<html><script type="application/ld+json">{"@type":"JobPosting","jobLocationType":"TELECOMMUTE"}</script></html>',
              { status: 200, headers: { "content-type": "text/html" } });
          };`);

        it("the allowance is for the whole run: a second scoped pass runs into what the first left, and the run stops with allowance used up", async () => {
          // One approved read (cap 6). The page is four requests (three hops and the page), so two passes cannot both read it.
          const job = await seedPageJob("allowance-two-passes", "/chain/3/0");
          const dir = logDir();
          const result = await run(
            [...argv(), ...applying(dir, ["--allow-page-hosts=jobs.example.test", "--expect-page-reads=1"])],
            {
              workerPreloads: [provider(false), chainPages],
              // After the first scoped pass the job is made due again (its read forgotten, its gate task pending), so the next
              // scoped pass claims it and asks for the same page a second time.
              afterWorker: async (pass) => {
                if (pass !== 1) return;
                await sql(`DELETE FROM work_mode_enrichments WHERE canonical_job_id = $1`, [job.canonicalJobId]);
                await sql(`DELETE FROM gate_decisions WHERE job_version_id = $1`, [job.jobVersionId]);
                await sql(`UPDATE canonical_jobs SET workplace_type = NULL, processing_state = 'RAW_STAGED', processing_status = 'RAW_STAGED', gate_decision = NULL WHERE id = $1`, [job.canonicalJobId]);
                await sql(`UPDATE pipeline_tasks SET status = 'PENDING', attempt_count = 0, lease_id = NULL, lease_expires_at = NULL, claimed_by = NULL, completed_at = NULL, available_at = NOW()
                            WHERE task_type = 'APPLY_HARD_GATES' AND payload->>'job_version_id' = $1`, [job.jobVersionId]);
              },
            },
          );
          const logs = passLogs(dir).map((name) => fs.readFileSync(path.join(dir, name), "utf8"));
          expect(result.code, result.text).toBe(1);
          const done = report(dir);
          expect(done.reasons.join("|")).toContain("STOPPED: page-request allowance used up");
          // Pass 1 read the page (4 requests); pass 2 got only what was left (2), so the run made 6 in all, not 4 + 6.
          expect(logs[0]!.match(/^PAGE READ /gm)).toHaveLength(4);
          const total = logs.reduce((sum, text) => sum + (text.match(/^PAGE READ /gm)?.length ?? 0), 0);
          expect(total).toBeLessThanOrEqual(1 * 6);
          expect(done.page_reads.requests_by_host["jobs.example.test"]).toBeLessThanOrEqual(6);
          await retire();
        }, 600_000);

        it("a job that needs a page after the page-read pass is sent to needs-verification without a request: page hosts are allowed in the first, scoped pass only", async () => {
          const first = await seedPageJob("scoped-a", "/remote");
          let second: StackJob | undefined;
          const dir = logDir();
          const result = await run(
            [...argv(), ...applying(dir, ["--allow-page-hosts=jobs.example.test", "--expect-page-reads=1"])],
            {
              workerPreloads: [provider(false), pagesByPath],
              // A job that needs a page read appears after pass 1; the passes after the page-read pass have no page host.
              afterWorker: async (pass) => {
                if (pass !== 1) return;
                second = await s().seedRoutableJob("scoped-b", { workplaceType: "", location: "Asia" });
                await sql(`UPDATE canonical_jobs SET workplace_type = NULL, canonical_url = 'https://jobs.example.test/remote',
                    processing_state = 'RAW_STAGED', processing_status = 'RAW_STAGED', gate_decision = NULL WHERE id = $1`, [second.canonicalJobId]);
              },
            },
          );
          const logs = passLogs(dir).map((name) => fs.readFileSync(path.join(dir, name), "utf8").slice(-1500)).join("\n");
          expect(result.code, `${result.text}\n${logs}`).toBe(0);
          expect(`${result.text}\n${logs}`).not.toContain("NETWORK BLOCKED");
          const done = report(dir);
          expect(done.reasons.join("|")).not.toContain("page read outside the page-read pass");
          // The first job's read was made in the page-read pass and stored; the later pass made no page request at all and stored nothing.
          expect(await sql(`SELECT status FROM work_mode_enrichments WHERE canonical_job_id = $1`, [first.canonicalJobId])).toEqual([{ status: "ENRICHED" }]);
          expect(await sql(`SELECT 1 FROM work_mode_enrichments WHERE canonical_job_id = $1`, [second!.canonicalJobId])).toEqual([]);
          expect(await sql(`SELECT 1 FROM gate_decisions WHERE canonical_job_id = $1 AND decision = 'NEEDS_VERIFICATION'`, [second!.canonicalJobId])).not.toHaveLength(0);
          expect(done.page_reads.requests_by_host["jobs.example.test"]).toBe(1);
          await retire();
        }, 600_000);

        it("pass 1 claims only the page-read jobs' tasks, one at a time; the other jobs' tasks wait for the passes without page hosts", async () => {
          const job = await seedPageJob("scoped-only", "/remote");
          const other = await s().seedRoutableJob("scoped-other", { workplaceType: "REMOTE", location: "London" });
          const since = (await sql(`SELECT NOW() AS now`))[0].now as Date;
          const seen: Array<{ otherAttempts: number; overlaps: number; pageJobAttempts: number }> = [];
          const dir = logDir();
          const result = await run(
            [...argv(), ...applying(dir, ["--allow-page-hosts=jobs.example.test", "--expect-page-reads=1"])],
            {
              workerPreloads: [provider(false), pagesByPath],
              afterWorker: async (pass) => {
                if (pass !== 1) return;
                seen.push({
                  otherAttempts: (await sql(`SELECT COUNT(*)::int AS n FROM pipeline_task_attempts a JOIN pipeline_tasks t ON t.id = a.task_id WHERE t.payload->>'job_version_id' = $1`, [other.jobVersionId]))[0].n,
                  pageJobAttempts: (await sql(`SELECT COUNT(*)::int AS n FROM pipeline_task_attempts a JOIN pipeline_tasks t ON t.id = a.task_id WHERE t.payload->>'job_version_id' = $1`, [job.jobVersionId]))[0].n,
                  overlaps: (await sql(`SELECT COUNT(*)::int AS n FROM pipeline_task_attempts a JOIN pipeline_task_attempts b ON a.id < b.id
                      AND a.started_at < COALESCE(b.finished_at, NOW()) AND b.started_at < COALESCE(a.finished_at, NOW())
                    WHERE a.started_at >= $1 AND b.started_at >= $1`, [since]))[0].n,
                });
              },
            },
          );
          expect(result.code, result.text).toBe(0);
          expect(seen).toHaveLength(1);
          expect(seen[0]!.otherAttempts).toBe(0);
          expect(seen[0]!.pageJobAttempts).toBeGreaterThan(0);
          expect(seen[0]!.overlaps).toBe(0);
          // Later passes, with full scope and no page host, took the other job through.
          expect(await sql(`SELECT 1 FROM pipeline_task_attempts a JOIN pipeline_tasks t ON t.id = a.task_id WHERE t.payload->>'job_version_id' = $1`, [other.jobVersionId])).not.toHaveLength(0);
          const logsOf = passLogs(dir).map((name) => fs.readFileSync(path.join(dir, name), "utf8"));
          expect(logsOf.filter((text) => /PAGE READ/.test(text))).toHaveLength(1);
          expect(logsOf.at(-1)).not.toMatch(/PAGE READ/);
          await sql(`UPDATE canonical_jobs SET processing_state = 'MANUALLY_REMOVED', processing_status = 'MANUALLY_REMOVED' WHERE id = $1`, [other.canonicalJobId]);
          await retire();
        }, 600_000);

        it("a failed read in pass 1 interrupts only the gate task that made it: no other task's attempt count moves", async () => {
          const job = await seedPageJob("scoped-failed", "/http500");
          const other = await s().seedRoutableJob("scoped-failed-other", { workplaceType: "REMOTE", location: "London" });
          const counts = () => sql(`SELECT t.id::text AS id, t.task_type, t.status, t.attempt_count FROM pipeline_tasks t
              WHERE t.payload->>'job_version_id' <> $1 OR t.payload->>'job_version_id' IS NULL ORDER BY t.id`, [job.jobVersionId]);
          const before = await counts();
          const result = await run([...argv(), ...applying(logDir(), ["--allow-page-hosts=jobs.example.test", "--expect-page-reads=1"])], { workerPreloads: [provider(false), pagesByPath] });
          expect(result.code, result.text).toBe(1);
          // The tasks of every other job are as before, down to the attempt count; only the page-read job's tasks moved.
          const after = await counts();
          // The scoped pass seeded and claimed nothing of the other job: no task of it exists that did not exist before.
          expect(after.map((row: { id: string }) => row.id).sort()).toEqual((before as Array<{ id: string }>).map((row) => row.id).sort());
          const byId = new Map(after.map((row: { id: string }) => [row.id, row]));
          for (const row of before as Array<{ id: string; attempt_count: number; status: string }>) {
            expect(byId.get(row.id), row.id).toMatchObject({ attempt_count: row.attempt_count, status: row.status });
          }
          const running = await sql(`SELECT task_type, attempt_count FROM pipeline_tasks WHERE status = 'RUNNING' AND payload->>'job_version_id' = $1`, [job.jobVersionId]);
          expect(running).toEqual([{ task_type: "APPLY_HARD_GATES", attempt_count: 1 }]);
          await sql(`UPDATE canonical_jobs SET processing_state = 'MANUALLY_REMOVED', processing_status = 'MANUALLY_REMOVED' WHERE id = $1`, [other.canonicalJobId]);
          await retire();
        }, 600_000);

        // Copies a task row (a task the test needs in a given state; the run itself never writes pipeline_tasks).
        const cloneTask = async (taskId: string, over: { jobVersionId?: string; taskType?: string; status: string; attempts?: [number, number] }) => {
          await sql(`DROP TABLE IF EXISTS pg_temp.clone_task`);
          await sql(`CREATE TEMP TABLE clone_task AS SELECT * FROM pipeline_tasks WHERE id = $1`, [taskId]);
          await sql(`UPDATE clone_task SET id = gen_random_uuid(), task_key = task_key || ':clone-' || gen_random_uuid()::text, status = $1::text,
              task_type = COALESCE($2::text, task_type), payload = CASE WHEN $3::text IS NULL THEN payload ELSE jsonb_set(payload, '{job_version_id}', to_jsonb($3::text)) END,
              attempt_count = COALESCE($4::int, attempt_count), max_attempts = COALESCE($5::int, max_attempts),
              lease_id = CASE WHEN $1::text = 'RUNNING' THEN lease_id ELSE NULL END,
              lease_expires_at = CASE WHEN $1::text = 'RUNNING' THEN NOW() + INTERVAL '1 hour' ELSE NULL END,
              claimed_by = CASE WHEN $1::text = 'RUNNING' THEN claimed_by ELSE NULL END,
              available_at = NOW() + INTERVAL '1 day'`,
            [over.status, over.taskType ?? null, over.jobVersionId ?? null, over.attempts?.[0] ?? null, over.attempts?.[1] ?? null]);
          await sql(`INSERT INTO pipeline_tasks SELECT * FROM clone_task`);
          return (await sql(`SELECT id FROM clone_task`))[0].id as string;
        };
        const approvedArgs = (dir: string) => [...argv(), ...applying(dir, ["--allow-page-hosts=jobs.example.test", "--expect-page-reads=1"])];

        it("M1: the failure report lists only the RUNNING gate tasks of page-read jobs on the failing host; several of them are ambiguous", async () => {
          const job = await seedPageJob("m1-attribution", "/http500");
          expect((await run(approvedArgs(logDir()), { workerPreloads: [provider(false), pagesByPath] })).code).toBe(1);
          const [first] = await gateTask(job);
          const other = await s().seedRoutableJob("m1-other-job", { workplaceType: "REMOTE", location: "London" });
          // A RUNNING gate task of a job that is not a page-read job is also there at the stop: not listed, but counted.
          await cloneTask(first.id, { jobVersionId: other.jobVersionId, status: "RUNNING" });
          await sql(`UPDATE pipeline_tasks SET lease_expires_at = NOW() - INTERVAL '1 second' WHERE id = $1`, [first.id]);
          const dir = logDir();
          const second = await run(approvedArgs(dir), { workerPreloads: [provider(false), pagesByPath] });
          expect(second.code, second.text).toBe(1);
          const failure = report(dir).page_read_failure;
          expect(failure).toMatchObject({
            attribution: "one gate task of a page-read job on this host was RUNNING", job_ids: [job.canonicalJobId],
            other_running_gate_tasks_not_listed: 1, tasks: [{ task_id: first.id, job_id: job.canonicalJobId, attempt: 2 }],
          });
          expect(failure.tasks).toHaveLength(1);
          // Two RUNNING gate tasks for the page-read job itself: all listed, attribution ambiguous.
          await cloneTask(first.id, { status: "RUNNING" });
          await sql(`UPDATE pipeline_tasks SET lease_expires_at = NOW() - INTERVAL '1 second' WHERE id = $1`, [first.id]);
          const dir2 = logDir();
          expect((await run(approvedArgs(dir2), { workerPreloads: [provider(false), pagesByPath] })).code).toBe(1);
          const ambiguous = report(dir2).page_read_failure;
          expect(ambiguous.attribution).toBe("ambiguous: 2 gate tasks of page-read jobs on this host were RUNNING");
          expect(ambiguous.tasks.map((task: { job_id: string }) => task.job_id)).toEqual([job.canonicalJobId, job.canonicalJobId]);
          expect(ambiguous.job_ids).toEqual([job.canonicalJobId]);
          await retire();
        }, 600_000);

        it("M2: a low-attempt task of another stage is only a WARNING in the plan and the apply preamble; the run starts, also after a stop with an embedding in flight", async () => {
          const job = await seedPageJob("m2-other-stage", "/http500");
          expect((await run(approvedArgs(logDir()), { workerPreloads: [provider(false), pagesByPath] })).code).toBe(1);
          const [gate] = await gateTask(job);
          // The scenario of a stop with an embedding in flight: PUBLISH_EMBEDDING (3 attempts in all) RUNNING after one claim, 2 left.
          const embeddingId = await cloneTask(gate.id, { taskType: "PUBLISH_EMBEDDING", status: "RUNNING", attempts: [1, 3] });
          await sql(`UPDATE pipeline_tasks SET lease_expires_at = NOW() - INTERVAL '1 second' WHERE id IN ($1, $2)`, [embeddingId, gate.id]);
          const plan = await run(argv());
          expect(plan.text).toContain("WARNING other open tasks of the run's stages with fewer than 3 attempts left:");
          expect(plan.text).toContain("a further stop could leave each one failure from dead-letter");
          expect(plan.text).toContain(`PUBLISH_EMBEDDING task ${embeddingId} job ${job.canonicalJobId} status=RUNNING attempt_count=1 waits=0 max_attempts=3 attempts left=2`);
          const dir = logDir();
          const started = await run(approvedArgs(dir), { workerPreloads: [provider(false), pagesByPath] });
          expect(started.text).not.toContain("REFUSED");
          expect(started.text).toContain(`PUBLISH_EMBEDDING task ${embeddingId}`);
          expect(passLogs(dir)).not.toEqual([]);
          // A task of a type that is not one of the run's stages is not listed.
          await sql(`UPDATE pipeline_tasks SET task_type = 'FETCH_JOB_CONTENT', status = 'PENDING', lease_id = NULL, lease_expires_at = NULL WHERE id = $1`, [embeddingId]);
          expect((await run(argv())).text).not.toContain(`PUBLISH_EMBEDDING task ${embeddingId}`);
          // Without the arguments nothing is listed and nothing is refused.
          await sql(`UPDATE pipeline_tasks SET task_type = 'ROUTE_LANE' WHERE id = $1`, [embeddingId]);
          const plainDir = logDir();
          const plain = await run([...argv(), ...applying(plainDir)], { workerPreloads: [provider(false), pagesByPath] });
          expect(plain.text).not.toMatch(/attempts left|not approvable|REFUSED|WARNING/);
          await sql(`UPDATE pipeline_tasks SET status = 'COMPLETED' WHERE id = $1`, [embeddingId]);
          await retire();
        }, 600_000);

        it.each([
          ["a port", "https://jobs.example.test:8443/synthetic-port", "port"],
          ["http", "http://jobs.example.test/synthetic-http", "http (not https)"],
          ["an IP address", "https://203.0.113.9/synthetic-ip", "IP address"],
          ["a trailing dot", "https://jobs.example.test./synthetic-dot", "trailing dot"],
        ])("L1: a page-read job whose link has %s is listed as not approvable, and --apply with page hosts is refused", async (_label, link, issue) => {
          await retire();
          const job = await s().seedRoutableJob(`l1-${issue.replace(/\W/g, "")}`, { workplaceType: "", location: "London" });
          await sql(`UPDATE canonical_jobs SET workplace_type = NULL, canonical_url = $2, processing_state = 'RAW_STAGED', processing_status = 'RAW_STAGED', gate_decision = NULL WHERE id = $1`, [job.canonicalJobId, link]);
          const plan = await run(argv());
          expect(plan.text).toContain("jobs whose gate run would ask for a posting page=1");
          expect(plan.text).toContain(`not approvable: 1 job(s) whose link the guard can never allow (${issue}=1)`);
          expect(plan.text).toContain(`job ${job.canonicalJobId}: ${issue}`);
          const dir = logDir();
          const refused = await run(approvedArgs(dir), { workerPreloads: [provider(false), pagesByPath] });
          expect(refused.code).toBe(2);
          expect(refused.text).toContain(`REFUSED: 1 page-read job(s) have a link that --allow-page-hosts cannot approve (${job.canonicalJobId}: ${issue})`);
          expect(passLogs(dir)).toEqual([]);
          expect(refused.text).not.toMatch(/synthetic-/);
          await sql(`UPDATE canonical_jobs SET processing_state = 'MANUALLY_REMOVED', processing_status = 'MANUALLY_REMOVED' WHERE id = $1`, [job.canonicalJobId]);
        }, 300_000);

        it("condition 5: a successful read is stored as normal evidence, with work mode found (ENRICHED) or not found (GENUINELY_UNKNOWN)", async () => {
          for (const [pagePath, status, verdict, workplace] of [["/remote", "ENRICHED", "read ok", "REMOTE"], ["/nothing", "GENUINELY_UNKNOWN", "read ok", "UNKNOWN"]] as const) {
            const job = await seedPageJob(`successful-read-${status.toLowerCase()}`, pagePath);
            const dir = logDir();
            const result = await run(
              [...argv(), ...applying(dir, ["--allow-page-hosts=jobs.example.test", "--expect-page-reads=1"])],
              { workerPreloads: [provider(false), pagesByPath] },
            );
            expect(result.code, `${result.text}\n${passLogs(dir).map((name) => fs.readFileSync(path.join(dir, name), "utf8").slice(-2000)).join("\n")}`).toBe(0);
            expect(report(dir).page_read_failure).toBeNull();
            expect(report(dir).page_reads.jobs).toEqual([expect.objectContaining({
              id: job.canonicalJobId, enrichment_status: status, enrichment_source_type: "CANONICAL_PAGE", has_current_gate_result: true, verdict,
              request_outcomes: ["200"],
            })]);
            expect(await sql(`SELECT status, source_type, workplace_type FROM work_mode_enrichments WHERE canonical_job_id = $1`, [job.canonicalJobId]))
              .toEqual([{ status, source_type: "CANONICAL_PAGE", workplace_type: workplace }]);
            expect(await sql(`SELECT 1 FROM gate_decisions WHERE job_version_id = $1`, [job.jobVersionId])).not.toHaveLength(0);
            await retire();
          }
        }, 600_000);
      });
    });
  });
});
