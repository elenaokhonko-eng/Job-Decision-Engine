/**
 * Retires an active embedding space left over from an earlier configured primary: sets active = FALSE, never deletes.
 * Dry run by default; the rules are in src/modules/matching/ and the wiring in src/app/embeddingSpaceDeactivation/.
 *
 *   npx tsx scripts/deactivate_stale_embedding_spaces.ts --target replay [--expect-branch=<br-...>]
 *   npx tsx scripts/deactivate_stale_embedding_spaces.ts --target production --confirm-production
 *       --confirm-workspace=<workspace uuid> --expect-branch=<production branch id>
 *   add --apply and --confirm-workspace=<uuid>, with EMBEDDING_SPACE_DEACTIVATE_ALLOWED=true set inline for that one run.
 *
 * Target rules are those of scripts/run_migration.ts: replay reads REPLAY_DATABASE_URL gated by REPLAY_BRANCH_ID;
 * production reads DATABASE_URL_UNPOOLED only. The database variables may come from .env or .env.local as for the migration
 * command, but EMBEDDING_SPACE_DEACTIVATE_ALLOWED is read from the caller's own environment only: a value in a file is ignored.
 * Prints the target and branch id, never a host. Exit code 1 on refusal.
 */
import dotenv from "dotenv";

// Before any file is loaded (some application modules load .env when they are imported, hence the dynamic import below).
const callerSwitch = process.env.EMBEDDING_SPACE_DEACTIVATE_ALLOWED;
dotenv.config({ quiet: true });
dotenv.config({ path: ".env.local", quiet: true });
const { runDeactivationCommand } = await import("../src/app/embeddingSpaceDeactivation/run.js");

const env = { ...process.env, EMBEDDING_SPACE_DEACTIVATE_ALLOWED: callerSwitch };
const result = await runDeactivationCommand(process.argv.slice(2), env);
for (const line of result.lines) (result.exitCode === 0 ? console.log : console.error)(line);
process.exitCode = result.exitCode;
