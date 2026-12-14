import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runMigrations } from "../../db/migrate.js";
import { isLocalPostgresConnectionString, pgConnectionConfig } from "../../db/pgSsl.js";
import { resolvePostingAge } from "../../modules/decision/index.js";
import { resolveWorkspaceContext, type WorkspaceContext } from "../../workspace/context.js";

// v_job_posting_age (migration 131) against a migrated schema, compared with the pure rule. Synthetic rows only.
const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "";
const skipReal = !databaseUrl || !isLocalPostgresConnectionString(databaseUrl);
const streamlitSource = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../streamlit_app.py"), "utf8");

const DAY = 24 * 60 * 60 * 1000;
// Half a day inside the day boundary, so the clock difference between the test and the database never changes the floor.
const ago = (days: number) => new Date(Date.now() - days * DAY - DAY / 2).toISOString();

describe.skipIf(skipReal)("v_job_posting_age (PostgreSQL)", () => {
  let pool: pg.Pool;
  let client: pg.PoolClient;
  let schemaName = "";
  let context: WorkspaceContext;

  interface VersionSeed { posted?: string | null; reposted?: string | null; basis?: string | null; firstSeen?: string | null }

  async function seed(versions: VersionSeed[]): Promise<string> {
    const job = await client.query<{ id: string }>(
      `INSERT INTO canonical_jobs (workspace_id, company_name, normalized_title, canonical_url, location_summary, workplace_type, employment_type)
       VALUES ($1, 'Age Fixture Co', 'Age fixture', $2, 'Singapore', 'UNKNOWN', 'PERMANENT') RETURNING id`,
      [context.workspaceId, `https://example.test/age/${crypto.randomUUID()}`],
    );
    let latest = "";
    for (const [index, version] of versions.entries()) {
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO job_versions (workspace_id, canonical_job_id, version_number, content_hash, description_text, observed_at,
                                   source_published_at, reposted_at, freshness_basis, first_seen_at)
         VALUES ($1, $2, $3, $4, 'Synthetic posting.', NOW(), $5, $6, $7, $8) RETURNING id`,
        [context.workspaceId, job.rows[0]!.id, index + 1, `age-${crypto.randomUUID()}`,
          version.posted ?? null, version.reposted ?? null, version.basis ?? null, version.firstSeen ?? null],
      );
      latest = inserted.rows[0]!.id;
    }
    await client.query("UPDATE canonical_jobs SET latest_job_version_id = $1 WHERE workspace_id = $2 AND id = $3", [latest, context.workspaceId, job.rows[0]!.id]);
    return job.rows[0]!.id;
  }

  async function ageOf(jobId: string) {
    const { rows } = await client.query<{ posting_age_basis: string; posting_age_basis_at: Date | null; posting_age_days: number | null }>(
      "SELECT posting_age_basis, posting_age_basis_at, posting_age_days FROM v_job_posting_age WHERE workspace_id = $1 AND canonical_job_id = $2",
      [context.workspaceId, jobId],
    );
    expect(rows).toHaveLength(1);
    return rows[0]!;
  }

  beforeAll(async () => {
    pool = new pg.Pool(pgConnectionConfig(databaseUrl));
    client = await pool.connect();
    schemaName = `posting_age_${crypto.randomUUID().replaceAll("-", "")}`;
    await client.query(`CREATE SCHEMA ${schemaName}`);
    await client.query(`SET search_path TO ${schemaName}, public`);
    await runMigrations(client);
    context = await resolveWorkspaceContext(client);
  });

  afterAll(async () => {
    await client?.query("RESET search_path").catch(() => undefined);
    if (schemaName) await client?.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`).catch(() => undefined);
    client?.release();
    await pool?.end();
  });

  const cases: Array<[string, VersionSeed[]]> = [
    ["a posting date", [{ posted: ago(10), basis: "POSTED_AT" }]],
    ["a confirmed repost after the posting date", [{ posted: ago(80), reposted: ago(5), basis: "REPOSTED_AT" }]],
    ["a repost date the source did not mark as a repost", [{ posted: ago(80), reposted: ago(5), basis: "POSTED_AT" }]],
    ["first seen only", [{ firstSeen: ago(30) }]],
    ["a posting date over a newer first seen", [{ posted: ago(60), basis: "POSTED_AT", firstSeen: ago(1) }]],
    ["no date at all", [{}]],
    ["a date in the future", [{ posted: new Date(Date.now() + 5 * DAY).toISOString(), basis: "POSTED_AT" }]],
    ["a re-import that wrote a newer version: first seen stays the earliest", [{ firstSeen: ago(40) }, { firstSeen: ago(1) }]],
  ];

  it.each(cases)("matches the pure rule for %s", async (_name, versions) => {
    const row = await ageOf(await seed(versions));
    const last = versions[versions.length - 1]!;
    const expected = resolvePostingAge({
      postedAt: last.posted,
      repostedAt: last.reposted,
      repostConfirmed: (last.basis ?? "").startsWith("REPOSTED_AT"),
      firstSeenAt: versions.map((version) => version.firstSeen).filter((value): value is string => Boolean(value)).sort()[0] ?? null,
    }, new Date());
    expect(row.posting_age_basis).toBe(expected.basis);
    expect(row.posting_age_days).toBe(expected.ageDays);
    expect(row.posting_age_basis_at?.toISOString() ?? null).toBe(expected.basisAt);
  });

  it("a later read gives a larger age from the same stored dates (read time, not stored)", async () => {
    const id = await seed([{ posted: ago(10), basis: "POSTED_AT" }]);
    const first = await ageOf(id);
    await client.query("UPDATE job_versions SET source_published_at = source_published_at - INTERVAL '3 days' WHERE workspace_id = $1 AND canonical_job_id = $2", [context.workspaceId, id]);
    expect((await ageOf(id)).posting_age_days).toBe((first.posting_age_days ?? 0) + 3);
  });

  it("the Top 10 and Apply Now queries read the age columns from the view", () => {
    for (const name of ["TOP_TEN_READY_QUERY", "APPLY_NOW_JOBS_QUERY"]) {
      const query = new RegExp(`${name}\\s*=\\s*"""([\\s\\S]*?)"""`).exec(streamlitSource)?.[1] ?? "";
      expect(query).toContain("v_job_posting_age");
      for (const column of ["posting_age_days", "posting_age_basis", "posting_age_basis_at"]) expect(query).toContain(column);
    }
  });
});
