/**
 * The profile module's preference repository: every statement on the revisioned, audited, per-user preference store
 * (`workspace_user_preference_*`, owner `profile`). It holds no rule: the module validates and decides, this file
 * reads and writes rows.
 */
import type pg from 'pg';

/** A connection that is already checked out, normally inside a transaction. */
export type ProfileClient = pg.PoolClient;
/** A pool or a checked-out connection. */
export type ProfileDb = pg.Pool | pg.PoolClient;

export interface PreferenceActiveRow {
  preference_domain: string;
  revision_id: string;
  schema_version: string;
  preference_value: unknown;
  preference_hash: string;
}

export interface PreferenceRevisionRow {
  preference_domain: string;
  revision_id: string;
  revision_number: number;
  preference_hash: string;
  preference_value: unknown;
}

export interface WorkspaceUserKey {
  readonly workspaceId: string;
  readonly userId: string;
}

function isPool(value: ProfileDb): value is pg.Pool {
  return typeof (value as pg.Pool).connect === 'function' && !('release' in value);
}

/** Runs `work` on a connection: the one given, or one taken from the pool and released afterwards. */
export async function withProfileClient<T>(db: ProfileDb, work: (client: ProfileClient) => Promise<T>): Promise<T> {
  if (!isPool(db)) return work(db);
  const client = await db.connect();
  try {
    return await work(client);
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/** Every active revision of the user, with its value. */
export async function selectActivePreferenceRows(client: ProfileClient, key: WorkspaceUserKey): Promise<PreferenceActiveRow[]> {
  const { rows } = await client.query<PreferenceActiveRow>(
    `SELECT active.preference_domain,
            revision.id AS revision_id,
            revision.schema_version,
            revision.preference_value,
            revision.preference_hash
     FROM workspace_user_preference_active_versions AS active
     JOIN workspace_user_preference_revisions AS revision
       ON revision.workspace_id = active.workspace_id
      AND revision.user_id = active.user_id
      AND revision.preference_domain = active.preference_domain
      AND revision.id = active.revision_id
     WHERE active.workspace_id = $1
       AND active.user_id = $2
     ORDER BY active.preference_domain ASC`,
    [key.workspaceId, key.userId],
  );
  return rows;
}

/** The active revisions of the given domains, optionally locking the active rows. */
export async function selectActiveRevisionsOfDomains(
  client: ProfileClient,
  key: WorkspaceUserKey,
  domains: readonly string[],
  options: { forUpdate?: boolean } = {},
): Promise<PreferenceRevisionRow[]> {
  const { rows } = await client.query<PreferenceRevisionRow>(
    `SELECT active.preference_domain,
            revision.id::text AS revision_id,
            revision.revision_number,
            revision.preference_hash,
            revision.preference_value
     FROM workspace_user_preference_active_versions AS active
     JOIN workspace_user_preference_revisions AS revision
       ON revision.workspace_id = active.workspace_id
      AND revision.user_id = active.user_id
      AND revision.preference_domain = active.preference_domain
      AND revision.id = active.revision_id
     WHERE active.workspace_id = $1
       AND active.user_id = $2
       AND active.preference_domain = ANY($3::text[])
     ORDER BY active.preference_domain
     ${options.forUpdate ? 'FOR UPDATE OF active' : ''}`,
    [key.workspaceId, key.userId, domains],
  );
  return rows;
}

/** One stored revision of the user, among the given domains. */
export async function selectRevisionById(
  client: ProfileClient,
  key: WorkspaceUserKey,
  revisionId: string,
  domains: readonly string[],
): Promise<{ preference_domain: string; preference_value: unknown; preference_hash: string } | null> {
  const { rows } = await client.query<{ preference_domain: string; preference_value: unknown; preference_hash: string }>(
    `SELECT preference_domain, preference_value, preference_hash
     FROM workspace_user_preference_revisions
     WHERE workspace_id = $1 AND user_id = $2 AND id = $3 AND preference_domain = ANY($4::text[])`,
    [key.workspaceId, key.userId, revisionId, domains],
  );
  return rows[0] ?? null;
}

/** The id of a stored revision of the domain with this content hash, or null. */
export async function selectRevisionIdByHash(
  client: ProfileClient,
  key: WorkspaceUserKey,
  domain: string,
  preferenceHash: string,
): Promise<string | null> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT id::text AS id FROM workspace_user_preference_revisions
     WHERE workspace_id = $1 AND user_id = $2 AND preference_domain = $3 AND preference_hash = $4
     LIMIT 1`,
    [key.workspaceId, key.userId, domain, preferenceHash],
  );
  return rows[0]?.id ?? null;
}

/**
 * The revision id each domain of a stored context pinned. A context is immutable, so this is what a result that cites
 * the context was computed from.
 */
export async function selectContextRevisions(
  client: ProfileClient,
  key: WorkspaceUserKey,
  contextId: string,
): Promise<Record<string, string>> {
  const { rows } = await client.query<{ preference_domain: string; revision_id: string }>(
    `SELECT preference_domain, revision_id::text AS revision_id
     FROM workspace_user_preference_context_revisions
     WHERE workspace_id = $1 AND user_id = $2 AND context_id = $3
     ORDER BY preference_domain ASC`,
    [key.workspaceId, key.userId, contextId],
  );
  return Object.fromEntries(rows.map((row) => [row.preference_domain, row.revision_id]));
}

export async function selectLatestActivationEventId(
  client: ProfileClient,
  key: WorkspaceUserKey,
  domain: string,
  revisionId: string,
): Promise<string | null> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT id::text AS id
     FROM workspace_user_preference_activation_events
     WHERE workspace_id = $1 AND user_id = $2 AND preference_domain = $3 AND active_revision_id = $4
     ORDER BY activated_at DESC, id DESC
     LIMIT 1`,
    [key.workspaceId, key.userId, domain, revisionId],
  );
  return rows[0]?.id ?? null;
}

export async function auditTableExists(client: ProfileClient, tableName: string): Promise<boolean> {
  const { rows } = await client.query<{ present: boolean }>(`SELECT to_regclass($1) IS NOT NULL AS present`, [tableName]);
  return rows[0]?.present === true;
}

// ---------------------------------------------------------------------------
// Contexts
// ---------------------------------------------------------------------------

/** Stores a context (the same hash gives the same row) and the revisions it pins; returns its id. */
export async function insertPreferenceContext(
  client: ProfileClient,
  key: WorkspaceUserKey,
  contextHash: string,
  revisionsByDomain: Readonly<Record<string, string>>,
): Promise<string> {
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO workspace_user_preference_contexts (
       workspace_id, user_id, context_hash, created_by_user_id
     ) VALUES ($1, $2, $3, $4)
     ON CONFLICT (workspace_id, user_id, context_hash) DO NOTHING
     RETURNING id`,
    [key.workspaceId, key.userId, contextHash, key.userId],
  );
  const contextId = inserted.rows[0]?.id ?? (await client.query<{ id: string }>(
    `SELECT id
     FROM workspace_user_preference_contexts
     WHERE workspace_id = $1 AND user_id = $2 AND context_hash = $3
     LIMIT 1`,
    [key.workspaceId, key.userId, contextHash],
  )).rows[0]?.id;
  if (!contextId) throw new Error('Preference context insert succeeded without a resolvable context ID.');

  for (const [preferenceDomain, revisionId] of Object.entries(revisionsByDomain)) {
    await client.query(
      `INSERT INTO workspace_user_preference_context_revisions (
         workspace_id, user_id, context_id, preference_domain, revision_id
       ) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (context_id, preference_domain) DO NOTHING`,
      [key.workspaceId, key.userId, contextId, preferenceDomain, revisionId],
    );
  }
  return contextId;
}

// ---------------------------------------------------------------------------
// Revisions and activation
// ---------------------------------------------------------------------------

/** The newest revision of the domain with this content hash, or null. */
export async function selectNewestRevisionByHash(
  client: ProfileClient,
  key: WorkspaceUserKey,
  domain: string,
  preferenceHash: string,
): Promise<{ id: string; revision_number: number } | null> {
  const { rows } = await client.query<{ id: string; revision_number: number }>(
    `SELECT id, revision_number
     FROM workspace_user_preference_revisions
     WHERE workspace_id = $1 AND user_id = $2
       AND preference_domain = $3 AND preference_hash = $4
     ORDER BY revision_number DESC
     LIMIT 1`,
    [key.workspaceId, key.userId, domain, preferenceHash],
  );
  return rows[0] ?? null;
}

export async function selectNextRevisionNumber(client: ProfileClient, key: WorkspaceUserKey, domain: string): Promise<number | undefined> {
  const { rows } = await client.query<{ revision_number: number }>(
    `SELECT COALESCE(MAX(revision_number), 0) + 1 AS revision_number
     FROM workspace_user_preference_revisions
     WHERE workspace_id = $1 AND user_id = $2 AND preference_domain = $3`,
    [key.workspaceId, key.userId, domain],
  );
  return rows[0]?.revision_number;
}

export async function insertPreferenceRevision(
  client: ProfileClient,
  key: WorkspaceUserKey,
  input: { domain: string; revisionNumber: number; schemaVersion: string; value: unknown; preferenceHash: string },
): Promise<string | undefined> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO workspace_user_preference_revisions (
       workspace_id, user_id, preference_domain, revision_number,
       schema_version, preference_value, preference_hash, created_by_user_id
     ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)
     RETURNING id`,
    [
      key.workspaceId,
      key.userId,
      input.domain,
      input.revisionNumber,
      input.schemaVersion,
      JSON.stringify(input.value),
      input.preferenceHash,
      key.userId,
    ],
  );
  return rows[0]?.id;
}

/** Makes the revision the active one of its domain. Writes nothing when it already is. */
export async function activateRevisionIfChanged(client: ProfileClient, key: WorkspaceUserKey, domain: string, revisionId: string): Promise<void> {
  await client.query(
    `INSERT INTO workspace_user_preference_active_versions (
       workspace_id, user_id, preference_domain, revision_id, activated_by_user_id
     ) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (workspace_id, user_id, preference_domain)
     DO UPDATE SET revision_id = EXCLUDED.revision_id,
                   activated_by_user_id = EXCLUDED.activated_by_user_id
     WHERE workspace_user_preference_active_versions.revision_id IS DISTINCT FROM EXCLUDED.revision_id`,
    [key.workspaceId, key.userId, domain, revisionId, key.userId],
  );
}

/** Rollback form of the activation: always rewrites the active row. */
export async function activateRevision(client: ProfileClient, key: WorkspaceUserKey, domain: string, revisionId: string): Promise<void> {
  await client.query(
    `INSERT INTO workspace_user_preference_active_versions (
       workspace_id, user_id, preference_domain, revision_id, activated_by_user_id
     ) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (workspace_id, user_id, preference_domain)
     DO UPDATE SET revision_id = EXCLUDED.revision_id,
                   activated_by_user_id = EXCLUDED.activated_by_user_id`,
    [key.workspaceId, key.userId, domain, revisionId, key.userId],
  );
}

export interface PreferenceChangeAuditInput {
  domain: string;
  action: 'APPLY' | 'ROLLBACK';
  previousRevisionId: string | null;
  activeRevisionId: string;
  previousPreferenceHash: string | null;
  activePreferenceHash: string;
  activationEventId: string;
  diffHash: string;
  operator: string;
  reason: string;
  changedPaths: readonly string[];
  tool: string;
}

export async function insertPreferenceChangeAudit(
  client: ProfileClient,
  key: WorkspaceUserKey,
  input: PreferenceChangeAuditInput,
): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO workspace_user_preference_change_audit (
       workspace_id, user_id, preference_domain, action,
       previous_revision_id, active_revision_id, previous_preference_hash, active_preference_hash,
       activation_event_id, diff_hash, operator, reason, changed_paths, tool
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14)
     RETURNING id::text AS id`,
    [
      key.workspaceId,
      key.userId,
      input.domain,
      input.action,
      input.previousRevisionId,
      input.activeRevisionId,
      input.previousPreferenceHash,
      input.activePreferenceHash,
      input.activationEventId,
      input.diffHash,
      input.operator,
      input.reason,
      JSON.stringify(input.changedPaths),
      input.tool,
    ],
  );
  const id = rows[0]?.id;
  if (!id) throw new Error('Preference change audit insert returned no id.');
  return id;
}

// ---------------------------------------------------------------------------
// Session and transaction helpers of the activation command
// ---------------------------------------------------------------------------

export async function beginActivationTransaction(client: ProfileClient, readOnly: boolean): Promise<void> {
  await client.query(readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
}

export async function commitTransaction(client: ProfileClient): Promise<void> {
  await client.query('COMMIT');
}

export async function rollbackTransaction(client: ProfileClient): Promise<void> {
  await client.query('ROLLBACK');
}

/** Serialises activations for one user for the rest of the transaction. */
export async function lockPreferenceActivation(client: ProfileClient, key: WorkspaceUserKey): Promise<void> {
  await client.query(`SET LOCAL lock_timeout = '15s'`);
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('jdec_preference_activation'), hashtext($1))`, [`${key.workspaceId}:${key.userId}`]);
}

export interface DatabaseIdentityRow {
  database: string | null;
  systemIdentifier: string | null;
}

export async function readDatabaseIdentity(client: ProfileClient): Promise<DatabaseIdentityRow> {
  const { rows } = await client.query<{ database: string }>('SELECT current_database() AS database');
  let systemIdentifier: string | null = null;
  await client.query('SAVEPOINT jdec_preference_activation_identity');
  try {
    const result = await client.query<{ id: string }>('SELECT system_identifier::text AS id FROM pg_control_system()');
    systemIdentifier = result.rows[0]?.id ?? null;
    await client.query('RELEASE SAVEPOINT jdec_preference_activation_identity');
  } catch {
    // Not readable by every role; host, port and database name still bind the hash.
    await client.query('ROLLBACK TO SAVEPOINT jdec_preference_activation_identity');
  }
  return { database: rows[0]?.database ?? null, systemIdentifier };
}
