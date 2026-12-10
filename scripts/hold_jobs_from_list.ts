/**
 * Places a USER_PRESERVE archive hold on each job in a private list of canonical job ids (a JSON array of UUIDs kept outside
 * the repository, for example the jobs the owner rated "yes"), so the daily archive run skips them. Dry run by default.
 * Rules and queries: src/modules/catalog/; wiring: src/app/ownerArchiveHolds/.
 *
 *   npx tsx scripts/hold_jobs_from_list.ts --target replay --workspace=<uuid> --ids-file=<path> --reason="rated yes by owner" [--days=365]
 *   npx tsx scripts/hold_jobs_from_list.ts --target production --confirm-production --expect-branch=<production branch id>
 *       --workspace=<uuid> --ids-file=<path> --reason="rated yes by owner"
 *   add --apply to write. An unknown id refuses the whole run; nothing is written.
 *
 * Target rules are those of scripts/run_migration.ts (replay: REPLAY_DATABASE_URL + REPLAY_BRANCH_ID; production:
 * DATABASE_URL_UNPOOLED only). Prints ids and counts, never a job title or text. Exit code 1 on refusal.
 */
import dotenv from "dotenv";

dotenv.config({ quiet: true });
dotenv.config({ path: ".env.local", quiet: true });
const { runOwnerHoldCommand } = await import("../src/app/ownerArchiveHolds/run.js");

const result = await runOwnerHoldCommand(process.argv.slice(2), process.env);
for (const line of result.lines) (result.exitCode === 0 ? console.log : console.error)(line);
process.exitCode = result.exitCode;
