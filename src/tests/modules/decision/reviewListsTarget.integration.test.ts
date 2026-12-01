import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { runReviewListsCommand } from "../../../app/reviewLists.js";
import { KNOWN_PRODUCTION_BRANCH_ID } from "../../../db/migrationTarget.js";
import { runMigrations } from "../../../db/migrate.js";
import { isLocalPostgresConnectionString, pgConnectionConfig } from "../../../db/pgSsl.js";
import { withReadOnlySession } from "../../../platform/persistence/index.js";
import { resolveWorkspaceContext, type WorkspaceContext } from "../../../workspace/context.js";
import { createProfile, createReadyJob } from "../../fixtures/readyJobFixture.js";

// The review-lists command against a named database: read only, identified, migrated. Real PostgreSQL, private schema,
// invented data only. A local server reports whatever neon.branch_id the session is given, so the production branch
// check runs here as it is, against the local database.
const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "";
const skipReal = !databaseUrl || !isLocalPostgresConnectionString(databaseUrl);
if (process.env.REQUIRE_POSTGRES_INTEGRATION === "true" && skipReal) {
  throw new Error("CI must run the review list target tests against its PostgreSQL service.");
}

const schema = `review_target_${crypto.randomUUID().replaceAll("-", "")}`;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "jde-review-target-"));
const privateDir = path.join(root, "private");
const reviewDir = path.join(privateDir, "review");
const designFile = path.join(privateDir, "profile", "ranking_design.json");
let admin: pg.Pool | undefined;
let pool: pg.Pool;
let workspace: WorkspaceContext;

const urlFor = (branch: string | null): string => {
  const url = new URL(databaseUrl);
  url.searchParams.set("options", `-c search_path=${schema},public${branch ? ` -c neon.branch_id=${branch}` : ""}`);
  return url.toString();
};

const production = (name: string, extra: string[] = [], workspaceId = workspace.workspaceId) => [
  "--target=production", "--confirm-production", `--confirm-workspace=${workspaceId}`,
  `--expect-branch=${KNOWN_PRODUCTION_BRANCH_ID}`, `--private-dir=${privateDir}`, `--design=${designFile}`,
  "--without-check", `--name=${name}`, ...extra,
];

async function command(argv: string[], branch: string | null = KNOWN_PRODUCTION_BRANCH_ID): Promise<string[]> {
  const output: string[] = [];
  await runReviewListsCommand(argv, { DATABASE_URL_UNPOOLED: urlFor(branch) }, { log: (line) => output.push(line) });
  return output;
}

/** Every statement any client sends while `work` runs. */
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

const rowCounts = async () => (await pool.query(
  `SELECT (SELECT COUNT(*) FROM canonical_jobs) AS jobs, (SELECT MAX(xmin::text::bigint) FROM canonical_jobs) AS jobs_x,
          (SELECT COUNT(*) FROM job_availability_recheck_events) AS events, (SELECT COUNT(*) FROM gate_decisions) AS gates`,
)).rows[0];

describe.skipIf(skipReal)("review lists on a named database", () => {
  beforeAll(async () => {
    admin = new pg.Pool(pgConnectionConfig(databaseUrl));
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new pg.Pool({ ...pgConnectionConfig(databaseUrl), options: `-c search_path=${schema},public` });
    const client = await pool.connect();
    try {
      await runMigrations(client);
      workspace = await resolveWorkspaceContext(client);
    } finally {
      client.release();
    }
    const profileVersionId = await createProfile(pool, workspace);
    for (const company of ["Example Orchard", "Example Plain Co", "Example Third Co"]) {
      const job = await createReadyJob(pool, workspace, profileVersionId, { laneConfidence: "HIGH", matchScore: 50, withEvaluation: false });
      await pool.query(
        "UPDATE canonical_jobs SET company_name = $2, normalized_title = 'zorblat software engineer' WHERE id = $1",
        [job.canonicalJobId, company],
      );
    }
    const design = JSON.parse(fs.readFileSync("fixtures/ranking_design.example.json", "utf8"));
    design.employer_override.approved = true;
    delete design.role_types[1].requires;
    fs.mkdirSync(path.dirname(designFile), { recursive: true });
    fs.writeFileSync(designFile, JSON.stringify(design));
  }, 240_000);

  afterAll(async () => {
    await pool?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("writes the sheet and key without a check, and sends only reads inside one read-only transaction", async () => {
    const before = await rowCounts();
    let output: string[] = [];
    const statements = await statementsOf(async () => { output = await command(production("daily")); });
    expect(statements[0]).toBe("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY");
    expect(statements[1]).toBe("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    expect(statements.at(-1)).toBe("ROLLBACK");
    const between = statements.slice(2, -1);
    expect(between.length).toBeGreaterThan(5);
    for (const statement of between) {
      const sql = statement.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, "").trim();
      expect(sql).toMatch(/^(SELECT|WITH)\b/i);
      expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|MERGE|TRUNCATE|CREATE|ALTER|DROP|GRANT|COPY|COMMIT|SET)\s/i);
    }
    expect(await rowCounts()).toEqual(before);

    const sheet = fs.readFileSync(path.join(reviewDir, "review_lists_sheet_daily.md"), "utf8");
    expect(sheet).toContain("Availability was not checked for this list");
    expect(sheet).toContain("    Availability: not checked for this list");
    expect(fs.existsSync(path.join(reviewDir, "review_lists_key_daily.json"))).toBe(true);
    expect(fs.existsSync(path.join(reviewDir, "review_lists_job_ids_daily.txt"))).toBe(false);
    expect(fs.existsSync(path.join(reviewDir, "review_lists_draft_daily.json"))).toBe(false);
    expect(output.join("\n")).toContain(`target=production branch=${KNOWN_PRODUCTION_BRANCH_ID}`);
    expect(output.join("\n")).toContain("availability NOT CHECKED");
    expect(output.join("\n")).not.toMatch(/localhost|127\.0\.0\.1|postgres:|zorblat/);
  });

  it("does not overwrite a sheet or key without --replace", async () => {
    const files = ["sheet_daily.md", "key_daily.json"].map((name) => path.join(reviewDir, `review_lists_${name}`));
    const before = files.map((file) => fs.readFileSync(file, "utf8"));
    await expect(command(production("daily"))).rejects.toThrow(/already exist/);
    expect(files.map((file) => fs.readFileSync(file, "utf8"))).toEqual(before);
    await command(production("daily", ["--replace"]));
  });

  it("works with no earlier key file, and leaves out the jobs of any it finds", async () => {
    // The key of "daily" is an earlier one for the next run: its jobs are not listed again.
    const output = await command(production("next-day"));
    expect(output[0]).toContain("earlier key files=1 rated ids=3");
  });

  it("refuses a session that can write nothing, also outside its transaction", async () => {
    for (const statement of [
      "CREATE TABLE review_probe (id int)",
      "UPDATE canonical_jobs SET updated_at = NOW()",
    ]) {
      await expect(withReadOnlySession(
        pgConnectionConfig(urlFor(null)),
        () => undefined,
        async (db) => {
          await db.query("ROLLBACK");
          await db.query(statement);
        },
      )).rejects.toThrow(/read-only transaction/);
    }
    await expect(withReadOnlySession(pgConnectionConfig(urlFor(null)), () => undefined, (db) => db.query(
      "UPDATE canonical_jobs SET updated_at = NOW()",
    ))).rejects.toThrow(/read-only transaction/);
  });

  it("refuses another branch, a database that reports none, and another workspace, writing nothing", async () => {
    for (const branch of ["br-another-branch", null]) {
      await expect(command(production("refused"), branch)).rejects.toThrow(/not the approved production branch/);
    }
    await expect(command(production("refused", [], crypto.randomUUID()))).rejects.toThrow(/--confirm-workspace is not the id/);
    await expect(runReviewListsCommand(
      ["--target=replay", "--expect-branch=br-invented-branch", `--private-dir=${privateDir}`, `--design=${designFile}`, "--name=refused"],
      { REPLAY_DATABASE_URL: urlFor(null), REPLAY_BRANCH_ID: "br-invented-branch" },
      { log: () => undefined, approve: () => undefined },
    )).rejects.toThrow(/not the approved replay branch/);
    expect(fs.readdirSync(reviewDir).filter((name) => name.includes("refused"))).toEqual([]);
  });

  it.each(["125_closing_date_is_not_a_closure.sql", "129_job_recheck_link_view.sql"])(
    "refuses a database that lacks %s, and names it",
    async (migration) => {
      const { rows } = await pool.query(
        "DELETE FROM schema_migrations WHERE version = $1 RETURNING version, applied_at",
        [migration],
      );
      try {
        await expect(command(production("unmigrated"))).rejects.toThrow(`the database lacks ${migration}.`);
        expect(fs.readdirSync(reviewDir).filter((name) => name.includes("unmigrated"))).toEqual([]);
      } finally {
        await pool.query("INSERT INTO schema_migrations (version, applied_at) VALUES ($1, $2)", [rows[0].version, rows[0].applied_at]);
      }
    },
  );
});
