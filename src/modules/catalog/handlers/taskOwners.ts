import {
  selectJobTaskOwnerIds,
  type CatalogQueryable,
  type JobTaskOwnerIds,
} from "../../../platform/persistence/catalog/index.js";

export type { JobTaskOwnerIds };

/** Read only: the ids under which a job's pipeline tasks name it (the job, its versions, their observations). */
export function listJobTaskOwnerIds(db: CatalogQueryable, workspaceId: string, canonicalJobId: string): Promise<JobTaskOwnerIds> {
  return selectJobTaskOwnerIds(db, workspaceId, canonicalJobId);
}
