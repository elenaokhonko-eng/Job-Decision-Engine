/**
 * Retires an active embedding space left over from an earlier configured primary: sets active = FALSE, never deletes.
 * Dry run by default; the rules are in src/modules/matching/ and the wiring in src/app/embeddingSpaceDeactivation/.
 *
 *   npx tsx scripts/deactivate_stale_embedding_spaces.ts --target replay [--expect-branch=<br-...>]
 *   npx tsx scripts/deactivate_stale_embedding_spaces.ts --target production --confirm-production
 *       --confirm-workspace=<workspace uuid> --expect-branch=<production branch id>
 *   add --apply (and EMBEDDING_SPACE_DEACTIVATE_ALLOWED=true, --confirm-workspace=<uuid>) to write.
 *
 * Target rules are those of scripts/run_migration.ts: replay reads REPLAY_DATABASE_URL gated by REPLAY_BRANCH_ID;
 * production reads DATABASE_URL_UNPOOLED only. Prints the target and branch id, never a host. Exit code 1 on refusal.
 */
import dotenv from "dotenv";

import { runDeactivationCommand } from "../src/app/embeddingSpaceDeactivation/run.js";

dotenv.config();
dotenv.config({ path: ".env.local" });

const result = await runDeactivationCommand(process.argv.slice(2), process.env);
for (const line of result.lines) (result.exitCode === 0 ? console.log : console.error)(line);
process.exitCode = result.exitCode;
