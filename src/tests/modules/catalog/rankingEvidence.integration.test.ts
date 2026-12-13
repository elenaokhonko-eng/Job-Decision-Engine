import crypto from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { parseArguments, runEvidenceRepairCommand } from "../../../app/rankingEvidenceRepair/run.js";
import { runMigrations } from "../../../db/migrate.js";
import { isLocalPostgresConnectionString, pgConnectionConfig } from "../../../db/pgSsl.js";
import {
  DEFAULT_EVIDENCE_REPAIR_MAX,
  EvidenceRepairInputError,
  assertEvidenceClearRequested,
  parseEvidenceRepairMax,
} from "../../../modules/catalog/index.js";
import { countByState, idPrefix } from "../../../modules/catalog/domain/rankingEvidence.js";
import { reportRankingIntegrity } from "../../../pipeline/rankingIntegrity.js";
import { deciderReachableSql } from "../../../tasks/seedQueryScope.js";
import { resolveWorkspaceContext } from "../../../workspace/context.js";

// The repair of ranking evidence the decider can never reach, against a real PostgreSQL schema with invented jobs.
const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "";
const skipReal = !databaseUrl || !isLocalPostgresConnectionString(databaseUrl);
if (process.env.REQUIRE_POSTGRES_INTEGRATION === "true" && skipReal) {
  throw new Error("CI must run the ranking evidence repair tests against its PostgreSQL service.");
}

describe("ranking evidence repair: pure rules", () => {
  it("--max defaults to 100, accepts 1 to 5000 and refuses anything else without echoing it", () => {
    expect(parseEvidenceRepairMax(null)).toBe(DEFAULT_EVIDENCE_REPAIR_MAX);
    expect(DEFAULT_EVIDENCE_REPAIR_MAX).toBe(100);
    expect(parseEvidenceRepairMax("1")).toBe(1);
    expect(parseEvidenceRepairMax("5000")).toBe(5000);
    for (const bad of ["0", "-1", "5001", "1.5", "ten", "007", "postgres://user:secret@host/db"]) {
      expect(() => parseEvidenceRepairMax(bad), bad).toThrow(EvidenceRepairInputError);
    }
    expect(() => parseEvidenceRepairMax("postgres://user:secret@host/db")).toThrow(/^(?!.*secret)/);
  });

  it("--apply needs the caller's environment switch and a typed workspace id; a dry run needs neither", () => {
    expect(() => assertEvidenceClearRequested({ apply: false, allowedSwitch: undefined, confirmedWorkspaceId: null })).not.toThrow();
    expect(() => assertEvidenceClearRequested({ apply: true, allowedSwitch: undefined, confirmedWorkspaceId: "w" })).toThrow(/RANKING_EVIDENCE_CLEAR_ALLOWED/);
    expect(() => assertEvidenceClearRequested({ apply: true, allowedSwitch: "yes", confirmedWorkspaceId: "w" })).toThrow(/RANKING_EVIDENCE_CLEAR_ALLOWED/);
    expect(() => assertEvidenceClearRequested({ apply: true, allowedSwitch: "true", confirmedWorkspaceId: null })).toThrow(/--confirm-workspace/);
    expect(() => assertEvidenceClearRequested({ apply: true, allowedSwitch: "true", confirmedWorkspaceId: "w" })).not.toThrow();
  });

  it("counts by state and shortens ids to eight characters", () => {
    expect(countByState([{ processingState: "UNMATCHED" }, { processingState: null }, { processingState: "UNMATCHED" }, { processingState: "MANUALLY_REMOVED" }]))
      .toEqual({ MANUALLY_REMOVED: 1, NULL: 1, UNMATCHED: 2 });
    expect(idPrefix("12345678-aaaa-bbbb-cccc-1234567890ab")).toBe("12345678");
  });

  it("parses the options and refuses an unknown, empty or repeated one", () => {
    expect(parseArguments(["--target", "replay", "--max=7", "--apply", "--confirm-workspace=abc"])).toMatchObject({ target: "replay", max: "7", apply: true, confirmWorkspace: "abc" });
    for (const bad of [["--unknown"], ["--max="], ["--max=1", "--max=2"], ["--apply", "--apply"]]) {
      expect(() => parseArguments(bad)).toThrow(/not a known option/);
    }
  });
});

const schema = `ranking_evidence_${crypto.randomUUID().replaceAll("-", "")}`;
const REPLAY_BRANCH = "br-replay-copy-123";
let admin: pg.Pool | undefined;
let pool: pg.Pool;
let workspaceId = "";

const urlFor = (branch: string | null): string => {
  const url = new URL(databaseUrl);
  url.searchParams.set("options", `-c search_path=${schema},public${branch ? ` -c neon.branch_id=${branch}` : ""}`);
  return url.toString();
};
const replayEnv = (extra: Record<string, string> = {}, branch: string | null = REPLAY_BRANCH) => ({
  REPLAY_DATABASE_URL: urlFor(branch),
  REPLAY_BRANCH_ID: REPLAY_BRANCH,
  ...extra,
});
const DRY = ["--target=replay"];
const APPLY = () => ["--target=replay", "--apply", `--confirm-workspace=${workspaceId}`];
const SWITCH = { RANKING_EVIDENCE_CLEAR_ALLOWED: "true" };
const run = (argv: string[], env: Record<string, string> = {}) =>
  runEvidenceRepairCommand(argv, replayEnv(env), { approveReplayTarget: () => undefined });

interface JobOptions {
  readonly state: string;
  readonly outcome?: string | null;
  readonly score?: number | null;
  readonly archived?: boolean;
  readonly fixture?: boolean;
  /** The posting the decider needs to reach the job: complete description, a version and source content. */
  readonly reachableContent?: boolean;
  readonly evidence?: boolean;
}

async function createJob(options: JobOptions): Promise<string> {
  const id = crypto.randomUUID();
  const versionId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO canonical_jobs (id, workspace_id, company_name, normalized_title, canonical_url, processing_state, processing_status,
       primary_lane, is_test_fixture, recommendation_outcome, recommendation_eligibility, recommendation_requirement_score,
       deterministic_match_score, recommendation_coverage_score)
     VALUES ($1, $2, 'Evidence Fixture Co', 'evidence fixture role', $3, $4, $4, 'CORE_AI_DATA', $5, $6, 'ELIGIBLE', $7, 61, 0.5)`,
    [id, workspaceId, `https://example.invalid/${id}`, options.state, options.fixture === true, options.outcome === undefined ? "REVIEW" : options.outcome, options.score ?? null],
  );
  if (options.reachableContent) {
    await pool.query(
      `INSERT INTO job_versions (id, workspace_id, canonical_job_id, content_hash, description_text) VALUES ($1, $2, $3, $4, 'Synthetic posting.')`,
      [versionId, workspaceId, id, `hash-${id}`],
    );
    await pool.query(
      `UPDATE canonical_jobs SET latest_job_version_id = $3, description_quality_status = 'COMPLETE' WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, id, versionId],
    );
    await pool.query(
      `INSERT INTO raw_job_observations (workspace_id, source_name, source_external_id, source_url, company_name, title,
         description_raw, raw_payload, raw_payload_hash, job_version_id)
       VALUES ($1, 'GREENHOUSE', $2, $3, 'Evidence Fixture Co', 'evidence fixture role', 'Synthetic posting.', '{}'::jsonb, $4, $5)`,
      [workspaceId, `ev-${id}`, `https://boards.greenhouse.io/example/jobs/${id}`, crypto.randomBytes(32).toString("hex"), versionId],
    );
  }
  if (options.evidence !== false) {
    await pool.query(
      `UPDATE canonical_jobs
          SET recommendation_score_policy = 'm1|role_shape_v1',
              recommendation_degree_asked_for = 'A doctoral degree is required.',
              recommendation_role_signals = '[{"code":"DEGREE_GAP_FLAGGED","penalty":0.06,"source":"DESCRIPTION","quote":"A doctoral degree is required."}]'::jsonb,
              recommendation_evidence_confidence = 'LOW'
        WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, id],
    );
  }
  if (options.archived) {
    const runId = (await pool.query(
      `INSERT INTO job_archive_runs (run_started_at, cutoff_at, mode, status) VALUES (NOW(), NOW() - interval '1 second', 'APPLY', 'RUNNING') RETURNING id::text`,
    )).rows[0].id as string;
    await pool.query(
      `UPDATE canonical_jobs SET archived_at = NOW(), archive_reason = 'TEST', archive_age_basis = 'OBSERVED_AGE_PUBLICATION_UNKNOWN',
              archive_reference_at = NOW(), archive_run_id = $3 WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, id, runId],
    );
  }
  return id;
}

const EVIDENCE = ["recommendation_score_policy", "recommendation_degree_asked_for", "recommendation_role_signals", "recommendation_evidence_confidence"];
const rowOf = async (id: string) => (await pool.query(`SELECT * FROM canonical_jobs WHERE workspace_id = $1 AND id = $2`, [workspaceId, id])).rows[0];
const withoutEvidence = (row: Record<string, unknown>) => {
  const copy = { ...row };
  for (const column of [...EVIDENCE, "updated_at"]) delete copy[column];
  return copy;
};
const hasEvidence = (row: Record<string, unknown>) =>
  row.recommendation_score_policy !== null || row.recommendation_degree_asked_for !== null ||
  row.recommendation_evidence_confidence !== null || JSON.stringify(row.recommendation_role_signals) !== "[]";
const snapshot = async () => (await pool.query(`SELECT * FROM canonical_jobs WHERE workspace_id = $1 ORDER BY id`, [workspaceId])).rows;
const evidenceWithoutScore = async () => {
  const client = await pool.connect();
  try {
    return (await reportRankingIntegrity(client, workspaceId)).evidenceWithoutScore;
  } finally {
    client.release();
  }
};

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

describe.skipIf(skipReal)("clearing ranking evidence that has no score and that the decider cannot reach (PostgreSQL)", () => {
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

  // One run of the whole story in order: the fixtures below are shared by the tests that follow.
  const ids: Record<string, string> = {};

  it("the fixture is what production holds: v7 leftovers on an unreachable job, and the decider's own seed does not select it", async () => {
    ids.unmatched = await createJob({ state: "UNMATCHED", outcome: "SKIP" });
    ids.removed = await createJob({ state: "MANUALLY_REMOVED", outcome: "REVIEW" });
    // The decider reaches this one (state NEEDS_VERIFICATION, an outcome, complete content): its v8 re-decision clears it, not this repair.
    ids.reachable = await createJob({ state: "NEEDS_VERIFICATION", outcome: "REVIEW", reachableContent: true });
    // A score is stored: the evidence belongs to it.
    ids.scored = await createJob({ state: "UNMATCHED", outcome: "SKIP", score: 0.42 });
    ids.archived = await createJob({ state: "UNMATCHED", outcome: "SKIP", archived: true });
    ids.fixture = await createJob({ state: "UNMATCHED", outcome: "SKIP", fixture: true });
    ids.clean = await createJob({ state: "UNMATCHED", outcome: "SKIP", evidence: false });

    const reachable = (await pool.query<{ id: string }>(
      `SELECT c.id::text AS id FROM canonical_jobs c WHERE c.workspace_id = $1 AND ${deciderReachableSql("c")}`,
      [workspaceId],
    )).rows.map((row) => row.id);
    expect(reachable).toEqual([ids.reachable]);
    // The must-be-zero check counts the unreachable job, the removed job and the reachable job; not the scored, archived, fixture or clean ones.
    expect(await evidenceWithoutScore()).toBe(3);
  });

  it("a dry run reads in a READ ONLY transaction, writes nothing and prints counts, states and 8-character prefixes only", async () => {
    const before = await snapshot();
    let result: Awaited<ReturnType<typeof run>> | undefined;
    const statements = await statementsOf(async () => {
      result = await run(DRY);
    });
    expect(result!.exitCode).toBe(0);
    const text = result!.lines.join("\n");
    expect(text).toMatch(/mode=DRY RUN max=100/);
    expect(text).toMatch(/evidenceWithoutScore before=3/);
    expect(text).toMatch(/candidates=2 selected=2 by_state: MANUALLY_REMOVED=1 UNMATCHED=1/);
    expect(text).toContain(idPrefix(ids.unmatched));
    expect(text).toContain(idPrefix(ids.removed));
    expect(text).not.toContain(ids.unmatched);
    expect(text).not.toContain(idPrefix(ids.reachable));
    expect(text).not.toMatch(/Evidence Fixture|evidence fixture|postgres|password/i);
    expect(statements.some((s) => /^BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY/.test(s))).toBe(true);
    expect(statements.some((s) => /^(INSERT|UPDATE|DELETE)\b/i.test(s))).toBe(false);
    expect(statements.some((s) => /^COMMIT/.test(s))).toBe(false);
    expect(await snapshot()).toEqual(before);
  });

  it("--apply is refused without the environment switch, without --confirm-workspace, and with another workspace id; nothing is written", async () => {
    const before = await snapshot();
    const noSwitch = await run(APPLY());
    expect(noSwitch.exitCode).toBe(1);
    expect(noSwitch.lines.join("\n")).toMatch(/RANKING_EVIDENCE_CLEAR_ALLOWED/);
    const noConfirm = await run(["--target=replay", "--apply"], SWITCH);
    expect(noConfirm.exitCode).toBe(1);
    expect(noConfirm.lines.join("\n")).toMatch(/--confirm-workspace/);
    const wrong = await run(["--target=replay", "--apply", `--confirm-workspace=${crypto.randomUUID()}`], SWITCH);
    expect(wrong.exitCode).toBe(1);
    expect(wrong.lines.join("\n")).toMatch(/must equal the resolved workspace id/);
    const badMax = await run([...APPLY(), "--max=0"], SWITCH);
    expect(badMax.exitCode).toBe(1);
    expect(await snapshot()).toEqual(before);
  });

  it("refuses a connection that reports another branch, and a production target without its flags, before reading anything", async () => {
    const before = await snapshot();
    const otherBranch = await runEvidenceRepairCommand([...APPLY()], replayEnv(SWITCH, "br-some-other-branch"), { approveReplayTarget: () => undefined });
    expect(otherBranch.exitCode).toBe(1);
    const production = await runEvidenceRepairCommand(["--target=production"], { ...replayEnv(), DATABASE_URL_UNPOOLED: urlFor(null) }, { approveReplayTarget: () => undefined });
    expect(production.exitCode).toBe(1);
    expect(production.lines.join("\n")).toMatch(/Refused or failed/);
    expect(await snapshot()).toEqual(before);
  });

  it("clears exactly the four columns of the unreachable jobs and nothing else; reachable, scored, archived and fixture jobs are untouched", async () => {
    const before = Object.fromEntries(await Promise.all(Object.entries(ids).map(async ([name, id]) => [name, await rowOf(id)] as const)));
    const result = await run(APPLY(), SWITCH);
    expect(result.exitCode).toBe(0);
    const text = result.lines.join("\n");
    expect(text).toMatch(/mode=APPLY/);
    expect(text).toMatch(/evidenceWithoutScore before=3/);
    expect(text).toMatch(/cleared=2 evidenceWithoutScore after=1/);

    for (const name of ["unmatched", "removed"]) {
      const after = await rowOf(ids[name]);
      expect(after.recommendation_score_policy).toBeNull();
      expect(after.recommendation_degree_asked_for).toBeNull();
      expect(after.recommendation_role_signals).toEqual([]);
      expect(after.recommendation_evidence_confidence).toBeNull();
      // Outcome, eligibility, score, coverage, raw score, state and the decision pointer are what they were.
      expect(withoutEvidence(after)).toEqual(withoutEvidence(before[name]));
      expect(after.updated_at.getTime()).toBeGreaterThan(before[name].updated_at.getTime());
    }
    expect((await rowOf(ids.unmatched)).recommendation_outcome).toBe("SKIP");
    expect((await rowOf(ids.removed)).recommendation_outcome).toBe("REVIEW");
    expect((await rowOf(ids.removed)).processing_state).toBe("MANUALLY_REMOVED");
    // The rest is byte-for-byte the same row, updated_at included.
    for (const name of ["reachable", "scored", "archived", "fixture", "clean"]) {
      expect(await rowOf(ids[name]), name).toEqual(before[name]);
    }
    expect(hasEvidence(await rowOf(ids.reachable))).toBe(true);
    expect(hasEvidence(await rowOf(ids.scored))).toBe(true);
    expect(await evidenceWithoutScore()).toBe(1);
  });

  it("a re-run is a no-op, and once the decider-reachable job is re-decided (scored or cleared) the check is zero", async () => {
    const before = await snapshot();
    const again = await run(APPLY(), SWITCH);
    expect(again.exitCode).toBe(0);
    expect(again.lines.join("\n")).toMatch(/candidates=0 selected=0 by_state: none/);
    expect(again.lines.join("\n")).toMatch(/cleared=0 evidenceWithoutScore after=1/);
    expect(await snapshot()).toEqual(before);

    // What the v8 decider does for a reachable job it re-decides: it clears the evidence of an unscored job.
    await pool.query(
      `UPDATE canonical_jobs SET recommendation_score_policy = NULL, recommendation_degree_asked_for = NULL,
              recommendation_role_signals = '[]'::jsonb, recommendation_evidence_confidence = NULL WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, ids.reachable],
    );
    expect(await evidenceWithoutScore()).toBe(0);
  });

  it("--max caps one run; the next run takes the rest; the dry run reports the total beside the cap", async () => {
    const batch = [await createJob({ state: "UNMATCHED", outcome: "SKIP" }), await createJob({ state: "UNMATCHED", outcome: "SKIP" }), await createJob({ state: "UNMATCHED", outcome: "SKIP" })];
    const dry = await run([...DRY, "--max=2"]);
    expect(dry.lines.join("\n")).toMatch(/candidates=3 selected=2 by_state: UNMATCHED=2/);
    const first = await run([...APPLY(), "--max=2"], SWITCH);
    expect(first.lines.join("\n")).toMatch(/cleared=2 evidenceWithoutScore after=1/);
    const left = (await Promise.all(batch.map(async (id) => hasEvidence(await rowOf(id))))).filter(Boolean);
    expect(left).toHaveLength(1);
    const second = await run([...APPLY(), "--max=2"], SWITCH);
    expect(second.lines.join("\n")).toMatch(/cleared=1 evidenceWithoutScore after=0/);
    expect(await evidenceWithoutScore()).toBe(0);
  });

  it("a job that is scored between the read and the write is left alone by the statement itself", async () => {
    const id = await createJob({ state: "UNMATCHED", outcome: "SKIP" });
    const decider = await pool.connect();
    const repair = await pool.connect();
    try {
      const { clearUnscoredRankingEvidence } = await import("../../../modules/catalog/index.js");
      const input = { workspaceId, reachableSql: deciderReachableSql("c"), max: 100 };
      // A decider write holds the row, uncommitted; the repair reads the job as a candidate and its UPDATE waits for the row.
      await decider.query("BEGIN");
      await decider.query(`UPDATE canonical_jobs SET recommendation_requirement_score = 0.3 WHERE workspace_id = $1 AND id = $2`, [workspaceId, id]);
      const attempt = clearUnscoredRankingEvidence(repair, input).then(() => "cleared", (error: Error) => error.message);
      await new Promise((resolve) => setTimeout(resolve, 500));
      await decider.query("COMMIT");
      // The statement tests the job again after the wait: it is scored now, nothing changes, and the run refuses (the caller rolls back).
      expect(await attempt).toMatch(/Refusing: the number of jobs cleared differs/);
      expect(hasEvidence(await rowOf(id))).toBe(true);
    } finally {
      decider.release();
      repair.release();
    }
  });
});
