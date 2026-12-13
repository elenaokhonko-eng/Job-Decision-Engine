/**
 * Clears the four ranking-evidence columns (recommendation_score_policy, recommendation_degree_asked_for,
 * recommendation_role_signals, recommendation_evidence_confidence) of live jobs that hold them without an adjusted score and that
 * the decider can never reach (jobs outside deciderReachableSql, for example UNMATCHED jobs without a current match run, written
 * by an older decider). It changes no score, outcome, eligibility, state or decision, and bumps updated_at. Dry run by default.
 * Rules and queries: src/modules/catalog/; wiring: src/app/rankingEvidenceRepair/.
 *
 *   npx tsx scripts/clear_unscored_ranking_evidence.ts --target replay [--max=100]
 *   npx tsx scripts/clear_unscored_ranking_evidence.ts --target production --confirm-production
 *       --confirm-workspace=<workspace uuid> --expect-branch=<production branch id> [--max=100]
 *   add --apply and --confirm-workspace=<uuid>, with RANKING_EVIDENCE_CLEAR_ALLOWED=true set inline for that one run.
 *
 * Target rules are those of scripts/run_migration.ts: replay reads REPLAY_DATABASE_URL gated by REPLAY_BRANCH_ID; production reads
 * DATABASE_URL_UNPOOLED only. RANKING_EVIDENCE_CLEAR_ALLOWED is read from the caller's own environment only: a value in .env or
 * .env.local is ignored. Prints the target and branch id, counts by processing state and 8-character job id prefixes, and
 * evidenceWithoutScore before and after; never a host, a title or a posting text. Exit code 1 on refusal or failure.
 */
import dotenv from "dotenv";

// Before any file is loaded (some application modules load .env when they are imported, hence the dynamic import below).
const callerSwitch = process.env.RANKING_EVIDENCE_CLEAR_ALLOWED;
dotenv.config({ quiet: true });
dotenv.config({ path: ".env.local", quiet: true });
const { runEvidenceRepairCommand } = await import("../src/app/rankingEvidenceRepair/run.js");

const env = { ...process.env, RANKING_EVIDENCE_CLEAR_ALLOWED: callerSwitch };
const result = await runEvidenceRepairCommand(process.argv.slice(2), env);
for (const line of result.lines) (result.exitCode === 0 ? console.log : console.error)(line);
process.exitCode = result.exitCode;
