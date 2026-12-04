/**
 * The matching module's repository for embedding spaces (table `embedding_spaces`, owner: matching). It reads the
 * vectors of a space (`semantic_embeddings` and the view of published ones) and sets `active` on a space. It never
 * deletes a row.
 */
export interface MatchingQueryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }>;
}

export interface EmbeddingSpaceRow {
  id: string;
  provider: string;
  model: string;
  dimensions: number;
  isFallback: boolean;
  active: boolean;
  normalization: string;
  distanceMetric: string;
  /** Vectors of current inputs that are published (view v_published_semantic_embeddings). */
  publishedVectors: number;
  /** Every vector row of the space, published or not. */
  rawVectors: number;
  /** Batches of the space with status PENDING or RUNNING (COMPLETED and FAILED are final). */
  openBatches: number;
}

/** Every space of the workspace, active or not, with its vector counts. Reads only. */
export async function selectEmbeddingSpaces(db: MatchingQueryable, workspaceId: string): Promise<EmbeddingSpaceRow[]> {
  const { rows } = await db.query(
    `SELECT sp.id::text AS id, sp.provider, sp.model, sp.dimensions, sp.is_fallback_space, sp.active, sp.normalization, sp.distance_metric,
            (SELECT COUNT(*) FROM v_published_semantic_embeddings se
              WHERE se.workspace_id = sp.workspace_id AND se.embedding_space_id = sp.id)::int AS published,
            (SELECT COUNT(*) FROM semantic_embeddings e
              WHERE e.workspace_id = sp.workspace_id AND e.embedding_space_id = sp.id)::int AS raw,
            (SELECT COUNT(*) FROM embedding_batches b
              WHERE b.workspace_id = sp.workspace_id AND b.embedding_space_id = sp.id AND b.status IN ('PENDING', 'RUNNING'))::int AS open_batches
       FROM embedding_spaces sp
      WHERE sp.workspace_id = $1::uuid
      ORDER BY sp.created_at, sp.id`,
    [workspaceId],
  );
  return rows.map((row) => ({
    id: row.id,
    provider: row.provider,
    model: row.model,
    dimensions: Number(row.dimensions),
    isFallback: row.is_fallback_space === true,
    active: row.active === true,
    publishedVectors: Number(row.published),
    normalization: row.normalization,
    distanceMetric: row.distance_metric,
    rawVectors: Number(row.raw),
    openBatches: Number(row.open_batches),
  }));
}

/** Limits for the apply transaction, so it waits behind a writer for a bounded time and then refuses; local to the transaction. */
export async function setApplyTimeouts(db: MatchingQueryable, lockTimeoutMs: number, statementTimeoutMs: number): Promise<void> {
  await db.query(`SELECT set_config('lock_timeout', $1, TRUE), set_config('statement_timeout', $2, TRUE)`, [`${lockTimeoutMs}ms`, `${statementTimeoutMs}ms`]);
}

/** Locks the workspace's active spaces so a concurrent seed or publish cannot change the picture mid-decision. */
export async function lockActiveEmbeddingSpaces(db: MatchingQueryable, workspaceId: string): Promise<void> {
  await db.query(`SELECT id FROM embedding_spaces WHERE workspace_id = $1::uuid AND active = TRUE ORDER BY id FOR UPDATE`, [workspaceId]);
}

/**
 * Sets active = FALSE, and only on a space that is still active, not a fallback, holds no vector at all and no open batch, is none of the
 * kept (primary) spaces, and only while the primary is still active and holds published vectors. Returns the ids changed.
 */
export async function deactivateEmbeddingSpaces(
  db: MatchingQueryable,
  workspaceId: string,
  spaceIds: readonly string[],
  primarySpaceId: string,
): Promise<string[]> {
  if (spaceIds.length === 0) return [];
  const { rows } = await db.query(
    `UPDATE embedding_spaces sp SET active = FALSE
      WHERE sp.workspace_id = $1::uuid AND sp.id = ANY($2::uuid[]) AND sp.id <> $3::uuid
        AND sp.active = TRUE AND sp.is_fallback_space = FALSE
        AND NOT EXISTS (SELECT 1 FROM semantic_embeddings e WHERE e.workspace_id = sp.workspace_id AND e.embedding_space_id = sp.id)
        AND NOT EXISTS (SELECT 1 FROM embedding_batches b WHERE b.workspace_id = sp.workspace_id AND b.embedding_space_id = sp.id AND b.status IN ('PENDING', 'RUNNING'))
        AND EXISTS (SELECT 1 FROM embedding_spaces pr
                     WHERE pr.workspace_id = sp.workspace_id AND pr.id = $3::uuid AND pr.active = TRUE AND pr.is_fallback_space = FALSE
                       AND EXISTS (SELECT 1 FROM v_published_semantic_embeddings se
                                    WHERE se.workspace_id = pr.workspace_id AND se.embedding_space_id = pr.id))
      RETURNING sp.id::text AS id`,
    [workspaceId, spaceIds, primarySpaceId],
  );
  return rows.map((row) => String(row.id)).sort();
}
