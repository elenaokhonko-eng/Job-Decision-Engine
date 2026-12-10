import {
  insertUserPreserveHolds,
  lockCanonicalJobsForHold,
  selectOwnerHoldRows,
  type CatalogQueryable,
  type OwnerHoldRow,
} from "../../../platform/persistence/catalog/index.js";
import {
  decideOwnerHoldAction,
  OwnerHoldInputError,
  type OwnerHoldAction,
} from "../domain/ownerHolds.js";

export interface OwnerHoldReportRow extends OwnerHoldRow {
  readonly action: OwnerHoldAction;
}

export interface OwnerHoldReport {
  readonly rows: readonly OwnerHoldReportRow[];
  readonly counts: Readonly<Record<OwnerHoldAction, number>>;
}

function describe(rows: readonly OwnerHoldRow[]): OwnerHoldReport {
  const counts: Record<OwnerHoldAction, number> = { CREATE_HOLD: 0, SKIP_ALREADY_HELD: 0, SKIP_ARCHIVED: 0, UNKNOWN_ID: 0 };
  const described = rows.map((row) => {
    const action = decideOwnerHoldAction(row);
    counts[action] += 1;
    return { ...row, action };
  });
  return { rows: described, counts };
}

/** Read only: what a run would do for each listed id. */
export async function reportOwnerHolds(db: CatalogQueryable, workspaceId: string, ids: readonly string[]): Promise<OwnerHoldReport> {
  return describe(await selectOwnerHoldRows(db, workspaceId, ids));
}

/**
 * Places a USER_PRESERVE hold on every listed job that exists, is not archived and has no active USER_PRESERVE hold.
 * The caller runs it inside one transaction and commits only when it returns. An unknown id refuses the whole run before
 * any write. It changes no job column; the archiver already skips a job with an active hold.
 */
export async function placeOwnerHolds(
  db: CatalogQueryable,
  input: { workspaceId: string; ids: readonly string[]; reason: string; createdBy: string; days: number },
): Promise<OwnerHoldReport & { readonly created: readonly string[] }> {
  await lockCanonicalJobsForHold(db, input.workspaceId, input.ids);
  const report = describe(await selectOwnerHoldRows(db, input.workspaceId, input.ids));
  if (report.counts.UNKNOWN_ID > 0) {
    throw new OwnerHoldInputError(
      `Refusing: ${report.counts.UNKNOWN_ID} listed id(s) are not jobs of this workspace; nothing was written.`,
    );
  }
  const toHold = report.rows.filter((row) => row.action === "CREATE_HOLD").map((row) => row.canonicalJobId);
  const created = await insertUserPreserveHolds(db, { ...input, ids: toHold });
  if (created.length !== toHold.length) {
    throw new Error("Refusing: the number of holds written differs from the number planned.");
  }
  return { ...report, created };
}
