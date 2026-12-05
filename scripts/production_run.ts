/**
 * One re-score of an explicitly named database, run by the owner from her computer: embeddings only, AI held.
 *
 *   npx tsx scripts/production_run.ts --target replay|production --expect-branch=<br-...> --commit=<40 hex>
 *     --stage3-preferences=<hash> --lane-intent-preferences=<hash> --rated-yes-file=<private file>
 *     [--allow-reject-file=<private file>] [--plan]                                  # preflight only, writes nothing
 *     [--apply --log-dir=<private folder>] [--include-normalize] [--max-passes=<n>]
 *     [--confirm-production --confirm-workspace=<uuid>]                             # --target production
 *     [--allow-page-hosts=<host,host> --expect-page-reads=<n>]                      # with --apply only, both or neither
 *
 * Reads REPLAY_DATABASE_URL (replay) or DATABASE_URL_UNPOOLED (production) and, to apply, GEMINI_API_KEY from the
 * environment; it reads no file for them and prints neither. A file named STOP in the log folder pauses between passes.
 * Without --allow-page-hosts the worker may send only the embedding request and a posting-page request stops the run.
 * With it, --plan names the page-read jobs and their hosts; the run is refused unless <n> equals the number of those
 * jobs and the hosts equal EXACTLY the hosts of their links. The worker may then GET those hosts only (never LinkedIn),
 * at most <n> x 6 requests for the whole run (https only, redirects checked per hop). A page read that fails (error, non-2xx, bad body, blocked
 * redirect, unlisted host) stops the run at once, before anything is stored for the job; its gate task stays RUNNING and
 * is claimed again after its lease expires. --plan lists each page-read job's open gate task with attempts left, and the
 * run is refused when one has fewer than 3 left. The report has page_reads and page_read_failure sections (ids, hosts, reasons).
 * Needs a checkout with no .env or .env.local. All rules are in src/app/productionRun/.
 */
import { assertNoEnvFiles, CHECKOUT_ROOT } from "../src/app/productionRun/checkout.js";

try {
  // Before anything else is loaded: several application modules read .env files when they load.
  assertNoEnvFiles(CHECKOUT_ROOT);
  const callerEnv = { ...process.env };
  const { applyProcessSettings } = await import("../src/app/productionRun/settings.js");
  applyProcessSettings(process.env);
  const { runProductionRun } = await import("../src/app/productionRun/run.js");
  process.exit(await runProductionRun(process.argv.slice(2), callerEnv));
} catch (error) {
  console.error(`REFUSED: ${error instanceof Error && error.name === "ProductionRunRefusal" ? error.message : "the command could not be started"}`);
  process.exit(2);
}
