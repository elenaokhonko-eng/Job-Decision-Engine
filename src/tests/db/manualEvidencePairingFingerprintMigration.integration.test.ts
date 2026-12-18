import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";

import { runMigrations } from "../../db/migrate.js";
import { isLocalPostgresConnectionString, pgConnectionConfig } from "../../db/pgSsl.js";

// Migration 130 on real PostgreSQL, in its own schema; invented rows only.
const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "";
const skipReal = !databaseUrl || !isLocalPostgresConnectionString(databaseUrl);
const FILE = "130_manual_evidence_pairing_requirements_fingerprint.sql";

/** The rollback statements exactly as the migration's header documents them. */
function documentedReversal(): string[] {
  const header = fs.readFileSync(path.join(process.cwd(), "migrations", FILE), "utf8").split(/\r?\n/);
  return header.filter((line) => /^--   (DROP|DELETE|ALTER) /.test(line)).map((line) => line.slice(5));
}

describe.skipIf(skipReal)("migration 130: pairing keyed on requirement content (PostgreSQL)", { timeout: 180_000 }, () => {
  const schema = `m130_${randomUUID().replaceAll("-", "")}`;
  let pool: pg.Pool;
  let client: pg.PoolClient;
  const ids = { ws: randomUUID(), version: randomUUID(), set: randomUUID(), profile: randomUUID() };
  const fingerprint = (char: string) => char.repeat(64);

  const insert = (fingerprintValue: string | null, status = "COMPLETED") => client.query(
    `INSERT INTO manual_evidence_pairings
       (workspace_id, job_version_id, requirement_set_id, profile_version_id, method, requirements_fingerprint, status, pairs, error_message)
     VALUES ($1,$2,$3,$4,'m',$5,$6,'[]'::jsonb,$7)`,
    [ids.ws, ids.version, ids.set, ids.profile, fingerprintValue, status, status === "FAILED" ? "boom" : null]);
  const count = async () => Number((await client.query<{ n: string }>(`SELECT count(*) AS n FROM manual_evidence_pairings`)).rows[0]!.n);

  beforeAll(async () => {
    pool = new pg.Pool(pgConnectionConfig(databaseUrl));
    client = await pool.connect();
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path TO ${schema}, public`);
    await runMigrations(client);
  }, 180_000);

  afterAll(async () => {
    await client.query("RESET search_path").catch(() => undefined);
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
    client.release();
    await pool.end();
  });

  it("keeps an old unfingerprinted row beside new rows and refuses only a repeated fingerprint", async () => {
    await insert(null);
    await insert(fingerprint("a"));
    await insert(fingerprint("b"));
    expect(await count()).toBe(3);
    await expect(insert(fingerprint("a"))).rejects.toMatchObject({ code: "23505" });
    await expect(insert("not-a-fingerprint")).rejects.toMatchObject({ code: "23514" });
  });

  it("rolls back with the documented statements, keeping the old row and restoring the five-column key", async () => {
    const statements = documentedReversal();
    expect(statements.length).toBeGreaterThanOrEqual(4);
    for (const statement of statements) await client.query(statement);
    const columns = (await client.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'manual_evidence_pairings'`, [schema])).rows;
    expect(columns.map((column) => column.column_name)).not.toContain("requirements_fingerprint");
    expect(await count()).toBe(1);
    await expect(client.query(
      `INSERT INTO manual_evidence_pairings (workspace_id, job_version_id, requirement_set_id, profile_version_id, method, status)
       VALUES ($1,$2,$3,$4,'m','COMPLETED')`, [ids.ws, ids.version, ids.set, ids.profile])).rejects.toMatchObject({ code: "23505" });
  });
});
