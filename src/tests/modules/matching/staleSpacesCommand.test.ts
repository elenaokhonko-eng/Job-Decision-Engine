import { describe, expect, it } from "vitest";

import { runDeactivationCommand } from "../../../app/embeddingSpaceDeactivation/run.js";
import { KNOWN_PRODUCTION_BRANCH_ID } from "../../../db/migrationTarget.js";

// Refusals that happen before any connection is opened. No database exists in these tests: a connection attempt would
// fail with a different message, so each expected refusal text proves the check ran first.
const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const URL_TEXT = "postgres://user:secretpw@db.invalid:5432/neondb";
const REPLAY_ENV = { REPLAY_DATABASE_URL: URL_TEXT, REPLAY_BRANCH_ID: "br-replay-copy-123" };
const PRODUCTION_ENV = { DATABASE_URL_UNPOOLED: URL_TEXT };
const production = (extra: string[] = []) => [
  "--target", "production", "--confirm-production", `--confirm-workspace=${WORKSPACE}`, `--expect-branch=${KNOWN_PRODUCTION_BRANCH_ID}`, ...extra,
];

async function refused(argv: string[], env: Record<string, string | undefined>): Promise<string> {
  const result = await runDeactivationCommand(argv, env);
  expect(result.exitCode).toBe(1);
  const text = result.lines.join("\n");
  expect(text).not.toMatch(/secretpw|db\.invalid|postgres:/);
  return text;
}

describe("deactivation command refuses before it connects", () => {
  it("needs an explicit target", async () => {
    expect(await refused([], REPLAY_ENV)).toMatch(/--target replay\|production is required/);
  });
  it("production needs --confirm-production, a workspace id and --expect-branch", async () => {
    expect(await refused(["--target=production", `--confirm-workspace=${WORKSPACE}`, `--expect-branch=${KNOWN_PRODUCTION_BRANCH_ID}`], PRODUCTION_ENV)).toMatch(/--confirm-production/);
    expect(await refused(["--target=production", "--confirm-production", `--expect-branch=${KNOWN_PRODUCTION_BRANCH_ID}`], PRODUCTION_ENV)).toMatch(/--confirm-workspace/);
    expect(await refused(["--target=production", "--confirm-production", `--confirm-workspace=${WORKSPACE}`], PRODUCTION_ENV)).toMatch(/--expect-branch/);
  });
  it("production refuses a wrong --expect-branch", async () => {
    const argv = production().map((argument) => (argument.startsWith("--expect-branch") ? "--expect-branch=br-some-other-branch" : argument));
    expect(await refused(argv, PRODUCTION_ENV)).toMatch(/not the known production branch/);
  });
  it("production never falls back to DATABASE_URL", async () => {
    expect(await refused(production(), { DATABASE_URL: URL_TEXT })).toMatch(/DATABASE_URL_UNPOOLED/);
  });
  it("replay refuses the production branch id and an --expect-branch that is not REPLAY_BRANCH_ID", async () => {
    expect(await refused(["--target=replay"], { ...REPLAY_ENV, REPLAY_BRANCH_ID: KNOWN_PRODUCTION_BRANCH_ID })).toMatch(/known production branch/);
    expect(await refused(["--target=replay", "--expect-branch=br-another-branch-9"], REPLAY_ENV)).toMatch(/not the branch REPLAY_BRANCH_ID names/);
    expect(await refused(["--target=replay"], { REPLAY_BRANCH_ID: "br-replay-copy-123" })).toMatch(/REPLAY_DATABASE_URL/);
  });
  it("replay takes no production flag", async () => {
    expect(await refused(["--target=replay", "--confirm-production"], REPLAY_ENV)).toMatch(/--target production/);
  });
  it("apply refuses without the environment switch or without --confirm-workspace", async () => {
    expect(await refused([...production(), "--apply"], PRODUCTION_ENV)).toMatch(/EMBEDDING_SPACE_DEACTIVATE_ALLOWED/);
    expect(await refused(["--target=replay", "--apply"], { ...REPLAY_ENV, EMBEDDING_SPACE_DEACTIVATE_ALLOWED: "true" })).toMatch(/--confirm-workspace/);
  });
  it("rejects an unknown or repeated argument without echoing it", async () => {
    expect(await refused(["--target=replay", "--database-url=postgres://u:secretpw@h/d"], REPLAY_ENV)).toMatch(/not a known option/);
    expect(await refused(["--target=replay", "--target=production"], REPLAY_ENV)).toMatch(/not a known option/);
  });
});
