import { selectObservationSourceUrls, type CatalogQueryable } from "../../../platform/persistence/catalog/index.js";

/** The stored source URL of each listed observation of the workspace. For a caller that keeps only its host. */
export async function readObservationSourceUrls(
  db: CatalogQueryable,
  workspaceId: string,
  observationIds: readonly string[],
): Promise<Map<string, string | null>> {
  return selectObservationSourceUrls(db, workspaceId, observationIds);
}
