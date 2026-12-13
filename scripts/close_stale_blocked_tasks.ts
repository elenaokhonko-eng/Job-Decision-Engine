/**
 * Closes, with a recorded reason, the BLOCKED_DEPENDENCY tasks that the post-drain check `blocked_task_on_decided_job` counts
 * and that nothing else closes: stage tasks waiting for content on a job version the job replaced (SUPERSEDED_BY_REPLACED_VERSION),
 * fetch tasks of a job that was decided from other content (FETCH_NOT_NEEDED_JOB_DECIDED), stage tasks waiting for content
 * on a decided job's current version that needs no match (CONTENT_WAIT_ON_DECIDED_JOB) and, in a fourth group, any counted task of a job the owner removed (JOB_MANUALLY_REMOVED). Anything else the check counts is only
 * reported. The task rows stay, with their history. Closing requests nothing from any host. Dry run by default.
 * Rules and queries: src/tasks/blockedTaskClosure.ts; wiring: src/app/staleBlockedTaskClosure/.
 *
 *   npx tsx scripts/close_stale_blocked_tasks.ts --target replay [--max-tasks=100]
 *   npx tsx scripts/close_stale_blocked_tasks.ts --target production --confirm-production
 *       --confirm-workspace=<workspace uuid> --expect-branch=<production branch id> [--max-tasks=100]
 *   add --apply (and --confirm-workspace=<uuid> for a replay target) to write.
 *
 * Target rules are those of scripts/run_migration.ts (replay: REPLAY_DATABASE_URL + REPLAY_BRANCH_ID; production:
 * DATABASE_URL_UNPOOLED only). Prints task and job ids cut to 8 characters, task types and the host of a fetch task's
 * source URL; never a title, an employer, a full URL or a connection string. Exit code 1 on refusal or failure.
 */
import dotenv from "dotenv";

dotenv.config({ quiet: true });
dotenv.config({ path: ".env.local", quiet: true });
const { runClosureCommand } = await import("../src/app/staleBlockedTaskClosure/run.js");

const result = await runClosureCommand(process.argv.slice(2), process.env);
for (const line of result.lines) (result.exitCode === 0 ? console.log : console.error)(line);
process.exitCode = result.exitCode;
