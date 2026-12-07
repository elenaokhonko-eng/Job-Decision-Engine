import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { isLocalPostgresConnectionString } from "../../db/pgSsl.js";
import { runHardGates } from "../../pipeline/hardGate.js";
import { readSeedableObservations } from "../../app/productionRun/databaseReads.js";
import { openPipelineStack, type PipelineStack } from "../fixtures/pipelineStackFixture.js";

const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "";
const skipReal = !databaseUrl || !isLocalPostgresConnectionString(databaseUrl);
if (process.env.REQUIRE_POSTGRES_INTEGRATION === "true" && skipReal) {
  throw new Error("CI must run the hard-gate page-approval tests against its PostgreSQL service.");
}

let stack: PipelineStack | undefined;
const s = (): PipelineStack => {
  if (!stack) throw new Error("not initialised");
  return stack;
};

afterEach(() => vi.unstubAllGlobals());

describe.skipIf(skipReal)("hard gate: an unknown work mode does not request a page the run did not approve (PostgreSQL)", () => {
  beforeAll(async () => {
    stack = await openPipelineStack(databaseUrl, "pageapproval");
  }, 180_000);
  afterAll(async () => {
    await stack?.close();
  });

  async function gateOne(key: string, pageReadHosts?: readonly string[], location = "Asia") {
    const seeded = await s().seedRoutableJob(key, { workplaceType: "UNKNOWN", location });
    const fetchSpy = vi.fn(async () => new Response("<html><body>Work model: fully remote.</body></html>", { status: 200, headers: { "content-type": "text/html" } }));
    vi.stubGlobal("fetch", fetchSpy);
    const summary = await runHardGates(s().db, {
      context: s().ctx,
      canonicalJobIds: [seeded.canonicalJobId],
      reprocess: true,
      ...(pageReadHosts ? { pageReadHosts } : {}),
    });
    const { rows } = await s().db.query(
      `SELECT processing_state, gate_decision, rejection_reason, workplace_type FROM canonical_jobs WHERE workspace_id = $1 AND id = $2`,
      [s().ctx.workspaceId, seeded.canonicalJobId],
    );
    const { rows: enrichments } = await s().db.query(
      `SELECT 1 FROM work_mode_enrichments WHERE workspace_id = $1 AND canonical_job_id = $2`,
      [s().ctx.workspaceId, seeded.canonicalJobId],
    );
    return { summary, job: rows[0], fetchSpy, enrichments: enrichments.length, seeded };
  }

  it("ends NEEDS_VERIFICATION with no network call and no stored enrichment when no host is approved", async () => {
    const { summary, job, fetchSpy, enrichments } = await gateOne("none");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(summary.errors).toBe(0);
    expect(job.processing_state).toBe("NEEDS_VERIFICATION");
    expect(job.processing_state).not.toBe("HARD_REJECTED");
    expect(String(job.rejection_reason)).toContain("GATE_UNKNOWN_WORK_MODE");
    expect(enrichments).toBe(0);
  });

  it("a job with location Remote and an unknown work mode still passes the gate with no request and no enrichment row", async () => {
    const { job, fetchSpy, enrichments } = await gateOne("remote", undefined, "Remote");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(job.gate_decision).toBe("PASS");
    expect(enrichments).toBe(0);
  });

  it("reads the page when its host is approved", async () => {
    const { job, fetchSpy, enrichments } = await gateOne("approved", ["example.test"]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(job.processing_state).not.toBe("NEEDS_VERIFICATION");
    expect(job.workplace_type).toBe("REMOTE");
    expect(enrichments).toBe(1);
    const { rows } = await s().db.query(
      `SELECT workplace_type, status, source_type FROM work_mode_enrichments WHERE workspace_id = $1 AND source_url LIKE '%approved%'`,
      [s().ctx.workspaceId],
    );
    expect(rows).toEqual([{ workplace_type: "REMOTE", status: "ENRICHED", source_type: "CANONICAL_PAGE" }]);
  });

  it("a Singapore job gated without approval gets the assumed hybrid for that decision only; a later approved run reads the page and stores it", async () => {
    const first = await gateOne("sg", undefined, "Singapore");
    expect(first.fetchSpy).not.toHaveBeenCalled();
    expect(first.job.processing_state).not.toBe("HARD_REJECTED");
    const { rows: facts } = await s().db.query(
      `SELECT workability_facts->>'attendance_basis' AS wt FROM canonical_jobs WHERE workspace_id = $1 AND id = $2`,
      [s().ctx.workspaceId, first.seeded.canonicalJobId],
    );
    expect(facts[0].wt).toBe("OWNER_POLICY_DEFAULT_SG_UNKNOWN_WORK_MODE");
    expect(first.job.workplace_type).toBe("UNKNOWN");
    expect(first.enrichments).toBe(0);
    const fetchSpy = vi.fn(async () => new Response("<html><body>Work model: fully remote.</body></html>", { status: 200, headers: { "content-type": "text/html" } }));
    vi.stubGlobal("fetch", fetchSpy);
    await runHardGates(s().db, { context: s().ctx, canonicalJobIds: [first.seeded.canonicalJobId], reprocess: true, pageReadHosts: ["example.test"] });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const { rows } = await s().db.query(
      `SELECT canonical.workplace_type AS job_mode, enrichment.workplace_type AS stored_mode
         FROM canonical_jobs canonical JOIN work_mode_enrichments enrichment ON enrichment.canonical_job_id = canonical.id
        WHERE canonical.workspace_id = $1 AND canonical.id = $2`,
      [s().ctx.workspaceId, first.seeded.canonicalJobId],
    );
    expect(rows).toEqual([{ job_mode: "REMOTE", stored_mode: "REMOTE" }]);
  });

  it("counts observations the normalise seed will queue, by source, without those with an open task", async () => {
    const { db, ctx } = s();
    const run = await db.query<{ id: string }>(
      `INSERT INTO source_runs (workspace_id, status, total_fetched, total_new) VALUES ($1, 'COMPLETED', 3, 3) RETURNING id`, [ctx.workspaceId]);
    const ids: string[] = [];
    for (const [source, n] of [["GREENHOUSE", 2], ["ASHBY", 1]] as const) {
      for (let i = 0; i < n; i++) {
        const ext = `seed-${randomUUID()}`;
        const payload = JSON.stringify({ ext });
        const { rows } = await db.query<{ id: string }>(
          `INSERT INTO raw_job_observations (
             workspace_id, source_run_id, source_name, source_external_id, source_url, retrieved_at,
             company_name, title, description_raw, location_raw, workplace_type_raw, employment_type_raw,
             compensation_raw, canonical_apply_url, source_lane, search_plan_version, raw_payload, raw_payload_hash
           ) VALUES ($1,$2,$3,$4,$5,NOW(),'Synthetic Co','Synthetic Role','text','Remote',
             'UNKNOWN','UNKNOWN','UNKNOWN',$5,'UNKNOWN','fixture_v1',$6::jsonb,$7) RETURNING id`,
          [ctx.workspaceId, run.rows[0]!.id, source, ext, `https://example.test/${ext}`, payload, `hash-${ext}`]);
        ids.push(rows[0]!.id);
      }
    }
    const before = await readSeedableObservations(db, ctx.workspaceId);
    expect(before).toMatchObject({ GREENHOUSE: 2, ASHBY: 1 });
    await db.query(
      `INSERT INTO pipeline_tasks (workspace_id, task_type, task_key, payload, status)
       VALUES ($1, 'NORMALIZE_OBSERVATION', $2, $3::jsonb, 'PENDING')`,
      [ctx.workspaceId, `norm-${randomUUID()}`, JSON.stringify({ observation_id: ids[0] })]);
    const after = await readSeedableObservations(db, ctx.workspaceId);
    expect(after).toMatchObject({ GREENHOUSE: 1, ASHBY: 1 });
  });
});
