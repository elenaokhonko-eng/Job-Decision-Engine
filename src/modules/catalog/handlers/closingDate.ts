import {
  selectClosingDatePassedCanonicalJobIds,
  selectJobVersionClosingDatePassed,
  type CatalogQueryable,
} from "../../../platform/persistence/catalog/index.js";

/**
 * Jobs whose closing date has passed with no re-check confirming them open since: hidden until a re-check. The
 * definition is the view's (availability_closing_date_passed). Such a job gets no new AI evaluation row and no waiting
 * row of it is claimed; its stored state and outcome are not changed.
 */
export async function listClosingDatePassedJobIds(db: CatalogQueryable, workspaceId: string): Promise<string[]> {
  return selectClosingDatePassedCanonicalJobIds(db, workspaceId);
}

/** The same for one job version: asked before an AI enqueue task is created or run. */
export async function isClosingDatePassedJobVersion(
  db: CatalogQueryable,
  workspaceId: string,
  jobVersionId: string,
): Promise<boolean> {
  return selectJobVersionClosingDatePassed(db, workspaceId, jobVersionId);
}
