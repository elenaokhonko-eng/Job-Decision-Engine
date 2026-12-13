/** The same shape as CatalogQueryable (index.ts); declared here so the two files do not import each other. */
interface CatalogQueryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

/** One live job that holds ranking evidence (score policy, degree, role signals, confidence) but no adjusted score. */
export interface UnscoredEvidenceRow {
  readonly canonicalJobId: string;
  readonly processingState: string | null;
}

/**
 * The jobs the repair may touch: live (not archived, not a test fixture), no stored adjusted score, any of the four evidence columns
 * set (the same test as the must-be-zero check `evidenceWithoutScore`), and not reachable by the decider. `reachableSql` is a
 * boolean SQL expression over the alias `c` (deciderReachableSql("c")); it is composed by the caller from code, never from input.
 * A NULL result of that expression (an unknown fact) counts as "not reachable": the seed's WHERE does not select a row whose test
 * is NULL either.
 */
function candidateWhere(reachableSql: string): string {
  return `c.workspace_id = $1::uuid AND c.archived_at IS NULL AND c.is_test_fixture IS NOT TRUE
        AND c.recommendation_requirement_score IS NULL
        AND (c.recommendation_score_policy IS NOT NULL
             OR c.recommendation_degree_asked_for IS NOT NULL
             OR c.recommendation_evidence_confidence IS NOT NULL
             OR c.recommendation_role_signals <> '[]'::jsonb)
        AND NOT COALESCE((${reachableSql}), FALSE)`;
}

/** Read only. At most `limit` candidates, oldest update first, plus the total number of candidates. */
export async function selectUnscoredEvidenceJobs(
  db: CatalogQueryable,
  input: { workspaceId: string; reachableSql: string; limit: number },
): Promise<{ total: number; rows: UnscoredEvidenceRow[] }> {
  const { rows } = await db.query(
    `SELECT c.id::text AS canonical_job_id,
            COALESCE(c.processing_state, c.processing_status) AS processing_state,
            COUNT(*) OVER ()::int AS total
       FROM canonical_jobs c
      WHERE ${candidateWhere(input.reachableSql)}
      ORDER BY c.updated_at ASC, c.id ASC
      LIMIT $2::int`,
    [input.workspaceId, input.limit],
  );
  return {
    total: rows.length === 0 ? 0 : Number(rows[0].total),
    rows: rows.map((row) => ({
      canonicalJobId: String(row.canonical_job_id),
      processingState: row.processing_state === null ? null : String(row.processing_state),
    })),
  };
}

/**
 * Clears the four evidence columns (NULL, NULL, '[]', NULL) of the listed jobs and bumps updated_at. It changes no score, outcome,
 * eligibility, state or decision. The candidate test is evaluated again in the same statement, so a job that gained a score or
 * became reachable since the read is left alone. Returns the ids it changed. Needs a read-write transaction.
 */
export async function clearUnscoredEvidence(
  db: CatalogQueryable,
  input: { workspaceId: string; reachableSql: string; ids: readonly string[] },
): Promise<string[]> {
  if (input.ids.length === 0) return [];
  const { rows } = await db.query(
    `UPDATE canonical_jobs c
        SET recommendation_score_policy = NULL,
            recommendation_degree_asked_for = NULL,
            recommendation_role_signals = '[]'::jsonb,
            recommendation_evidence_confidence = NULL,
            updated_at = NOW()
      WHERE ${candidateWhere(input.reachableSql)}
        AND c.id = ANY($2::uuid[])
      RETURNING c.id::text AS canonical_job_id`,
    [input.workspaceId, [...input.ids]],
  );
  return rows.map((row) => String(row.canonical_job_id)).sort();
}
