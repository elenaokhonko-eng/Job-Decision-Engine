import crypto from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { runOwnerHoldCommand } from "../../../app/ownerArchiveHolds/run.js";
import { runMigrations } from "../../../db/migrate.js";
import { KNOWN_PRODUCTION_BRANCH_ID } from "../../../db/migrationTarget.js";
import { isLocalPostgresConnectionString, pgConnectionConfig } from "../../../db/pgSsl.js";
import { runJobArchive } from "../../../services/jobArchive.js";
import { resolveWorkspaceContext } from "../../../workspace/context.js";

// The owner-hold command against a real PostgreSQL schema with invented jobs, then the real archive run over the same rows.
const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "";
const skipReal = !databaseUrl || !isLocalPostgresConnectionString(databaseUrl);
if (process.env.REQUIRE_POSTGRES_INTEGRATION === "true" && skipReal) {
  throw new Error("CI must run the owner archive hold tests against its PostgreSQL service.");
}

const schema = `owner_holds_${crypto.randomUUID().replaceAll("-", "")}`;
const REPLAY_BRANCH = "br-replay-copy-123";
let admin: pg.Pool | undefined;
let pool: pg.Pool;
let workspaceId = "";

const urlFor = (branch: string | null): string => {
  const url = new URL(databaseUrl);
  url.searchParams.set("options", `-c search_path=${schema},public${branch ? ` -c neon.branch_id=${branch}` : ""}`);
  return url.toString();
};
const replayEnv = (branch: string | null = REPLAY_BRANCH) => ({ REPLAY_DATABASE_URL: urlFor(branch), REPLAY_BRANCH_ID: REPLAY_BRANCH });

const longDescription = "A hands-on role building and maintaining production systems. ".repeat(8);

async function createJob(workspace: string, over: { archived?: boolean } = {}): Promise<{ id: string; versionId: string }> {
  const id = crypto.randomUUID();
  const versionId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO canonical_jobs (id, workspace_id, company_name, normalized_title, canonical_url, location,
       workplace_type, employment_type, processing_state, processing_status, primary_lane, is_test_fixture)
     VALUES ($1, $2, $3, 'owner hold test role', $4, 'Singapore', 'REMOTE', 'FULL_TIME',
             'HARD_REJECTED', 'HARD_REJECTED', 'CORE_AI_DATA', FALSE)`,
    [id, workspace, `Hold Test ${id.slice(0, 8)}`, `https://jobs.example.test/${id}`],
  );
  const recent = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString();
  await pool.query(
    `INSERT INTO job_versions (id, workspace_id, canonical_job_id, content_hash, description_text, observed_at,
       source_published_at, first_seen_at, last_seen_at, freshness_basis, freshness_confidence)
     VALUES ($1, $2, $3, $4, $5, $6, $6, $6, $6, 'POSTED_AT', 100)`,
    [versionId, workspace, id, `content-${id}`, longDescription, recent],
  );
  await pool.query(`UPDATE canonical_jobs SET latest_job_version_id = $1 WHERE workspace_id = $2 AND id = $3`, [versionId, workspace, id]);
  // A deterministic hard-gate outcome, as src/pipeline/hardGate.ts persists it: the hard-rejected archive rule takes the job.
  await pool.query(
    `UPDATE canonical_jobs SET gate_decision = 'HARD_REJECT', rejection_reason = 'ONSITE_ONLY' WHERE workspace_id = $1 AND id = $2`,
    [workspace, id],
  );
  await pool.query(
    `INSERT INTO gate_decisions (workspace_id, canonical_job_id, job_version_id, decision, rejection_codes, created_at)
     VALUES ($1, $2, $3, 'HARD_REJECT', '["ONSITE_ONLY"]'::jsonb, $4)`,
    [workspace, id, versionId, new Date(Date.now() - 3 * 60 * 60 * 1000)],
  );
  if (over.archived) {
    const runId = (await pool.query(
      `INSERT INTO job_archive_runs (run_started_at, cutoff_at, mode, status) VALUES (NOW(), NOW() - interval '1 second', 'APPLY', 'RUNNING') RETURNING id::text`,
    )).rows[0].id as string;
    await pool.query(
      `UPDATE canonical_jobs SET archived_at = NOW(), archive_reason = 'TEST', archive_age_basis = 'OBSERVED_AGE_PUBLICATION_UNKNOWN',
              archive_reference_at = NOW(), archive_run_id = $3 WHERE workspace_id = $1 AND id = $2`,
      [workspace, id, runId],
    );
  }
  return { id, versionId };
}

const holds = async (id?: string) =>
  (await pool.query(
    `SELECT id::text, canonical_job_id::text, hold_type, hold_reason, created_by, expires_at, released_at
       FROM job_archive_holds WHERE workspace_id = $1 ${id ? "AND canonical_job_id = $2" : ""} ORDER BY id`,
    id ? [workspaceId, id] : [workspaceId],
  )).rows;
const snapshot = async () => ({
  holds: await holds(),
  jobs: (await pool.query(`SELECT * FROM canonical_jobs WHERE workspace_id = $1 ORDER BY id`, [workspaceId])).rows,
});
const common = (_ids: string[]) => ["--target=replay", `--workspace=${workspaceId}`, "--reason=rated yes by owner", "--days=30"];
const run = (ids: string[], extra: string[] = []) =>
  runOwnerHoldCommand([...common(ids), "--ids-file=list.json", ...extra], replayEnv(), {
    approveReplayTarget: () => undefined,
    readIdsFile: () => JSON.stringify(ids),
  });

async function statementsOf(work: () => Promise<unknown>): Promise<string[]> {
  const spy = vi.spyOn(pg.Client.prototype, "query");
  try {
    await work();
    return spy.mock.calls.map((call) => {
      const first = call[0] as unknown;
      return String(typeof first === "string" ? first : (first as { text: string }).text).trim();
    });
  } finally {
    spy.mockRestore();
  }
}

describe.skipIf(skipReal)("owner archive holds on a named database", () => {
  beforeAll(async () => {
    admin = new pg.Pool(pgConnectionConfig(databaseUrl));
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new pg.Pool({ ...pgConnectionConfig(databaseUrl), options: `-c search_path=${schema},public` });
    const client = await pool.connect();
    try {
      await runMigrations(client);
      workspaceId = (await resolveWorkspaceContext(client)).workspaceId;
    } finally {
      client.release();
    }
  }, 240_000);

  afterAll(async () => {
    await pool?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  });

  it("a dry run reads in a READ ONLY transaction and writes nothing", async () => {
    const a = await createJob(workspaceId);
    const archived = await createJob(workspaceId, { archived: true });
    const unknown = crypto.randomUUID();
    const before = await snapshot();
    const statements = await statementsOf(async () => {
      const result = await run([a.id, archived.id, unknown].sort());
      // An unknown id makes the dry run exit non-zero, because --apply would refuse.
      expect(result.exitCode).toBe(1);
      const text = result.lines.join("\n");
      expect(text).toMatch(new RegExp(`${a.id} exists=yes state=HARD_REJECTED archived=no active_hold_until=none user_preserve_hold=no action=CREATE_HOLD`));
      expect(text).toMatch(new RegExp(`${archived.id} .*archived=yes .*action=SKIP_ARCHIVED`));
      expect(text).toMatch(new RegExp(`${unknown} exists=NO .*action=UNKNOWN_ID`));
      expect(text).toMatch(/would_create=1 already_held=0 archived_skipped=1 unknown=1/);
      expect(text).not.toMatch(/owner hold test role|Hold Test/i);
    });
    expect(statements.some((s) => /^BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY/.test(s))).toBe(true);
    expect(statements.some((s) => /^(INSERT|UPDATE|DELETE)\b/i.test(s))).toBe(false);
    expect(statements.some((s) => /^COMMIT/.test(s))).toBe(false);
    expect(await snapshot()).toEqual(before);
    const clean = await run([a.id]);
    expect(clean.exitCode).toBe(0);
    expect(await snapshot()).toEqual(before);
  });

  it("--apply creates USER_PRESERVE holds, skips an archived job, and a re-run is idempotent", async () => {
    const a = await createJob(workspaceId);
    const b = await createJob(workspaceId);
    const archived = await createJob(workspaceId, { archived: true });
    const ids = [a.id, b.id, archived.id].sort();
    const first = await run(ids, ["--apply"]);
    expect(first.exitCode).toBe(0);
    expect(first.lines.join("\n")).toMatch(/holds_created=2 already_held=0 archived_skipped=1/);
    for (const id of [a.id, b.id]) {
      const rows = await holds(id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ hold_type: "USER_PRESERVE", hold_reason: "rated yes by owner", created_by: "script:hold_jobs_from_list", released_at: null });
      const days = (new Date(rows[0].expires_at).getTime() - Date.now()) / 86_400_000;
      expect(days).toBeGreaterThan(29.9);
      expect(days).toBeLessThan(30.1);
    }
    expect(await holds(archived.id)).toHaveLength(0);

    const before = await snapshot();
    const again = await run(ids, ["--apply"]);
    expect(again.exitCode).toBe(0);
    expect(again.lines.join("\n")).toMatch(/holds_created=0 already_held=2 archived_skipped=1/);
    expect(await snapshot()).toEqual(before);
  });

  it("an unknown id, or an id of another workspace, aborts the whole run with nothing written", async () => {
    const a = await createJob(workspaceId);
    const other = (await pool.query(
      `INSERT INTO workspaces (workspace_key, display_name) VALUES ($1, 'Other') RETURNING id::text`,
      [`other-${crypto.randomUUID()}`],
    )).rows[0].id as string;
    const elsewhere = await createJob(other);
    const before = await snapshot();
    for (const stranger of [crypto.randomUUID(), elsewhere.id]) {
      const result = await run([a.id, stranger].sort(), ["--apply"]);
      expect(result.exitCode).toBe(1);
      expect(result.lines.join("\n")).toMatch(/Refusing: 1 listed id\(s\) are not jobs of this workspace; nothing was written/);
      expect(await snapshot()).toEqual(before);
    }
    expect(await holds(a.id)).toHaveLength(0);
  });

  it("refuses a connection that reports another branch before reading anything", async () => {
    const a = await createJob(workspaceId);
    const result = await runOwnerHoldCommand(
      [...common([a.id]), "--ids-file=list.json", "--apply"],
      replayEnv("br-some-other-branch"),
      { approveReplayTarget: () => undefined, readIdsFile: () => JSON.stringify([a.id]) },
    );
    expect(result.exitCode).toBe(1);
    expect(await holds(a.id)).toHaveLength(0);
  });

  it("production target needs the known production branch", async () => {
    const a = await createJob(workspaceId);
    const result = await runOwnerHoldCommand(
      ["--target=production", "--confirm-production", `--expect-branch=${KNOWN_PRODUCTION_BRANCH_ID}`, `--workspace=${workspaceId}`, "--reason=r", "--ids-file=l.json"],
      { DATABASE_URL_UNPOOLED: urlFor(KNOWN_PRODUCTION_BRANCH_ID) },
      { readIdsFile: () => JSON.stringify([a.id]) },
    );
    expect(result.exitCode).toBe(0);
    expect(result.lines.join("\n")).toMatch(/mode=DRY RUN/);
  });

  it("the archive run then skips the held job and archives the unheld one", async () => {
    const held = await createJob(workspaceId);
    const unheld = await createJob(workspaceId);
    expect((await run([held.id], ["--apply"])).exitCode).toBe(0);

    const report = await runJobArchive(pool, {
      mode: "APPLY", rule: "hard-rejected", workspaceId, runStartedAt: new Date(), maxArchives: 500,
    });
    expect(report.run_status).toBe("SUCCEEDED");
    const archivedAt = async (id: string) =>
      (await pool.query(`SELECT archived_at FROM canonical_jobs WHERE workspace_id = $1 AND id = $2`, [workspaceId, id])).rows[0].archived_at;
    expect(await archivedAt(held.id)).toBeNull();
    expect(await archivedAt(unheld.id)).not.toBeNull();
    expect(report.hard_rejected.candidates.map((candidate) => candidate.canonical_job_id)).not.toContain(held.id);
    expect(report.hard_rejected.protected_count).toBeGreaterThanOrEqual(1);
  });
});
