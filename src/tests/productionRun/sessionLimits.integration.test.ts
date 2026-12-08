import { afterEach, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import pg from "pg";
import { isLocalPostgresConnectionString, pgConnectionConfig } from "../../db/pgSsl.js";
import {
  applyProcessSettings,
  RUN_IDLE_IN_TRANSACTION_TIMEOUT_MS,
  RUN_LOCK_TIMEOUT_MS,
  runSessionOptions,
} from "../../app/productionRun/settings.js";

const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "";
const skipReal = !databaseUrl || !isLocalPostgresConnectionString(databaseUrl);

describe.skipIf(skipReal)("session limits of the production run (PostgreSQL)", () => {
  const open: pg.Pool[] = [];
  let restore: (() => void) | undefined;

  afterEach(async () => {
    restore?.();
    restore = undefined;
    await Promise.all(open.splice(0).map((pool) => pool.end()));
  });

  /** Opens a pool the way the application does (pgConnectionConfig) after the run's settings are applied. */
  function poolUnderRunSettings(override?: string): pg.Pool {
    restore = applyProcessSettings(process.env);
    if (override) process.env.PGOPTIONS = override;
    const pool = new pg.Pool({ ...pgConnectionConfig(databaseUrl), max: 2 });
    open.push(pool);
    return pool;
  }

  it("gives a session opened under the run's settings the two limits", async () => {
    const pool = poolUnderRunSettings();
    const { rows } = await pool.query<{ idle: string; lock: string }>(
      `SELECT current_setting('idle_in_transaction_session_timeout') AS idle, current_setting('lock_timeout') AS lock`,
    );
    expect(rows[0]).toEqual({ idle: "2min", lock: "20s" });
    expect(RUN_IDLE_IN_TRANSACTION_TIMEOUT_MS).toBe(120_000);
    expect(RUN_LOCK_TIMEOUT_MS).toBe(20_000);
  });

  it("ends a session that is left idle in a transaction", async () => {
    const pool = poolUnderRunSettings(runSessionOptions(1_000, 20_000));
    const client = await pool.connect();
    client.on("error", () => undefined); // the server closes this connection on purpose
    await client.query("BEGIN");
    await client.query("SELECT 1");
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    const error = await client.query("SELECT 1").then(() => null, (caught: unknown) => caught);
    expect(error).toBeTruthy();
    client.release(true);
    // The server ended it: a new session works and the idle one is gone.
    const { rows } = await pool.query(`SELECT 1 AS ok`);
    expect(rows[0].ok).toBe(1);
  }, 30_000);

  it("fails a lock wait after the lock limit", async () => {
    const table = `session_limit_${crypto.randomUUID().replaceAll("-", "")}`;
    const setup = new pg.Pool(pgConnectionConfig(databaseUrl));
    open.push(setup);
    await setup.query(`CREATE TABLE ${table} (id int PRIMARY KEY)`);
    await setup.query(`INSERT INTO ${table} VALUES (1)`);
    const holder = await setup.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(`SELECT * FROM ${table} WHERE id = 1 FOR UPDATE`);
      const pool = poolUnderRunSettings(runSessionOptions(120_000, 400));
      const startedAt = Date.now();
      const error = await pool.query(`UPDATE ${table} SET id = id WHERE id = 1`).then(() => null, (caught: unknown) => caught);
      expect((error as { code?: string }).code).toBe("55P03");
      expect(Date.now() - startedAt).toBeLessThan(5_000);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
      await setup.query(`DROP TABLE ${table}`);
    }
  }, 30_000);
});
