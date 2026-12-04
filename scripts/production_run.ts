/**
 * One re-score of an explicitly named database, run by the owner from her computer: embeddings only, AI held.
 *
 *   npx tsx scripts/production_run.ts --target replay|production --expect-branch=<br-...> --commit=<40 hex>
 *     --stage3-preferences=<hash> --lane-intent-preferences=<hash> --rated-yes-file=<private file>
 *     [--allow-reject-file=<private file>] [--plan]                                  # preflight only, writes nothing
 *     [--apply --log-dir=<private folder>] [--include-normalize] [--max-passes=<n>]
 *     [--confirm-production --confirm-workspace=<uuid>]                             # --target production
 *
 * Reads REPLAY_DATABASE_URL (replay) or DATABASE_URL_UNPOOLED (production) and, to apply, GEMINI_API_KEY from the
 * environment; it reads no file for them and prints neither. A file named STOP in the log folder pauses between passes.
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
