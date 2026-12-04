/**
 * Builds the next review lists from the database named by --target, read only, then reveals and scores a filled sheet. No
 * environment file is loaded: the connection comes from the shell's own environment.
 * Rules: src/modules/decision/. Wiring and guard: src/app/reviewLists.ts.
 *
 *   npx tsx scripts/build_review_lists.ts --target=replay --expect-branch=<branch id> --private-dir=<dir named private>
 *     [--design=<file>] [--name=<label>] [--seed=<text>] [--replace] [--without-check]
 *     # needs REPLAY_DATABASE_URL and REPLAY_BRANCH_ID
 *   npx tsx scripts/build_review_lists.ts --target=production --confirm-production --confirm-workspace=<workspace uuid>
 *     --expect-branch=<production branch id> --private-dir=<dir named private> --without-check
 *     # needs DATABASE_URL_UNPOOLED (DATABASE_URL is never used)
 *   (without --without-check no sheet is written while a listed job awaits today's check: run scripts/check_availability_now.ts on the job id
 *   file, then run the same command again)
 *   npx tsx scripts/build_review_lists.ts --reveal --sheet=<filled sheet> --key=<key file>   # answered jobs only
 *   npx tsx scripts/build_review_lists.ts --score --sheet=<filled sheet> --key=<key file> [--revealed=<file>]
 */
import { ReviewListsRefusal, runReviewListsCommand } from "../src/app/reviewLists.js";
import { publicErrorSummary } from "../src/security/publicErrorSummary.js";

try {
  await runReviewListsCommand(process.argv.slice(2), process.env);
} catch (error) {
  // Our own refusals and file errors are written for the owner; anything else is reduced so no host or setting is printed.
  const readable = error instanceof ReviewListsRefusal ||
    (error instanceof Error && /^(Refusing|The ranking design|Key file|Rows with|The filled sheet)/.test(error.message));
  console.error(readable ? (error as Error).message : publicErrorSummary(error, "pipeline"));
  process.exitCode = 1;
}
