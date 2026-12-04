import { describe, it, expect, vi, beforeEach } from "vitest";
import { runExplanationQueueEnqueuer } from "../../pipeline/explanationQueueEnqueuer.js";
import { loadWorkspaceLanesConfig } from "../../pipeline/laneConfigLoader.js";
import pg from "pg";
import { openAiWorkForSuite, TEST_SCORE_POLICY } from "../fixtures/aiWorkSwitch.js";
import type { WorkspaceContext } from "../../workspace/context.js";

vi.mock("../../pipeline/laneConfigLoader.js", () => ({
  loadWorkspaceLanesConfig: vi.fn(),
}));

// The lead lookup (v_job_lead_state) is covered against PostgreSQL; here no job is a lead.
vi.mock("../../modules/catalog/index.js", () => ({
  listLeadJobIds: vi.fn(async () => []),
  listClosingDatePassedJobIds: vi.fn(async () => []),
}));

vi.mock("pg", () => {
  const mPool: any = {
    query: vi.fn(),
    end: vi.fn(),
    release: vi.fn(),
  };
  mPool.connect = vi.fn().mockResolvedValue(mPool);
  return {
    default: {
      Pool: class {
        constructor() {
          return mPool;
        }
      },
    },
  };
});

const mPool = new pg.Pool();

openAiWorkForSuite();

describe("Pipeline Stage: Explanation Queue Enqueuer (P1)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reserves one durable budget run and records queue overflow as a deferral", async () => {
    const context: WorkspaceContext = {
      workspaceId: "cd3f21ff-11b7-440f-b708-1a32b2a0c9f8",
      workspaceKey: "default",
      userId: "7d96e708-dde3-4fd2-8f72-1e22f6607c74",
      userKey: "local_user",
      role: "OWNER",
    };
    const budgetRunId = "11111111-1111-4111-8111-111111111111";

    (loadWorkspaceLanesConfig as any).mockResolvedValue({
      source: "FILES",
      config: {
        version: "fixture-lanes-v1",
        description: "fixture lane config",
        lanes: {
          CORE_AI_DATA: { maximum_ai_interpretations_per_run: 3 },
        },
        unclassified_policy: {
          label: "UNCLASSIFIED",
          fallback_behavior: "DEFER_ROUTING",
          min_similarity_floor: 0.25,
        },
      },
    });

    (mPool.query as any).mockResolvedValue({ rows: [] });
    (mPool.query as any).mockResolvedValueOnce({ rows: [] }); // BEGIN REPEATABLE READ
    (mPool.query as any).mockResolvedValueOnce({ rows: [] }); // stale queue reconciliation
    (mPool.query as any).mockResolvedValueOnce({ rows: [{ id: budgetRunId }] }); // pinned budget run
    (mPool.query as any).mockResolvedValueOnce({ rows: [] }); // lane usage
    (mPool.query as any).mockResolvedValueOnce({ rows: [] }); // row locks
    (mPool.query as any).mockResolvedValueOnce({
      rows: [{
        enqueued: 1,
        updated: 1,
        deferred: 2,
        queue_contract_items: [{
          schema_version: "2.2.0",
          id: "c232e006-0277-40a5-8559-f1aca5c3b75b",
          workspace_id: context.workspaceId,
          canonical_job_id: "1b58ad5d-5806-4245-8ee9-8a9f8705d499",
          job_version_id: "aeb6feb4-aaed-4602-bb58-5efff54e5bcf",
          profile_version_id: context.userId,
          match_run_id: "1350fc3b-f10e-47b6-b0b6-74b5e9590d1c",
          deterministic_decision_id: "92698c84-854c-4ce2-bb12-9da2f4034ba7",
          job_content_hash: "budget-integration-content-1",
          context_fingerprint: "budget-integration-context-1",
          lane: "CORE_AI_DATA",
          priority_score: 80,
          status: "PENDING",
          budget_run_id: budgetRunId,
          available_at: "2026-09-20T13:12:06.171931Z",
          lease_id: null,
          lease_expires_at: null,
          attempt_count: 0,
          max_attempts: 3,
          last_error: null,
          enqueued_at: "2026-09-20T13:12:06.171931Z",
          updated_at: "2026-09-20T13:12:06.171931Z",
        }],
      }],
    });

    const summary = await runExplanationQueueEnqueuer(undefined, {
      context,
      budgetRunId,
      limit: 1,
    });
    expect(summary).toEqual({ enqueued: 1, updated: 1, deferred: 2 });
    expect(loadWorkspaceLanesConfig).toHaveBeenNthCalledWith(1, mPool, {
      context,
      seedIfEmpty: true,
    });
    expect(loadWorkspaceLanesConfig).toHaveBeenNthCalledWith(2, mPool, {
      context,
      seedIfEmpty: false,
    });

    const calls = (mPool.query as any).mock.calls as Array<[string, unknown[]?]>;
    const mainQuery = calls.find(([sql]) => sql.includes("INSERT INTO evaluation_queue"));
    expect(mainQuery?.[0]).toContain("evaluation_budget_deferrals");
    expect(mainQuery?.[0]).not.toContain("SET processing_state = 'DEFERRED_BUDGET'");
    expect(mainQuery?.[0]).not.toMatch(/\),\s*SELECT/);
    expect(mainQuery?.[0]).toContain("LEFT JOIN lane_budgets lb");
    // TRACK outcomes are deterministic only; AI evaluation is for PRIORITY and REVIEW.
    expect(mainQuery?.[0]).toContain("c.recommendation_outcome IN ('PRIORITY', 'REVIEW')");
    expect(mainQuery?.[0]).not.toContain("'TRACK'");
    expect(mainQuery?.[0]).toContain("AI_BUDGET_UNCONFIGURED_LANE");
    expect(mainQuery?.[0]).toContain("budget_configured");
    expect(mainQuery?.[0]).toContain("ON CONFLICT DO NOTHING");
    expect(mainQuery?.[1]?.[0]).toBe(context.workspaceId);
    expect(mainQuery?.[1]?.[1]).toBe(budgetRunId);
    expect(mainQuery?.[1]?.[3]).toBe(1);
    expect(JSON.parse(String(mainQuery?.[1]?.[2])).CORE_AI_DATA).toMatchObject({
      budget_limit: 3,
      lane_revision_id: null,
      lane_config_source: "FILES",
      lane_config_version: "fixture-lanes-v1",
    });
    expect(mainQuery?.[0]).toContain("WHEN lb.lane IS NULL THEN COALESCE(");
    expect(mainQuery?.[0]).toContain("lane_revision_matches IS NOT TRUE");
    expect(mainQuery?.[1]).toHaveLength(8);
    expect(mainQuery?.[0]).toContain("c.recommendation_score_policy = $8::text");
    expect(mainQuery?.[1]?.[7]).toBe(TEST_SCORE_POLICY);
    expect(mainQuery?.[0]).toContain("c.recommendation_requirement_score > $7::numeric");
    expect(mainQuery?.[1]?.[6]).toBe(0);
    expect(mainQuery?.[1]?.[4]).toBe("FILES");
    expect(mainQuery?.[1]?.[5]).toBe("fixture-lanes-v1");
    const beginCallIndex = calls.findIndex(([sql]) => sql.startsWith("BEGIN ISOLATION LEVEL REPEATABLE READ"));
    const queryInvocationOrder = (mPool.query as any).mock.invocationCallOrder as number[];
    const loaderInvocationOrder = (loadWorkspaceLanesConfig as any).mock.invocationCallOrder as number[];
    expect(loaderInvocationOrder[0]).toBeLessThan(queryInvocationOrder[beginCallIndex]);
    expect(loaderInvocationOrder[1]).toBeGreaterThan(queryInvocationOrder[beginCallIndex]);
    const runSnapshotInsert = calls.find(([sql]) => sql.includes("INSERT INTO ai_evaluation_budget_runs"));
    expect(runSnapshotInsert?.[0]).toContain("lane_config_snapshot");
    expect(JSON.parse(String(runSnapshotInsert?.[1]?.[5]))).toMatchObject({
      source: "FILES",
      version: "fixture-lanes-v1",
      budgets: {
        CORE_AI_DATA: {
          budget_limit: 3,
          lane_config_source: "FILES",
          lane_config_version: "fixture-lanes-v1",
        },
      },
    });
    expect(calls.some(([sql]) => sql.includes("UPDATE ai_evaluation_budget_usage"))).toBe(true);
    expect(calls.some(([sql]) => sql === "COMMIT")).toBe(true);
  });
});
