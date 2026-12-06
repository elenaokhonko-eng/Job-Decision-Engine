import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { deactivateEmbeddingSpaces } from "../../../platform/persistence/matching/index.js";
import { deactivateStaleEmbeddingSpaces } from "../../../modules/matching/index.js";
import { runDeactivationCommand } from "../../../app/embeddingSpaceDeactivation/run.js";
import { runMigrations } from "../../../db/migrate.js";
import { KNOWN_PRODUCTION_BRANCH_ID } from "../../../db/migrationTarget.js";
import { isLocalPostgresConnectionString, pgConnectionConfig } from "../../../db/pgSsl.js";
import { resolveWorkspaceContext } from "../../../workspace/context.js";

// The deactivation command against a real PostgreSQL schema with invented spaces. A local server reports whatever
// neon.branch_id the session is given, so the identity checks run here as they are. The replay-target guard of the
// repository (it also wants the Neon database name) is replaced by a stub in all but one test.
const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "";
const skipReal = !databaseUrl || !isLocalPostgresConnectionString(databaseUrl);
if (process.env.REQUIRE_POSTGRES_INTEGRATION === "true" && skipReal) {
  throw new Error("CI must run the embedding space deactivation tests against its PostgreSQL service.");
}

const schema = `space_deact_${crypto.randomUUID().replaceAll("-", "")}`;
const REPLAY_BRANCH = "br-replay-copy-123";
const PRIMARY = { provider: "gemini", model: "gemini-embedding-001", dimensions: 768, normalization: "L2", distanceMetric: "COSINE" };
let admin: pg.Pool | undefined;
let pool: pg.Pool;
let workspaceId = "";

const urlFor = (branch: string | null): string => {
  const url = new URL(databaseUrl);
  url.searchParams.set("options", `-c search_path=${schema},public${branch ? ` -c neon.branch_id=${branch}` : ""}`);
  return url.toString();
};
const approveAny = () => undefined;
const replay = (branch: string | null = REPLAY_BRANCH, extra: Record<string, string> = {}) => ({
  REPLAY_DATABASE_URL: urlFor(branch), REPLAY_BRANCH_ID: REPLAY_BRANCH, ...extra,
});
const productionEnv = (branch: string | null = KNOWN_PRODUCTION_BRANCH_ID, extra: Record<string, string> = {}) => ({
  DATABASE_URL_UNPOOLED: urlFor(branch), ...extra,
});
const productionArgs = (workspace = workspaceId, branch = KNOWN_PRODUCTION_BRANCH_ID) => [
  "--target=production", "--confirm-production", `--confirm-workspace=${workspace}`, `--expect-branch=${branch}`,
];
const APPLY_ENV = { EMBEDDING_SPACE_DEACTIVATE_ALLOWED: "true" };
const run = (argv: string[], env: Record<string, string>) =>
  runDeactivationCommand(argv, env, { approveReplayTarget: approveAny, primary: () => PRIMARY });

async function space(provider: string, model: string, dimensions: number, over: { fallback?: boolean; active?: boolean } = {}): Promise<string> {
  return (await pool.query(
    `INSERT INTO embedding_spaces (workspace_id, space_key, provider, model, dimensions, is_fallback_space, active)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id::text`,
    [workspaceId, `s-${crypto.randomUUID()}`, provider, model, dimensions, over.fallback ?? false, over.active ?? true],
  )).rows[0].id;
}
const primarySpace = () => space(PRIMARY.provider, PRIMARY.model, PRIMARY.dimensions);
const staleSpace = (model = "text-embedding-004") => space(PRIMARY.provider, model, PRIMARY.dimensions);

/** A vector row; published (COMPLETED batch and item for a current input) or left unpublished. */
async function vector(spaceId: string, published: boolean): Promise<void> {
  const input = (await pool.query(
    `INSERT INTO embedding_inputs (workspace_id, input_key, source_type, source_id, content_text, content_hash)
     VALUES ($1, $2, 'JOB_VERSION', $3, 'Synthetic', $4) RETURNING id::text`,
    [workspaceId, `i-${crypto.randomUUID()}`, crypto.randomUUID(), crypto.randomUUID()],
  )).rows[0].id;
  const batch = (await pool.query(
    `INSERT INTO embedding_batches (workspace_id, embedding_space_id, batch_key, run_type, status, item_count, success_count, failure_count, completed_at)
     VALUES ($1, $2, $3, 'PRIMARY', $4, 1, 1, 0, NOW()) RETURNING id::text`,
    [workspaceId, spaceId, `b-${crypto.randomUUID()}`, published ? "COMPLETED" : "FAILED"],
  )).rows[0].id;
  await pool.query(
    `INSERT INTO embedding_batch_items (workspace_id, embedding_batch_id, embedding_input_id, status) VALUES ($1, $2, $3, $4)`,
    [workspaceId, batch, input, published ? "COMPLETED" : "FAILED"],
  );
  await pool.query(
    `INSERT INTO semantic_embeddings (workspace_id, embedding_space_id, embedding_input_id, embedding_batch_id, vector_dimensions, embedding_values, vector_checksum)
     VALUES ($1, $2, $3, $4, 4, ARRAY[0.1, 0.2, 0.3, 0.4]::DOUBLE PRECISION[], $5)`,
    [workspaceId, spaceId, input, batch, crypto.randomUUID()],
  );
}

/** Everything the command could touch: the whole table, the vectors and their batches. */
async function snapshot() {
  return {
    spaces: (await pool.query(`SELECT * FROM embedding_spaces WHERE workspace_id = $1 ORDER BY id`, [workspaceId])).rows,
    vectors: (await pool.query(`SELECT COUNT(*)::int AS n FROM semantic_embeddings WHERE workspace_id = $1`, [workspaceId])).rows[0].n,
    batches: (await pool.query(`SELECT COUNT(*)::int AS n FROM embedding_batches WHERE workspace_id = $1`, [workspaceId])).rows[0].n,
  };
}
const activeIds = async () =>
  (await pool.query(`SELECT id::text FROM embedding_spaces WHERE workspace_id = $1 AND active ORDER BY id`, [workspaceId])).rows.map((row) => row.id as string);

/** The statements every client sends while `work` runs. */
async function statementsOf(work: () => Promise<unknown>): Promise<string[]> {
  const spy = vi.spyOn(pg.Client.prototype, "query");
  try {
    await work();
    return spy.mock.calls.map((call) => {
      const first = call[0] as unknown;
      return String(typeof first === "string" ? first : (first as { text: string }).text).trim();
    });
  } finally {
    spy.mockRestore();
  }
}

const jsonOf = (lines: readonly string[]) => JSON.parse(lines.find((line) => line.startsWith("{"))!);

describe.skipIf(skipReal)("stale embedding space deactivation on a named database", () => {
  beforeAll(async () => {
    admin = new pg.Pool(pgConnectionConfig(databaseUrl));
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new pg.Pool({ ...pgConnectionConfig(databaseUrl), options: `-c search_path=${schema},public` });
    const client = await pool.connect();
    try {
      await runMigrations(client);
      workspaceId = (await resolveWorkspaceContext(client)).workspaceId;
    } finally {
      client.release();
    }
  }, 240_000);

  beforeEach(async () => {
    await pool.query(`DELETE FROM semantic_embeddings WHERE workspace_id = $1`, [workspaceId]);
    await pool.query(`DELETE FROM embedding_batch_items WHERE workspace_id = $1`, [workspaceId]);
    await pool.query(`DELETE FROM embedding_batches WHERE workspace_id = $1`, [workspaceId]);
    await pool.query(`DELETE FROM embedding_inputs WHERE workspace_id = $1`, [workspaceId]);
    await pool.query(`DELETE FROM embedding_spaces WHERE workspace_id = $1`, [workspaceId]);
  });

  afterAll(async () => {
    await pool?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  });

  it("a replay dry run writes nothing: one read-only transaction that is rolled back, with raw vectors per space reported", async () => {
    const primary = await primarySpace();
    const stale = await staleSpace();
    const unpublished = await staleSpace("with-unpublished-vector");
    await space("openai", "text-embedding-3-small", 1536, { fallback: true });
    await vector(primary, true);
    await vector(unpublished, false);
    const before = await snapshot();
    let result!: Awaited<ReturnType<typeof run>>;
    const statements = await statementsOf(async () => { result = await run(["--target", "replay"], replay()); });
    expect(result.exitCode).toBe(0);
    expect(await snapshot()).toEqual(before);
    expect(statements[0]).toBe("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY");
    expect(statements.at(-1)).toBe("ROLLBACK");
    for (const statement of statements.slice(2, -1)) {
      expect(statement.replace(/--[^\n]*/g, "").trim()).toMatch(/^SELECT\b/i);
      expect(statement).not.toMatch(/\bFOR UPDATE\b|\bUPDATE\s+embedding_spaces\b/i);
    }
    const text = result.lines.join("\n");
    expect(text).toContain(`target=replay branch=${REPLAY_BRANCH}`);
    expect(text).toContain("mode=DRY RUN");
    expect(text).not.toMatch(/localhost|127\.0\.0\.1|postgres:|jdec/);
    const report = jsonOf(result.lines);
    expect(report.dryRun).toBe(true);
    expect(report.before.activeNonFallbackCount).toBe(3);
    expect(report.before.staleSpaceIds).toEqual([stale]);
    expect(report.deactivatedSpaceIds).toEqual([]);
    const byId = Object.fromEntries(report.before.activeNonFallback.map((row: any) => [row.id, row]));
    expect(byId[primary]).toMatchObject({ role: "primary", publishedVectors: 1, rawVectors: 1 });
    expect(byId[unpublished]).toMatchObject({ role: "kept", publishedVectors: 0, rawVectors: 1 });
    expect(byId[stale]).toMatchObject({ role: "stale", publishedVectors: 0, rawVectors: 0 });
  });

  it("a production dry run prints the production branch and writes nothing", async () => {
    const primary = await primarySpace();
    await staleSpace();
    await vector(primary, true);
    const before = await snapshot();
    const result = await run(productionArgs(), productionEnv());
    expect(result.exitCode).toBe(0);
    expect(result.lines.join("\n")).toContain(`target=production branch=${KNOWN_PRODUCTION_BRANCH_ID}`);
    expect(result.lines.join("\n")).not.toMatch(/localhost|127\.0\.0\.1|postgres:|jdec/);
    expect(await snapshot()).toEqual(before);
  });

  it("replay refuses a connected branch that is not REPLAY_BRANCH_ID, and the production branch, before reading any space", async () => {
    await primarySpace();
    const before = await snapshot();
    for (const branch of ["br-some-other-branch-9", KNOWN_PRODUCTION_BRANCH_ID, null]) {
      let result!: Awaited<ReturnType<typeof run>>;
      const statements = await statementsOf(async () => { result = await run(["--target=replay", "--apply", `--confirm-workspace=${workspaceId}`], replay(branch, APPLY_ENV)); });
      expect(result.exitCode).toBe(1);
      expect(result.lines.join("\n")).toMatch(/not the replay branch|production branch/);
      expect(statements.some((statement) => /embedding_spaces|workspaces/.test(statement))).toBe(false);
    }
    expect(await snapshot()).toEqual(before);
  });

  it("the repository's own replay guard also runs, and refuses a database that is not the approved replay copy", async () => {
    await primarySpace();
    const result = await runDeactivationCommand(["--target=replay"], replay(), { primary: () => PRIMARY });
    expect(result.exitCode).toBe(1);
    expect(result.lines.join("\n")).toMatch(/not an approved replay branch/);
    expect(result.lines.join("\n")).not.toMatch(/localhost|127\.0\.0\.1|postgres:/);
  });

  it("production refuses a connection that reports another branch, before reading any space", async () => {
    await primarySpace();
    for (const branch of [REPLAY_BRANCH, null]) {
      let result!: Awaited<ReturnType<typeof run>>;
      const statements = await statementsOf(async () => { result = await run(productionArgs(), productionEnv(branch)); });
      expect(result.exitCode).toBe(1);
      expect(result.lines.join("\n")).toMatch(/not the production branch/);
      expect(statements.some((statement) => /embedding_spaces|workspaces/.test(statement))).toBe(false);
    }
  });

  it("production refuses a workspace id that is not the resolved one, for a dry run and for apply, and changes nothing", async () => {
    const primary = await primarySpace();
    await staleSpace();
    await vector(primary, true);
    const before = await snapshot();
    const wrong = crypto.randomUUID();
    const dry = await run(productionArgs(wrong), productionEnv());
    expect(dry.exitCode).toBe(1);
    expect(dry.lines.join("\n")).toMatch(/--confirm-workspace must equal/);
    const apply = await run([...productionArgs(wrong), "--apply"], productionEnv(KNOWN_PRODUCTION_BRANCH_ID, APPLY_ENV));
    expect(apply.exitCode).toBe(1);
    expect(await snapshot()).toEqual(before);
  });

  it("apply refuses without the environment switch and sends no statement", async () => {
    const primary = await primarySpace();
    await staleSpace();
    await vector(primary, true);
    const before = await snapshot();
    let result!: Awaited<ReturnType<typeof run>>;
    const statements = await statementsOf(async () => { result = await run([...productionArgs(), "--apply"], productionEnv()); });
    expect(result.exitCode).toBe(1);
    expect(result.lines.join("\n")).toMatch(/EMBEDDING_SPACE_DEACTIVATE_ALLOWED/);
    expect(statements).toEqual([]);
    expect(await snapshot()).toEqual(before);
  });

  it("apply flips exactly the stale space and nothing else changes (production target, one committed transaction)", async () => {
    const primary = await primarySpace();
    const fallback = await space("openai", "text-embedding-3-small", 1536, { fallback: true });
    const inactive = await space(PRIMARY.provider, "long-gone", 768, { active: false });
    const stale = await staleSpace();
    const published = await staleSpace("holds-published-vector");
    const unpublished = await staleSpace("holds-unpublished-vector");
    await vector(primary, true);
    await vector(published, true);
    await vector(unpublished, false);
    const before = await snapshot();
    let result!: Awaited<ReturnType<typeof run>>;
    const statements = await statementsOf(async () => {
      result = await run([...productionArgs(), "--apply"], productionEnv(KNOWN_PRODUCTION_BRANCH_ID, APPLY_ENV));
    });
    expect(result.exitCode).toBe(0);
    expect(statements[0]).toBe("BEGIN");
    expect(statements.at(-1)).toBe("COMMIT");
    expect(statements.filter((statement) => /^\s*(UPDATE|INSERT|DELETE)/i.test(statement))).toHaveLength(1);

    const after = await snapshot();
    expect(after.vectors).toBe(before.vectors);
    expect(after.batches).toBe(before.batches);
    expect(after.spaces).toHaveLength(before.spaces.length);
    const changed = after.spaces.filter((row, index) => JSON.stringify(row) !== JSON.stringify(before.spaces[index]));
    expect(changed.map((row) => row.id)).toEqual([stale]);
    expect(changed[0].active).toBe(false);
    expect({ ...changed[0], active: true }).toEqual(before.spaces.find((row) => row.id === stale));
    expect(await activeIds()).toEqual([primary, fallback, published, unpublished].sort());
    expect(await activeIds()).not.toContain(inactive);

    const report = jsonOf(result.lines);
    expect(report.dryRun).toBe(false);
    expect(report.deactivatedSpaceIds).toEqual([stale]);
    expect(report.before.activeNonFallbackCount).toBe(4);
    expect(report.after.activeNonFallbackCount).toBe(3);
    expect(report.after.staleSpaceIds).toEqual([]);

    // A second apply finds nothing left to do and changes nothing.
    const again = await run([...productionArgs(), "--apply"], productionEnv(KNOWN_PRODUCTION_BRANCH_ID, APPLY_ENV));
    expect(again.exitCode).toBe(0);
    expect(jsonOf(again.lines).deactivatedSpaceIds).toEqual([]);
    expect(await snapshot()).toEqual(after);
  });

  it("apply on a replay target works the same, with the typed workspace", async () => {
    const primary = await primarySpace();
    const stale = await staleSpace();
    await vector(primary, true);
    const result = await run(["--target=replay", "--apply", `--confirm-workspace=${workspaceId}`], replay(REPLAY_BRANCH, APPLY_ENV));
    expect(result.exitCode).toBe(0);
    expect(result.lines.join("\n")).toContain(`target=replay branch=${REPLAY_BRANCH}`);
    expect(await activeIds()).toEqual([primary]);
    expect(jsonOf(result.lines).deactivatedSpaceIds).toEqual([stale]);
  });

  it("a space with a published vector is never deactivated, and neither is one with any vector row", async () => {
    const primary = await primarySpace();
    const published = await staleSpace("a");
    const unpublished = await staleSpace("b");
    await vector(primary, true);
    await vector(published, true);
    await vector(unpublished, false);
    const before = await snapshot();
    const result = await run([...productionArgs(), "--apply"], productionEnv(KNOWN_PRODUCTION_BRANCH_ID, APPLY_ENV));
    expect(result.exitCode).toBe(0);
    expect(jsonOf(result.lines).deactivatedSpaceIds).toEqual([]);
    expect(await snapshot()).toEqual(before);
  });

  it("refuses, and changes nothing, when the configured primary is missing, inactive or empty", async () => {
    const stale = await staleSpace();
    const cases: Array<[string, () => Promise<void>]> = [
      ["missing", async () => undefined],
      ["inactive", async () => { const id = await primarySpace(); await vector(id, true); await pool.query(`UPDATE embedding_spaces SET active = FALSE WHERE id = $1`, [id]); }],
      ["empty", async () => { await primarySpace(); }],
    ];
    for (const [name, arrange] of cases) {
      await arrange();
      const before = await snapshot();
      const dry = await run(productionArgs(), productionEnv());
      expect(dry.exitCode, name).toBe(0);
      expect(jsonOf(dry.lines).before.refusedReason, name).toMatch(/primary/);
      expect(jsonOf(dry.lines).before.staleSpaceIds, name).toEqual([]);
      const applied = await run([...productionArgs(), "--apply"], productionEnv(KNOWN_PRODUCTION_BRANCH_ID, APPLY_ENV));
      expect(applied.exitCode, name).toBe(1);
      expect(applied.lines.join("\n"), name).toMatch(/Refusing to deactivate embedding spaces: .*primary/);
      expect(await snapshot(), name).toEqual(before);
      expect(await activeIds()).toContain(stale);
      await pool.query(`DELETE FROM semantic_embeddings WHERE workspace_id = $1`, [workspaceId]);
      await pool.query(`DELETE FROM embedding_batch_items WHERE workspace_id = $1`, [workspaceId]);
      await pool.query(`DELETE FROM embedding_batches WHERE workspace_id = $1`, [workspaceId]);
      await pool.query(`DELETE FROM embedding_spaces WHERE workspace_id = $1 AND id <> $2`, [workspaceId, stale]);
    }
  });

  it("uses the configured primary from the environment variables when none is injected", async () => {
    const saved = ["EMBEDDING_PRIMARY_PROVIDER", "EMBEDDING_PRIMARY_MODEL", "EMBEDDING_PRIMARY_DIMENSIONS"].map((key) => [key, process.env[key]] as const);
    for (const [key] of saved) delete process.env[key];
    try {
      const primary = await primarySpace();
      const stale = await staleSpace();
      await vector(primary, true);
      const result = await runDeactivationCommand(productionArgs(), productionEnv());
      expect(jsonOf(result.lines).before.staleSpaceIds).toEqual([stale]);
    } finally {
      for (const [key, value] of saved) if (value !== undefined) process.env[key] = value;
    }
  });

  // ---- Round 2: the guards of the UPDATE one by one, the lock, the timeouts, open batches, the environment file ----

  async function otherWorkspace(): Promise<string> {
    return (await pool.query(`INSERT INTO workspaces (workspace_key, display_name) VALUES ($1, 'Other workspace') RETURNING id::text`, [`other-${crypto.randomUUID()}`])).rows[0].id;
  }
  async function inWorkspace<T>(id: string, work: () => Promise<T>): Promise<T> {
    const saved = workspaceId;
    workspaceId = id;
    try { return await work(); } finally { workspaceId = saved; }
  }
  async function batch(spaceId: string, status: "PENDING" | "RUNNING" | "COMPLETED" | "FAILED"): Promise<string> {
    return (await pool.query(
      `INSERT INTO embedding_batches (workspace_id, embedding_space_id, batch_key, run_type, status, item_count, success_count, failure_count, completed_at)
       VALUES ($1, $2, $3, 'PRIMARY', $4, 1, 0, 0, $5) RETURNING id::text`,
      [workspaceId, spaceId, `b-${crypto.randomUUID()}`, status, status === "COMPLETED" || status === "FAILED" ? new Date() : null],
    )).rows[0].id;
  }
  const spaceActive = async (id: string) => (await pool.query(`SELECT active FROM embedding_spaces WHERE id = $1`, [id])).rows[0].active as boolean;
  const clientFor = async () => {
    const client = new pg.Client({ ...pgConnectionConfig(databaseUrl), options: `-c search_path=${schema},public` });
    client.on("error", () => undefined);
    await client.connect();
    return client;
  };

  describe("each guard of the UPDATE on its own (a stale list is given that the plan would never produce)", () => {
    it("a space that gained a vector after the plan was read is not deactivated", async () => {
      const primary = await primarySpace();
      const raced = await staleSpace();
      await vector(primary, true);
      await vector(raced, false); // the vector arrives after the dry read: the list below still names the space
      expect(await deactivateEmbeddingSpaces(pool, workspaceId, [raced], primary)).toEqual([]);
      expect(await spaceActive(raced)).toBe(true);
    });

    it("a fallback space is not deactivated", async () => {
      const primary = await primarySpace();
      const fallback = await space("openai", "text-embedding-3-small", 1536, { fallback: true });
      await vector(primary, true);
      expect(await deactivateEmbeddingSpaces(pool, workspaceId, [fallback], primary)).toEqual([]);
      expect(await spaceActive(fallback)).toBe(true);
    });

    it("the primary itself is not deactivated even if it is named", async () => {
      const primary = await primarySpace();
      const stale = await staleSpace();
      await vector(primary, true);
      // A primary that holds a published vector also holds a vector row, so the no-vector guard covers it too: this
      // guard cannot be told apart from that one by any data (an equivalent mutant, see the PR description).
      expect(await deactivateEmbeddingSpaces(pool, workspaceId, [primary, stale], primary)).toEqual([stale]);
      expect(await spaceActive(primary)).toBe(true);
    });

    it("nothing is deactivated unless the named primary is active, not a fallback and holds a published vector", async () => {
      const emptyPrimary = await primarySpace(); // no vector
      const stale = await staleSpace();
      expect(await deactivateEmbeddingSpaces(pool, workspaceId, [stale], emptyPrimary)).toEqual([]);
      const unpublishedOnly = await primarySpace();
      await vector(unpublishedOnly, false);
      expect(await deactivateEmbeddingSpaces(pool, workspaceId, [stale], unpublishedOnly)).toEqual([]);
      const fallbackWithVector = await space("openai", "text-embedding-3-small", 1536, { fallback: true });
      await vector(fallbackWithVector, true);
      expect(await deactivateEmbeddingSpaces(pool, workspaceId, [stale], fallbackWithVector)).toEqual([]);
      const inactivePrimary = await primarySpace();
      await vector(inactivePrimary, true);
      await pool.query(`UPDATE embedding_spaces SET active = FALSE WHERE id = $1`, [inactivePrimary]);
      expect(await deactivateEmbeddingSpaces(pool, workspaceId, [stale], inactivePrimary)).toEqual([]);
      expect(await spaceActive(stale)).toBe(true);
    });

    it("a space of another workspace is never touched, by the command or by a stale list", async () => {
      const primary = await primarySpace();
      const stale = await staleSpace();
      await vector(primary, true);
      const other = await otherWorkspace();
      const foreign = await inWorkspace(other, async () => ({ primary: await primarySpace(), stale: await staleSpace() }));
      await inWorkspace(other, () => vector(foreign.primary, true));
      // The list names the other workspace's stale space; the primary is this workspace's.
      expect(await deactivateEmbeddingSpaces(pool, workspaceId, [foreign.stale], primary)).toEqual([]);
      expect(await spaceActive(foreign.stale)).toBe(true);
      // A list that names the other workspace's primary and stale space against that workspace\x27s own primary but with this workspace id.
      expect(await deactivateEmbeddingSpaces(pool, workspaceId, [foreign.stale], foreign.primary)).toEqual([]);
      // The command, run for this workspace, changes only this workspace.
      const result = await run([...productionArgs(), "--apply"], productionEnv(KNOWN_PRODUCTION_BRANCH_ID, APPLY_ENV));
      expect(result.exitCode).toBe(0);
      expect(await spaceActive(stale)).toBe(false);
      expect(await spaceActive(foreign.stale)).toBe(true);
      expect(await spaceActive(foreign.primary)).toBe(true);
    });

    it("a space with a PENDING or RUNNING batch is not deactivated and is reported as blocked; COMPLETED and FAILED batches do not block", async () => {
      const primary = await primarySpace();
      const pending = await staleSpace("p");
      const running = await staleSpace("r");
      const done = await staleSpace("c");
      const failed = await staleSpace("f");
      await vector(primary, true);
      await batch(pending, "PENDING");
      await batch(running, "RUNNING");
      await batch(done, "COMPLETED");
      await batch(failed, "FAILED");
      expect(await deactivateEmbeddingSpaces(pool, workspaceId, [pending, running], primary)).toEqual([]);
      const dry = await run(productionArgs(), productionEnv());
      const rows = Object.fromEntries(jsonOf(dry.lines).before.activeNonFallback.map((row: any) => [row.id, row]));
      expect(rows[pending]).toMatchObject({ role: "blocked", openBatches: 1 });
      expect(rows[running]).toMatchObject({ role: "blocked", openBatches: 1 });
      expect(rows[done].role).toBe("stale");
      expect(rows[failed].role).toBe("stale");
      const applied = await run([...productionArgs(), "--apply"], productionEnv(KNOWN_PRODUCTION_BRANCH_ID, APPLY_ENV));
      expect(jsonOf(applied.lines).deactivatedSpaceIds).toEqual([done, failed].sort());
      expect(await spaceActive(pending)).toBe(true);
      expect(await spaceActive(running)).toBe(true);
    });
  });

  describe("two sessions", () => {
    it("apply waits for a session that is writing a vector into the candidate (FOR UPDATE) and then keeps the space", async () => {
      const primary = await primarySpace();
      const candidate = await staleSpace();
      await vector(primary, true);
      const batchId = await batch(candidate, "COMPLETED");
      const inputId = (await pool.query(
        `INSERT INTO embedding_inputs (workspace_id, input_key, source_type, source_id, content_text, content_hash)
         VALUES ($1, $2, 'JOB_VERSION', $3, 'Synthetic', $4) RETURNING id::text`,
        [workspaceId, `i-${crypto.randomUUID()}`, crypto.randomUUID(), crypto.randomUUID()],
      )).rows[0].id;
      const writer = await clientFor();
      const applier = await clientFor();
      try {
        await writer.query("BEGIN");
        await writer.query(
          `INSERT INTO semantic_embeddings (workspace_id, embedding_space_id, embedding_input_id, embedding_batch_id, vector_dimensions, embedding_values, vector_checksum)
           VALUES ($1, $2, $3, $4, 4, ARRAY[0.1, 0.2, 0.3, 0.4]::DOUBLE PRECISION[], $5)`,
          [workspaceId, candidate, inputId, batchId, crypto.randomUUID()],
        );
        await applier.query("BEGIN");
        const applying = deactivateStaleEmbeddingSpaces(applier, workspaceId, PRIMARY, { lockTimeoutMs: 20_000, statementTimeoutMs: 60_000 });
        let waited = false;
        for (let attempt = 0; attempt < 100 && !waited; attempt++) {
          waited = ((await pool.query(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%FOR UPDATE%'`)).rowCount ?? 0) >= 1;
          if (!waited) await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(waited).toBe(true);
        await writer.query("COMMIT");
        const report = await applying;
        await applier.query("COMMIT");
        expect(report.deactivatedSpaceIds).toEqual([]);
        expect(await spaceActive(candidate)).toBe(true);
        expect((await pool.query(`SELECT COUNT(*)::int AS n FROM semantic_embeddings WHERE embedding_space_id = $1`, [candidate])).rows[0].n).toBe(1);
      } finally {
        await writer.query("ROLLBACK").catch(() => undefined);
        await applier.query("ROLLBACK").catch(() => undefined);
        await writer.end();
        await applier.end();
      }
    }, 30_000);

    it("apply refuses cleanly and writes nothing when another session holds the lock past the lock timeout", async () => {
      const primary = await primarySpace();
      await staleSpace();
      await vector(primary, true);
      const before = await snapshot();
      const holder = await clientFor();
      const applier = await clientFor();
      try {
        await holder.query("BEGIN");
        await holder.query(`SELECT id FROM embedding_spaces WHERE workspace_id = $1 AND active = TRUE FOR UPDATE`, [workspaceId]);
        await applier.query("BEGIN");
        await expect(deactivateStaleEmbeddingSpaces(applier, workspaceId, PRIMARY, { lockTimeoutMs: 300, statementTimeoutMs: 60_000 }))
          .rejects.toThrow(/^Refusing to apply: .*locked by another session.*nothing was written/);
        await applier.query("ROLLBACK");
      } finally {
        await holder.query("ROLLBACK").catch(() => undefined);
        await applier.query("ROLLBACK").catch(() => undefined);
        await holder.end();
        await applier.end();
      }
      expect(await snapshot()).toEqual(before);
    }, 30_000);

    it("the command sets its timeouts inside the apply transaction only", async () => {
      const primary = await primarySpace();
      await staleSpace();
      await vector(primary, true);
      const statements = await statementsOf(async () => { await run([...productionArgs(), "--apply"], productionEnv(KNOWN_PRODUCTION_BRANCH_ID, APPLY_ENV)); });
      const index = statements.findIndex((statement) => /set_config\('lock_timeout'.*TRUE/s.test(statement));
      expect(index).toBeGreaterThan(statements.indexOf("BEGIN"));
      expect(index).toBeLessThan(statements.findIndex((statement) => /FOR UPDATE/.test(statement)));
    });
  });

  describe("operator-facing output and the environment file", () => {
    it("the dry run states which configured primary it used and its published vectors", async () => {
      const primary = await primarySpace();
      await vector(primary, true);
      await vector(primary, true);
      const result = await run(productionArgs(), productionEnv());
      expect(result.lines.join("\n")).toContain(
        `configured primary (from this environment): provider=gemini model=gemini-embedding-001 dimensions=768 normalization=L2 metric=COSINE space=${primary} publishedVectors=2`,
      );
      expect(jsonOf(result.lines).before.configuredPrimary).toEqual({ ...PRIMARY, spaceId: primary, publishedVectors: 2 });
      await pool.query(`DELETE FROM semantic_embeddings WHERE workspace_id = $1`, [workspaceId]);
      const empty = await run(productionArgs(), productionEnv());
      expect(empty.lines.join("\n")).toMatch(/space=\S+ publishedVectors=0/);
    });

    it("a space whose normalization or metric differs is not taken for the primary", async () => {
      const primary = await primarySpace();
      await vector(primary, true);
      const other = await staleSpace("other-normalization");
      await pool.query(`UPDATE embedding_spaces SET distance_metric = 'DOT' WHERE id = $1`, [other]);
      const dry = await run(productionArgs(), productionEnv());
      const rows = Object.fromEntries(jsonOf(dry.lines).before.activeNonFallback.map((row: any) => [row.id, row]));
      expect(rows[primary].role).toBe("primary");
      expect(rows[other].role).toBe("stale");
    });

    it("a missing workspace membership gives a clear message without a host or a secret", async () => {
      const saved = process.env.WORKSPACE_KEY;
      process.env.WORKSPACE_KEY = "no-such-workspace";
      try {
        const result = await run(productionArgs(), productionEnv());
        expect(result.exitCode).toBe(1);
        const text = result.lines.join("\n");
        expect(text).toMatch(/no active membership for the configured WORKSPACE_KEY/);
        expect(text).not.toMatch(/localhost|127\.0\.0\.1|postgres:|jdec|no-such-workspace/);
      } finally {
        if (saved === undefined) delete process.env.WORKSPACE_KEY; else process.env.WORKSPACE_KEY = saved;
      }
    });

    it("the script ignores EMBEDDING_SPACE_DEACTIVATE_ALLOWED from .env, and honours it from the real environment", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jde-space-env-"));
      try {
        fs.writeFileSync(path.join(dir, ".env"), "EMBEDDING_SPACE_DEACTIVATE_ALLOWED=true\n");
        fs.writeFileSync(path.join(dir, ".env.local"), "EMBEDDING_SPACE_DEACTIVATE_ALLOWED=true\n");
        const script = path.resolve("scripts/deactivate_stale_embedding_spaces.ts");
        const tsx = path.resolve("node_modules/tsx/dist/cli.mjs");
        const base: NodeJS.ProcessEnv = { ...process.env };
        for (const key of ["EMBEDDING_SPACE_DEACTIVATE_ALLOWED", "REPLAY_DATABASE_URL", "REPLAY_BRANCH_ID", "DATABASE_URL", "DATABASE_URL_UNPOOLED"]) delete base[key];
        const argv = [tsx, script, "--target=replay", "--apply", `--confirm-workspace=${crypto.randomUUID()}`];
        const fromFile = spawnSync(process.execPath, argv, { cwd: dir, env: base, encoding: "utf8", timeout: 90_000 });
        expect(fromFile.status).toBe(1);
        expect(fromFile.stderr).toMatch(/EMBEDDING_SPACE_DEACTIVATE_ALLOWED=true in the environment of this run, not in a file/);
        const fromEnvironment = spawnSync(process.execPath, argv, { cwd: dir, env: { ...base, EMBEDDING_SPACE_DEACTIVATE_ALLOWED: "true" }, encoding: "utf8", timeout: 90_000 });
        expect(fromEnvironment.status).toBe(1);
        expect(fromEnvironment.stderr).toMatch(/REPLAY_DATABASE_URL/);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }, 120_000);
  });

});
