/**
 * Queues, for each NAMED job version, ONE forced EXTRACT_DETERMINISTIC_REQUIREMENTS task (`reprocess`, `repair_existing_state`,
 * keyed `reextract-<active requirement set id>`, the variant the MATCH guard uses) when the version's active requirement set was
 * made by an older deterministic extractor version. Needed because the automatic seed's `:repair` task for that version can
 * already exist as a COMPLETED no-op, so its enqueue is deduplicated for good, and scripts/replay_requirement_extraction.ts
 * refuses production. A version is refused (reported, never queued) when it is not the job's latest, its set is already current,
 * its job is HARD_REJECTED / MANUALLY_REMOVED / UNMATCHED with POLICY_NO_MATCH, its content is incomplete, or another EXTRACT
 * task is open. Dry run by default (the task is queued in a transaction that is rolled back, with a zero-check delta).
 * Rules and queries: src/tasks/staleRequirementReextraction.ts; wiring: src/app/staleRequirementReextraction/.
 *
 *   npx tsx scripts/reextract_stale_requirements.ts --target replay --job-version=<uuid> [--job-version=<uuid> ...]
 *   npx tsx scripts/reextract_stale_requirements.ts --target production --confirm-production
 *       --expect-branch=<production branch id> --confirm-workspace=<workspace uuid> --job-version=<uuid> [--allow-partial]
 *   add --apply (and --confirm-workspace=<uuid> for a replay target) to commit. At most 10 job versions per run.
 *
 * Target rules are those of scripts/run_migration.ts (replay: REPLAY_DATABASE_URL + REPLAY_BRANCH_ID; production:
 * DATABASE_URL_UNPOOLED only). Prints ids cut to 8 characters, states, extractor versions and the task key; never a title,
 * an employer, a description or a connection string. Exit code 1 on refusal or failure unless --allow-partial.
 */
import dotenv from "dotenv";

dotenv.config({ quiet: true });
dotenv.config({ path: ".env.local", quiet: true });
const { runReextractCommand } = await import("../src/app/staleRequirementReextraction/run.js");

const result = await runReextractCommand(process.argv.slice(2), process.env);
for (const line of result.lines) (result.exitCode === 0 ? console.log : console.error)(line);
process.exitCode = result.exitCode;
