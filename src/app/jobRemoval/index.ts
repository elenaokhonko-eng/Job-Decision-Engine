/**
 * Composition of the tasks side of removing a job: the catalog module says which ids name the job in task payloads, the
 * orchestration part closes its open tasks with the recorded reason `JOB_MANUALLY_REMOVED`. Run it in the SAME transaction as the
 * state change (DELETE /api/v2/jobs/:id), so a removed job never keeps an open task for the decided-job check to count.
 */
import { listJobTaskOwnerIds } from "../../modules/catalog/index.js";
import { closeOpenPipelineTasksOfJob } from "../../platform/orchestration/index.js";
import { JOB_MANUALLY_REMOVED } from "../../tasks/designedNoOps.js";

export const JOB_REMOVAL_ACTOR = "api:v2:DELETE /jobs/:id";

interface Queryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

/** Returns the ids of the tasks closed. */
export async function closeOpenTasksOfRemovedJob(db: Queryable, workspaceId: string, canonicalJobId: string): Promise<string[]> {
  const owners = await listJobTaskOwnerIds(db, workspaceId, canonicalJobId);
  return closeOpenPipelineTasksOfJob(db, workspaceId, owners, JOB_MANUALLY_REMOVED, JOB_REMOVAL_ACTOR);
}
