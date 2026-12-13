/** The same shape as CatalogQueryable (index.ts); declared here so the two files do not import each other. */
interface CatalogQueryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

/** Every identifier a pipeline task payload can use to name one job: its versions and the observations of those versions. */
export interface JobTaskOwnerIds {
  readonly canonicalJobId: string;
  readonly jobVersionIds: readonly string[];
  readonly observationIds: readonly string[];
}

/** Read only. The versions of a job (`job_versions`, owned here) and their observations (`raw_job_observations`, an earlier owner). */
export async function selectJobTaskOwnerIds(db: CatalogQueryable, workspaceId: string, canonicalJobId: string): Promise<JobTaskOwnerIds> {
  const versions = await db.query(
    `SELECT id::text AS id FROM job_versions WHERE workspace_id = $1::uuid AND canonical_job_id = $2::uuid ORDER BY id`,
    [workspaceId, canonicalJobId],
  );
  const observations = await db.query(
    `SELECT o.id::text AS id
       FROM raw_job_observations o
       JOIN job_versions v ON v.workspace_id = o.workspace_id AND v.id = o.job_version_id
      WHERE o.workspace_id = $1::uuid AND v.canonical_job_id = $2::uuid
      ORDER BY o.id`,
    [workspaceId, canonicalJobId],
  );
  return {
    canonicalJobId,
    jobVersionIds: versions.rows.map((row) => row.id as string),
    observationIds: observations.rows.map((row) => row.id as string),
  };
}
