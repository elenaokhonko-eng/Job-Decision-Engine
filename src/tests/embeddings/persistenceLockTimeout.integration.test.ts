import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import pg from "pg";
import dotenv from "dotenv";

const providerHook = vi.hoisted(() => ({ beforeAnswer: async () => {} }));

vi.mock("../../services/agent.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../services/agent.js")>();
  const { batchEmbeddingFromPerInput } = await import("../fixtures/embeddingBatchMock.js");
  return {
    ...actual,
    generateEmbeddingsWithProviderAndModel: batchEmbeddingFromPerInput(async () => {
      await providerHook.beforeAnswer();
      return [1, 0, 0, 0];
    }),
  };
});

import { runMigrations } from "../../db/migrate.js";
import { isLocalPostgresConnectionString, pgConnectionConfig } from "../../db/pgSsl.js";
import { EmbeddingPersistenceStalledError, runEmbeddingBatch } from "../../embeddings/batchCoordinator.js";
import { resolveWorkspaceContext, type WorkspaceContext } from "../../workspace/context.js";

dotenv.config();
dotenv.config({ path: ".env.local" });

const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "";
const skipReal = !databaseUrl || !isLocalPostgresConnectionString(databaseUrl);

describe.skipIf(skipReal)("embedding persistence waits (PostgreSQL)", () => {
  let pool: pg.Pool;
  let client: pg.PoolClient;
  let blocker: pg.PoolClient;
  let schemaName = "";
  let context: WorkspaceContext;
  let spaceId = "";
  const inputIds: string[] = [];

  beforeAll(async () => {
    pool = new pg.Pool(pgConnectionConfig(databaseUrl));
    client = await pool.connect();
    schemaName = `persist_lock_${crypto.randomUUID().replaceAll("-", "")}`;
    await client.query(`CREATE SCHEMA ${schemaName}`);
    await client.query(`SET search_path TO ${schemaName}, public`);
    await runMigrations(client);
    context = await resolveWorkspaceContext(client);
    const space = await client.query<{ id: string }>(
      `INSERT INTO embedding_spaces (workspace_id, space_key, provider, model, dimensions, normalization, distance_metric, is_fallback_space, active)
       VALUES ($1, $2, 'openai', 'fixture-lock-test', 4, 'L2', 'COSINE', FALSE, TRUE) RETURNING id::text AS id`,
      [context.workspaceId, `persist-lock-${crypto.randomUUID()}`],
    );
    spaceId = space.rows[0].id;
    for (let index = 0; index < 3; index += 1) {
      const row = await client.query<{ id: string }>(
        `INSERT INTO embedding_inputs (workspace_id, input_key, source_type, source_id, content_text, content_hash, created_at)
         VALUES ($1, $2, 'JOB_REQUIREMENT', $3, $4, $5, NOW() + make_interval(secs => $6::int)) RETURNING id::text AS id`,
        [context.workspaceId, `fixture-${crypto.randomUUID()}`, crypto.randomUUID(), `fixture text ${index}`, `hash-${index}`, index],
      );
      inputIds.push(row.rows[0].id);
    }
    blocker = await pool.connect();
    await blocker.query(`SET search_path TO ${schemaName}, public`);
  }, 120_000);

  afterAll(async () => {
    await blocker?.query("ROLLBACK").catch(() => undefined);
    blocker?.release();
    if (client) {
      await client.query("RESET search_path").catch(() => undefined);
      if (schemaName) await client.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`).catch(() => undefined);
      client.release();
    }
    await pool?.end();
  });

  it("fails as an operational error when another session holds a lock the write needs, then recovers once it is released", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    // While the provider answers, another session takes the row lock the second item's foreign-key check
    // needs, and never lets go. (The batch and its items were created before this point.)
    let locked = false;
    providerHook.beforeAnswer = async () => {
      if (locked) return;
      locked = true;
      await blocker.query("BEGIN");
      await blocker.query(`SELECT id FROM embedding_inputs WHERE id = $1 FOR UPDATE`, [inputIds[1]]);
    };

    const startedAt = Date.now();
    const stalled = await runEmbeddingBatch(
      spaceId, "persist-lock-batch-1", "PRIMARY", 50, inputIds, undefined, undefined, client,
      { context, persistenceLockTimeoutMs: 400, persistenceStatementTimeoutMs: 5_000 },
    ).catch((error: unknown) => error);
    const elapsedMs = Date.now() - startedAt;

    expect(stalled).toBeInstanceOf(EmbeddingPersistenceStalledError);
    expect(elapsedMs).toBeLessThan(10_000);

    const items = await client.query<{ embedding_input_id: string; status: string }>(
      `SELECT embedding_input_id::text, status FROM embedding_batch_items ORDER BY embedding_input_id`,
    );
    const byInput = new Map(items.rows.map((row) => [row.embedding_input_id, row.status]));
    expect(byInput.get(inputIds[0])).toBe("COMPLETED");
    expect(byInput.get(inputIds[1])).toBe("FAILED");
    expect(byInput.get(inputIds[2])).toBe("PENDING"); // never tried: stays pending, not failed
    const batch = await client.query<{ status: string; success_count: number; failure_count: number }>(
      `SELECT status, success_count, failure_count FROM embedding_batches WHERE batch_key = 'persist-lock-batch-1'`,
    );
    expect(batch.rows[0]).toMatchObject({ status: "FAILED", success_count: 1, failure_count: 1 });

    // The caller's own settings are back, and nothing was stored for the failed item.
    const settings = await client.query<{ lock: string; statement: string }>(
      `SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement`,
    );
    expect(settings.rows[0]).toEqual({ lock: "0", statement: "0" });
    const stored = await client.query(`SELECT embedding_input_id::text FROM semantic_embeddings WHERE embedding_space_id = $1`, [spaceId]);
    expect(stored.rows.map((row) => row.embedding_input_id)).toEqual([inputIds[0]]);

    providerHook.beforeAnswer = async () => {};
    // Released: the next run does the remaining inputs.
    await blocker.query("ROLLBACK");
    const retry = await runEmbeddingBatch(
      spaceId, "persist-lock-batch-2", "PRIMARY", 50, inputIds, undefined, undefined, client, { context },
    );
    // Items of a FAILED batch are not published (v_published_semantic_embeddings reads COMPLETED batches only), so all three are redone.
    expect(retry.succeeded).toBe(3);
    expect(retry.failed).toBe(0);
  }, 60_000);

  it("also bounds the wait when the lock is already held while the batch and its items are created", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const extra = await client.query<{ id: string }>(
      `INSERT INTO embedding_inputs (workspace_id, input_key, source_type, source_id, content_text, content_hash)
       VALUES ($1, $2, 'JOB_REQUIREMENT', $3, 'fixture text extra', 'hash-extra') RETURNING id::text AS id`,
      [context.workspaceId, `fixture-${crypto.randomUUID()}`, crypto.randomUUID()],
    );
    await blocker.query("BEGIN");
    await blocker.query(`SELECT id FROM embedding_inputs WHERE id = $1 FOR UPDATE`, [extra.rows[0].id]);
    const startedAt = Date.now();
    const error = await runEmbeddingBatch(
      spaceId, "persist-lock-batch-3", "PRIMARY", 50, [extra.rows[0].id], undefined, undefined, client,
      { context, persistenceLockTimeoutMs: 400, persistenceStatementTimeoutMs: 5_000 },
    ).catch((caught: unknown) => caught);
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect((error as { code?: string }).code).toBe("55P03");
    await blocker.query("ROLLBACK");
    const settings = await client.query<{ lock: string }>(`SELECT current_setting('lock_timeout') AS lock`);
    expect(settings.rows[0].lock).toBe("0");
  }, 60_000);
});
