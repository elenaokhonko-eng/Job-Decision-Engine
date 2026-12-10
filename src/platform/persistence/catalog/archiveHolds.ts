/** The same shape as CatalogQueryable (index.ts); declared here so the two files do not import each other. */
interface CatalogQueryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

/** Facts about each listed id in one workspace; an id with no canonical job comes back with exists = false. */
export interface OwnerHoldRow {
  readonly canonicalJobId: string;
  readonly exists: boolean;
  readonly processingState: string | null;
  readonly archived: boolean;
  /** Latest expiry among active holds of any type, or null. */
  readonly activeHoldUntil: string | null;
  readonly activeUserPreserveHold: boolean;
}

/** Locks the listed jobs (they are not changed) so a concurrent archive run waits for the hold. Needs a read-write transaction. */
export async function lockCanonicalJobsForHold(db: CatalogQueryable, workspaceId: string, ids: readonly string[]): Promise<void> {
  await db.query(
    `SELECT id FROM canonical_jobs WHERE workspace_id = $1::uuid AND id = ANY($2::uuid[]) ORDER BY id FOR UPDATE`,
    [workspaceId, ids],
  );
}

/** Read only. "Active" is the archiver's own test: released_at IS NULL AND expires_at > NOW(). */
export async function selectOwnerHoldRows(db: CatalogQueryable, workspaceId: string, ids: readonly string[]): Promise<OwnerHoldRow[]> {
  const { rows } = await db.query(
    `SELECT listed.id::text AS canonical_job_id,
            job.id IS NOT NULL AS job_exists,
            COALESCE(job.processing_state, job.processing_status) AS processing_state,
            job.archived_at IS NOT NULL AS archived,
            (SELECT MAX(hold.expires_at) FROM job_archive_holds hold
              WHERE hold.workspace_id = $1::uuid AND hold.canonical_job_id = listed.id
                AND hold.released_at IS NULL AND hold.expires_at > NOW()) AS active_hold_until,
            EXISTS (SELECT 1 FROM job_archive_holds hold
              WHERE hold.workspace_id = $1::uuid AND hold.canonical_job_id = listed.id
                AND hold.hold_type = 'USER_PRESERVE'
                AND hold.released_at IS NULL AND hold.expires_at > NOW()) AS user_preserve_active
       FROM unnest($2::uuid[]) AS listed(id)
       LEFT JOIN canonical_jobs job ON job.workspace_id = $1::uuid AND job.id = listed.id
      ORDER BY listed.id`,
    [workspaceId, ids],
  );
  return rows.map((row) => ({
    canonicalJobId: String(row.canonical_job_id),
    exists: row.job_exists === true,
    processingState: row.processing_state === null ? null : String(row.processing_state),
    archived: row.archived === true,
    activeHoldUntil: row.active_hold_until === null ? null : new Date(row.active_hold_until).toISOString(),
    activeUserPreserveHold: row.user_preserve_active === true,
  }));
}

/** Inserts one USER_PRESERVE hold per id, expiring `days` days after the database clock. The caller has filtered the ids. */
export async function insertUserPreserveHolds(
  db: CatalogQueryable,
  input: { workspaceId: string; ids: readonly string[]; reason: string; createdBy: string; days: number },
): Promise<string[]> {
  if (input.ids.length === 0) return [];
  const { rows } = await db.query(
    `INSERT INTO job_archive_holds (workspace_id, canonical_job_id, hold_reason, hold_type, created_by, expires_at)
     SELECT $1::uuid, listed.id, $3, 'USER_PRESERVE', $4, NOW() + make_interval(days => $5::int)
       FROM unnest($2::uuid[]) AS listed(id)
     RETURNING canonical_job_id::text AS canonical_job_id`,
    [input.workspaceId, input.ids, input.reason, input.createdBy, input.days],
  );
  return rows.map((row) => String(row.canonical_job_id)).sort();
}
