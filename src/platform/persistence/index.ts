/** Database sessions. The module repositories are in the folders beside this file and are not exported from here. */
import pg from "pg";

export interface SessionQueryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

export interface SessionIdentity {
  databaseName: string | null;
  branchId: string | null;
}

/**
 * Runs `work` inside one READ ONLY transaction that is always rolled back, in a session that is itself set read only, so
 * nothing the session does can write even outside that transaction. Give it a direct endpoint: a session setting on a
 * transaction pooler would outlive the caller. `approve` receives the connected database and branch before anything else
 * is read, and throws to refuse them.
 */
export async function withReadOnlySession<T>(
  connection: pg.ClientConfig,
  approve: (identity: SessionIdentity) => void,
  work: (db: SessionQueryable) => Promise<T>,
): Promise<T> {
  const client = new pg.Client(connection);
  // A dropped connection fails the pending query; unhandled, the event would print the address it was connected to.
  client.on("error", () => undefined);
  await client.connect();
  try {
    await client.query("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY");
    await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    try {
      const { rows } = await client.query(
        "SELECT current_database() AS database_name, current_setting('neon.branch_id', TRUE) AS branch_id",
      );
      approve({ databaseName: rows[0]?.database_name ?? null, branchId: rows[0]?.branch_id ?? null });
      return await work(client);
    } finally {
      await client.query("ROLLBACK");
    }
  } finally {
    await client.end();
  }
}

/**
 * Runs `work` inside one transaction that is committed only when `commit` is true and `work` returns; a refusal by
 * `approve` or any error rolls it back. `approve` receives the connected database and branch before anything else is
 * read, and throws to refuse them. For a command that must be a dry run unless told otherwise. Give it a direct endpoint.
 */
export async function withTransactionSession<T>(
  connection: pg.ClientConfig,
  approve: (identity: SessionIdentity) => void,
  work: (db: SessionQueryable) => Promise<T>,
  commit: boolean,
): Promise<T> {
  const client = new pg.Client(connection);
  client.on("error", () => undefined);
  await client.connect();
  try {
    await client.query("BEGIN");
    try {
      const { rows } = await client.query(
        "SELECT current_database() AS database_name, current_setting('neon.branch_id', TRUE) AS branch_id",
      );
      approve({ databaseName: rows[0]?.database_name ?? null, branchId: rows[0]?.branch_id ?? null });
      const result = await work(client);
      await client.query(commit ? "COMMIT" : "ROLLBACK");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  } finally {
    await client.end();
  }
}

/** The host and port the driver itself will connect to for these settings. Opens nothing. */
export function databaseEndpoint(connection: pg.ClientConfig): { host: string; port: number } {
  const { host, port } = new pg.Client(connection) as unknown as { host: string; port: number };
  return { host, port };
}

/** The migrations the database records as applied; null when it keeps no such record. Reads only. */
export async function selectAppliedMigrations(db: SessionQueryable): Promise<string[] | null> {
  const { rows: found } = await db.query("SELECT to_regclass('schema_migrations') IS NOT NULL AS present");
  if (!found[0]?.present) return null;
  const { rows } = await db.query("SELECT version FROM schema_migrations");
  return rows.map((row) => String(row.version));
}
