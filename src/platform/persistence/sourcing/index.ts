/** Reads of `raw_job_observations`, a table of the `sourcing` owner (src/architecture/table-ownership.json). Read only. */
export interface SourcingQueryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

/** The stored source URL of each observation (null when it has none). The caller reduces it to a host; it is never printed. */
export async function selectObservationSourceUrls(
  db: SourcingQueryable,
  workspaceId: string,
  observationIds: readonly string[],
): Promise<Map<string, string | null>> {
  const urls = new Map<string, string | null>();
  if (observationIds.length === 0) return urls;
  const { rows } = await db.query(
    `SELECT id::text AS id, source_url FROM raw_job_observations WHERE workspace_id = $1::uuid AND id = ANY($2::uuid[])`,
    [workspaceId, [...observationIds]],
  );
  for (const row of rows) urls.set(row.id as string, (row.source_url as string | null) ?? null);
  return urls;
}
