import { afterAll, beforeAll, afterEach, describe, expect, it, vi } from "vitest";

import { DRY_RUN_FIRST_LINE, runReextractCommand } from "../../app/staleRequirementReextraction/run.js";
import { isLocalPostgresConnectionString } from "../../db/pgSsl.js";
import { DETERMINISTIC_EXTRACTOR_VERSION } from "../../requirements/deterministicExtractors.js";
import * as zeroChecks from "../../tasks/integrityZeroChecks.js";
import { openPipelineStack, type PipelineStack, type StackJob } from "../fixtures/pipelineStackFixture.js";

// The whole command path (runReextractCommand) on a replay target against real PostgreSQL: its own connection, the dry-run
// rollback, the apply commit, the zero-check rise gate and --allow-partial. Synthetic jobs only.
const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "";
const skipReal = !databaseUrl || !isLocalPostgresConnectionString(databaseUrl);
if (process.env.REQUIRE_POSTGRES_INTEGRATION === "true" && skipReal) {
  throw new Error("CI must run the stale re-extraction command tests against its PostgreSQL service.");
}

const REPLAY_BRANCH = "br-replay-copy-123";
const OLD_VERSION = { extractorVersion: "deterministic-fixture-v1" };
let stack: PipelineStack | undefined;
const s = (): PipelineStack => { if (!stack) throw new Error("not initialised"); return stack; };

const env = () => {
  const url = new URL(databaseUrl);
  url.searchParams.set("options", `-c search_path=${s().schemaName},public -c neon.branch_id=${REPLAY_BRANCH}`);
  return { REPLAY_DATABASE_URL: url.toString(), REPLAY_BRANCH_ID: REPLAY_BRANCH };
};
const command = (extra: string[]) =>
  runReextractCommand(["--target=replay", ...extra], env(), { approveReplayTarget: () => undefined });
const versionArgs = (...jobs: StackJob[]) => jobs.map((job) => `--job-version=${job.jobVersionId}`);

async function stale(key: string): Promise<StackJob> {
  const job = await s().seedRoutableJob(key, undefined, OLD_VERSION);
  await s().db.query(
    `UPDATE canonical_jobs SET processing_state = 'MATCHED', processing_status = 'MATCHED', routing_disposition = 'ROUTED'
      WHERE workspace_id = $1 AND id = $2`, [s().ctx.workspaceId, job.canonicalJobId]);
  return job;
}

async function hashes(): Promise<string> {
  const { rows } = await s().db.query<{ h: string }>(
    `SELECT md5(
       COALESCE((SELECT string_agg(id::text || task_key || status, ',' ORDER BY id) FROM pipeline_tasks), '') ||
       COALESCE((SELECT string_agg(id::text || COALESCE(active_requirement_set_id::text, ''), ',' ORDER BY id) FROM job_versions), '') ||
       COALESCE((SELECT string_agg(id::text || processing_state, ',' ORDER BY id) FROM canonical_jobs), '')
     ) AS h`);
  return rows[0]!.h;
}

async function reextractTasks(job: StackJob): Promise<string[]> {
  const { rows } = await s().db.query<{ task_key: string }>(
    `SELECT task_key FROM pipeline_tasks WHERE workspace_id = $1 AND task_type = 'EXTRACT_DETERMINISTIC_REQUIREMENTS'
        AND payload->>'job_version_id' = $2 AND task_key LIKE '%reextract-%'`, [s().ctx.workspaceId, job.jobVersionId]);
  return rows.map((row) => row.task_key);
}

describe.skipIf(skipReal)("reextract_stale_requirements command on a replay target (PostgreSQL)", () => {
  beforeAll(async () => { stack = await openPipelineStack(databaseUrl, "reextract_cli"); }, 180_000);
  afterAll(async () => { await stack?.close(); });
  afterEach(() => { vi.restoreAllMocks(); });

  it("a dry run reports the task and rolls back: nothing changes", async () => {
    const job = await stale("cli-dry");
    const before = await hashes();
    const result = await command(versionArgs(job));
    expect(result.exitCode).toBe(0);
    expect(result.lines[0]).toBe(DRY_RUN_FIRST_LINE);
    const text = result.lines.join("\n");
    expect(text).toContain("WOULD QUEUE");
    expect(text).toContain("Dry run: rolled back");
    // The task key is printed with its uuids cut to 8 characters.
    expect(text).toContain(`EXTRACT_DETERMINISTIC_REQUIREMENTS:${job.jobVersionId.slice(0, 8)}:${DETERMINISTIC_EXTRACTOR_VERSION}:reextract-${job.requirementSetId.slice(0, 8)}`);
    expect(text).not.toContain(job.jobVersionId);
    expect(await hashes()).toBe(before);
    expect(await reextractTasks(job)).toHaveLength(0);
  });

  it("an apply refused by the zero-check rise gate writes nothing", async () => {
    const job = await stale("cli-gate");
    const before = await hashes();
    let calls = 0;
    vi.spyOn(zeroChecks, "runZeroChecks").mockImplementation((async () =>
      [{ name: "synthetic_check", total: calls++ === 0 ? 0 : 1, sample: [] }]) as never);
    const result = await command(["--apply", `--confirm-workspace=${s().ctx.workspaceId}`, ...versionArgs(job)]);
    expect(result.exitCode).toBe(1);
    expect(result.lines.join("\n")).toContain("synthetic_check");
    expect(await hashes()).toBe(before);
    expect(await reextractTasks(job)).toHaveLength(0);
  });

  it("an apply commits the task", async () => {
    const job = await stale("cli-apply");
    const result = await command(["--apply", `--confirm-workspace=${s().ctx.workspaceId}`, ...versionArgs(job)]);
    expect(result.exitCode).toBe(0);
    expect(result.lines.join("\n")).toContain("QUEUED");
    expect(await reextractTasks(job)).toEqual([
      `EXTRACT_DETERMINISTIC_REQUIREMENTS:${job.jobVersionId}:${DETERMINISTIC_EXTRACTOR_VERSION}:reextract-${job.requirementSetId}`,
    ]);
  });

  it("a refused version fails the run (all or nothing); --allow-partial exits 0 and commits only the non-refused versions", async () => {
    const good = await stale("cli-partial-good");
    const refused = await stale("cli-partial-removed");
    await s().db.query(
      `UPDATE canonical_jobs SET processing_state = 'MANUALLY_REMOVED', processing_status = 'MANUALLY_REMOVED'
        WHERE workspace_id = $1 AND id = $2`, [s().ctx.workspaceId, refused.canonicalJobId]);
    const apply = ["--apply", `--confirm-workspace=${s().ctx.workspaceId}`, ...versionArgs(good, refused)];

    const before = await hashes();
    const dry = await command(versionArgs(good, refused));
    expect(dry.exitCode).toBe(1);
    expect(dry.lines.join("\n")).toContain("JOB_MANUALLY_REMOVED");

    const strict = await command(apply);
    expect(strict.exitCode).toBe(1);
    expect(await hashes()).toBe(before);

    const partial = await command([...apply, "--allow-partial"]);
    expect(partial.exitCode).toBe(0);
    expect(partial.lines.join("\n")).toContain("REFUSED JOB_MANUALLY_REMOVED");
    expect(await reextractTasks(good)).toHaveLength(1);
    expect(await reextractTasks(refused)).toHaveLength(0);
  });
});
