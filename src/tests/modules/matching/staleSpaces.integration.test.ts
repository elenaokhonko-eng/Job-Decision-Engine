import crypto from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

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
const PRIMARY = { provider: "gemini", model: "gemini-embedding-001", dimensions: 768 };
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
});
