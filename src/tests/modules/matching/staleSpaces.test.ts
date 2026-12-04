import { describe, expect, it } from "vitest";

import {
  assertApplyRequested,
  assertWorkspaceConfirmed,
  isConfiguredPrimary,
  planStaleSpaceDeactivation,
  type SpaceFacts,
} from "../../../modules/matching/index.js";

const PRIMARY = { provider: "gemini", model: "gemini-embedding-001", dimensions: 768, normalization: "L2", distanceMetric: "COSINE" };
const WORKSPACE = "11111111-1111-4111-8111-111111111111";

function space(id: string, over: Partial<SpaceFacts> = {}): SpaceFacts {
  return { id, ...PRIMARY, isFallback: false, active: true, publishedVectors: 0, rawVectors: 0, openBatches: 0, ...over };
}

describe("planStaleSpaceDeactivation", () => {
  it("names exactly the empty active non-fallback space that is not the primary", () => {
    const plan = planStaleSpaceDeactivation(
      [
        space("p", { publishedVectors: 5, rawVectors: 5 }),
        space("fallback", { provider: "openai", model: "text-embedding-3-small", dimensions: 1536, isFallback: true }),
        space("old", { model: "text-embedding-004" }),
        space("inactive", { model: "older", active: false }),
      ],
      PRIMARY,
    );
    expect(plan.refusedReason).toBeNull();
    expect(plan.primarySpaceId).toBe("p");
    expect(plan.staleSpaceIds).toEqual(["old"]);
    expect(plan.activeNonFallback.map((row) => [row.id, row.role])).toEqual([["p", "primary"], ["old", "stale"]]);
  });

  it("never names a space that holds a published vector or any vector row", () => {
    const plan = planStaleSpaceDeactivation(
      [
        space("p", { publishedVectors: 1, rawVectors: 1 }),
        space("published", { model: "a", publishedVectors: 1, rawVectors: 1 }),
        space("unpublished", { model: "b", rawVectors: 3 }),
      ],
      PRIMARY,
    );
    expect(plan.staleSpaceIds).toEqual([]);
    expect(plan.activeNonFallback.find((row) => row.id === "unpublished")?.reason).toMatch(/not published/);
  });

  it("refuses when the primary is missing, inactive, empty or ambiguous, and then names nothing", () => {
    const stale = space("old", { model: "text-embedding-004" });
    expect(planStaleSpaceDeactivation([stale], PRIMARY).refusedReason).toMatch(/does not exist or is not active/);
    expect(planStaleSpaceDeactivation([stale, space("p", { active: false, publishedVectors: 4, rawVectors: 4 })], PRIMARY).refusedReason)
      .toMatch(/does not exist or is not active/);
    expect(planStaleSpaceDeactivation([stale, space("p")], PRIMARY).refusedReason).toMatch(/no published vector/);
    expect(planStaleSpaceDeactivation([stale, space("p", { rawVectors: 2 })], PRIMARY).refusedReason).toMatch(/no published vector/);
    const twice = planStaleSpaceDeactivation([space("p1", { publishedVectors: 1 }), space("p2", { publishedVectors: 1 })], PRIMARY);
    expect(twice.refusedReason).toMatch(/more than one/);
    for (const plan of [planStaleSpaceDeactivation([stale], PRIMARY), twice]) expect(plan.staleSpaceIds).toEqual([]);
  });

  it("a space with a PENDING or RUNNING batch is blocked, not stale, and says so", () => {
    const plan = planStaleSpaceDeactivation([space("p", { publishedVectors: 2, rawVectors: 2 }), space("busy", { model: "x", openBatches: 1 })], PRIMARY);
    expect(plan.staleSpaceIds).toEqual([]);
    expect(plan.activeNonFallback.find((row) => row.id === "busy")).toMatchObject({ role: "blocked", reason: expect.stringMatching(/PENDING or RUNNING/) });
  });

  it("the primary must also match normalization and distance metric", () => {
    const wrongNormalization = space("p1", { normalization: "NONE", publishedVectors: 1, rawVectors: 1 });
    const wrongMetric = space("p2", { distanceMetric: "DOT", publishedVectors: 1, rawVectors: 1 });
    expect(isConfiguredPrimary(wrongNormalization, PRIMARY)).toBe(false);
    expect(isConfiguredPrimary(wrongMetric, PRIMARY)).toBe(false);
    expect(planStaleSpaceDeactivation([wrongNormalization, wrongMetric], PRIMARY).refusedReason).toMatch(/does not exist or is not active/);
    const plan = planStaleSpaceDeactivation([space("p", { publishedVectors: 1, rawVectors: 1 }), space("p1", { normalization: "NONE" })], PRIMARY);
    expect(plan.primarySpaceId).toBe("p");
    expect(plan.staleSpaceIds).toEqual(["p1"]);
  });

  it("reports the configured primary it used and the vectors it holds, also when the plan is refused", () => {
    const ok = planStaleSpaceDeactivation([space("p", { publishedVectors: 7, rawVectors: 7 })], PRIMARY);
    expect(ok.configuredPrimary).toEqual({ ...PRIMARY, spaceId: "p", publishedVectors: 7 });
    const empty = planStaleSpaceDeactivation([space("p")], PRIMARY);
    expect(empty.configuredPrimary).toEqual({ ...PRIMARY, spaceId: "p", publishedVectors: 0 });
    const missing = planStaleSpaceDeactivation([], PRIMARY);
    expect(missing.configuredPrimary).toEqual({ ...PRIMARY, spaceId: null, publishedVectors: null });
  });

  it("matches the primary on provider (any case), model and dimensions", () => {
    const plan = planStaleSpaceDeactivation(
      [space("p", { provider: "Gemini", publishedVectors: 1, rawVectors: 1 }), space("wide", { dimensions: 3072 })],
      PRIMARY,
    );
    expect(plan.primarySpaceId).toBe("p");
    expect(plan.staleSpaceIds).toEqual(["wide"]);
  });
});

describe("apply guards", () => {
  it("a dry run needs neither the switch nor a workspace", () => {
    expect(() => assertApplyRequested({ apply: false, allowedSwitch: undefined, confirmedWorkspaceId: null })).not.toThrow();
  });
  it("apply needs the environment switch and a typed workspace", () => {
    expect(() => assertApplyRequested({ apply: true, allowedSwitch: undefined, confirmedWorkspaceId: WORKSPACE })).toThrow(/EMBEDDING_SPACE_DEACTIVATE_ALLOWED/);
    expect(() => assertApplyRequested({ apply: true, allowedSwitch: "yes", confirmedWorkspaceId: WORKSPACE })).toThrow(/EMBEDDING_SPACE_DEACTIVATE_ALLOWED/);
    expect(() => assertApplyRequested({ apply: true, allowedSwitch: "true", confirmedWorkspaceId: null })).toThrow(/--confirm-workspace/);
    expect(() => assertApplyRequested({ apply: true, allowedSwitch: "true", confirmedWorkspaceId: WORKSPACE })).not.toThrow();
  });
  it("a typed workspace must equal the resolved one", () => {
    expect(() => assertWorkspaceConfirmed(WORKSPACE.toUpperCase(), WORKSPACE)).not.toThrow();
    expect(() => assertWorkspaceConfirmed(null, WORKSPACE)).not.toThrow();
    expect(() => assertWorkspaceConfirmed("22222222-2222-4222-8222-222222222222", WORKSPACE)).toThrow(/--confirm-workspace/);
  });
});
