import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import { materializeApplicationRankings, scoreApplyNowRow, type ApplyNowContextRow } from "../../services/applicationRankingMaterializer.js";
import { Stage3WorkPreferencesSchema } from "../../policy/stage3Contracts.js";

const POLICY_WEIGHTS = {
  requirementFit: 37.5,
  requirementCoverage: 15,
  evidenceCompleteness: 10,
  laneConfidence: 10,
  autonomy: 0,
  politicsRisk: 0,
  sensoryWorkloadRisk: 0,
  strategicValue: 0,
};

function currentApplyNowRow(overrides: Record<string, unknown> = {}) {
  return {
    workspace_id: "workspace-1",
    canonical_job_id: "job-1",
    job_version_id: "job-version-1",
    profile_version_id: "profile-1",
    match_run_id: "match-1",
    deterministic_decision_id: "decision-1",
    deterministic_context_fingerprint: "context-1",
    application_readiness_status: "READY",
    application_readiness_fingerprint: "readiness-fingerprint-1",
    decision_readiness_fingerprint: "readiness-fingerprint-1",
    decision_evidence_revision_hash: "evidence-hash-1",
    current_evidence_revision_hash: "evidence-hash-1",
    culture_source_name: "GREENHOUSE",
    culture_source_url: "https://jobs.example.test/role",
    culture_source_observed_at: "2026-10-18T00:00:00.000Z",
    match_job_content_hash: "job-hash-1",
    current_job_content_hash: "job-hash-1",
    current_job_description: "Work independently with minimal supervision.",
    company_name: "Example Co",
    location: "Singapore",
    workplace_type: "REMOTE",
    posted_at: "2026-10-18T00:00:00.000Z",
    reposted_at: null,
    source_updated_at: null,
    freshness_basis: "POSTED_AT",
    first_seen_at: "2026-10-18T00:00:00.000Z",
    last_seen_at: "2026-10-18T00:00:00.000Z",
    current_artifact_status: "CURRENT_OR_NOT_APPLICABLE",
    version_mismatch: false,
    gate_status: "PASS",
    primary_lane: "CORE_AI_DATA",
    lane_confidence: "High",
    recommendation_outcome: "REVIEW",
    recommendation_requirement_score: 0.8,
    recommendation_coverage_score: 0.9,
    recommendation_evidence_completeness: 0.95,
    deterministic_match_score: 80,
    deterministic_match_coverage: 90,
    evaluation_id: "evaluation-1",
    evaluation_context_fingerprint: "context-1",
    evaluation_job_content_hash: "job-hash-1",
    evaluation_payload: {
      nd_friendly_score: 5,
      politics_stress_score: 99,
      sensory_overload_index: 99,
      strategic_value_score: 99,
      focus_protection_score: 75,
      building_research_ratio: 80,
      interaction_load: 25,
      culture_evidence: [{
        signal: "AUTONOMY",
        score: 1,
        quote: "Work independently with minimal supervision.",
      }],
    },
    ranking_policy_version: 1,
    ranking_weights: POLICY_WEIGHTS,
    minimum_ranking_confidence: 90,
    policy_recheck_required: false,
    ...overrides,
  };
}

function createPool(rows: unknown[], insertRowCounts: number[] = [1], policyWeights: Record<string, number> = POLICY_WEIGHTS) {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (sql.includes("FROM ranking_policies WHERE workspace_id = $1")) return { rows: [{ weights: policyWeights }] };
      if (sql.includes("FROM v_apply_now_jobs_scoped")) return { rows };
      if (sql.includes("INSERT INTO job_ranking_snapshots")) {
        return { rows: [], rowCount: insertRowCounts.shift() ?? 0 };
      }
      return { rows: [], rowCount: 0 };
    }),
    release: vi.fn(),
  };
  return { pool: { connect: vi.fn(async () => client) } as never, client, calls };
}

describe("application ranking materializer", () => {
  it("persists an immutable current-context snapshot and ranks a job without a current evaluation as AI notes pending", async () => {
    const { pool, calls } = createPool([
      currentApplyNowRow(),
      currentApplyNowRow({
        canonical_job_id: "job-2",
        evaluation_id: null,
        evaluation_payload: null,
        evaluation_context_fingerprint: null,
        evaluation_job_content_hash: null,
      }),
    ], [1, 1]);

    const result = await materializeApplicationRankings(pool, "workspace-1");
    const insert = calls.find((call) => call.sql.includes("INSERT INTO job_ranking_snapshots"));

    const inserts = calls.filter((call) => call.sql.includes("INSERT INTO job_ranking_snapshots"));
    expect(result).toEqual({
      dryRun: false,
      eligibleApplyNowJobs: 2,
      snapshotsWouldInsert: 0,
      snapshotsInserted: 2,
      snapshotsAlreadyCurrent: 0,
      missingCurrentEvaluations: 1,
      incompleteRequiredInputs: 0,
      listAgeLimit: { status: "NOT_SET", notice: "list age limit not set" },
    });
    expect(insert?.params?.slice(0, 9)).toEqual([
      "workspace-1",
      "job-1",
      "job-version-1",
      "profile-1",
      "match-1",
      "decision-1",
      "evaluation-1",
      1,
      "context-1",
    ]);
    expect(insert?.params?.[13]).toBe(80);
    expect(insert?.params?.[14]).toBeNull();
    expect(insert?.params?.[15]).toBeNull();
    expect(insert?.params?.[16]).toBeNull();
    expect(insert?.params?.[22]).toBe(true);
    expect(JSON.parse(String(insert?.params?.[25]))).toMatchObject({
      ai_labels_display_only: true,
      ai_notes_pending: false,
      ranking_composite_version: "deterministic_composite_v2",
      culture_score_derivation_version: "quote_phrase_rules_v1",
      culture_evidence: [{
        signal: "AUTONOMY",
        score: 80,
        quote: "Work independently with minimal supervision.",
        score_derivation_version: "quote_phrase_rules_v1",
      }],
    });

    // The job without a current evaluation is ranked, not hidden: NULL evaluation id, no AI labels,
    // Top 10 ready from deterministic terms alone, and flagged pending in provenance.
    const pending = inserts[1];
    expect(pending?.params?.[1]).toBe("job-2");
    expect(pending?.params?.[6]).toBeNull();
    expect(pending?.params?.slice(13, 16)).toEqual([null, null, null]);
    expect(pending?.params?.[22]).toBe(true);
    expect(JSON.parse(String(pending?.params?.[25]))).toMatchObject({
      ai_notes_pending: true,
      ai_labels_display_only: true,
      culture_evidence: [],
    });
    // Same deterministic inputs, so the same rank with and without AI notes.
    expect(pending?.params?.[20]).toBe(insert?.params?.[20]);
  });

  it("does not let AI values move the rank: wildly different AI evidence gives the same stored rank", async () => {
    const { pool, calls } = createPool([
      currentApplyNowRow({ canonical_job_id: "ai-high" }),
      currentApplyNowRow({
        canonical_job_id: "ai-risky",
        current_job_description: "Constant reorganisations, heavy politics and a loud open office.",
        evaluation_payload: {
          culture_evidence: [
            { signal: "POLITICS_RISK", quote: "heavy politics" },
            { signal: "SENSORY_WORKLOAD_RISK", quote: "loud open office" },
          ],
        },
      }),
    ], [1, 1]);

    await materializeApplicationRankings(pool, "workspace-1");
    const inserts = calls.filter((call) => call.sql.includes("INSERT INTO job_ranking_snapshots"));

    expect(inserts).toHaveLength(2);
    expect(inserts[0]?.params?.[20]).toBe(inserts[1]?.params?.[20]);
    expect(inserts[0]?.params?.[27]).toBe(inserts[1]?.params?.[27]);
    expect(inserts[0]?.params?.[13]).not.toBe(inserts[1]?.params?.[13]);
  });

  it("refuses to materialize under a policy that gives an AI term a weight, even with no eligible rows", async () => {
    for (const rows of [[currentApplyNowRow()], []]) {
      const { pool, calls } = createPool(rows, [1], { ...POLICY_WEIGHTS, autonomy: 10 });

      const result = await materializeApplicationRankings(pool, "workspace-1");

      expect(result.policyError).toMatch(/display-only/);
      expect(result.snapshotsInserted).toBe(0);
      expect(calls.some((call) => call.sql.includes("INSERT INTO job_ranking_snapshots"))).toBe(false);
    }
  });

  it("reads the policy for the latest version only when no version is requested", async () => {
    const { pool, calls } = createPool([currentApplyNowRow({ ranking_policy_version: 2 })]);

    await materializeApplicationRankings(pool, "workspace-1");
    const insert = calls.find((call) => call.sql.includes("INSERT INTO job_ranking_snapshots"));
    const select = calls.find((call) => call.sql.includes("FROM v_apply_now_jobs_scoped"));

    expect(select?.params?.[2]).toBeNull();
    expect(insert?.params?.[7]).toBe(2);
  });

  it("does not materialize rankings when readiness is blocked or its evidence fingerprint is stale", async () => {
    const { pool, calls } = createPool([
      currentApplyNowRow({ application_readiness_status: "NEEDS_VERIFICATION" }),
    ]);

    const result = await materializeApplicationRankings(pool, "workspace-1");

    expect(result.incompleteRequiredInputs).toBe(1);
    expect(result.snapshotsInserted).toBe(0);
    expect(calls.some((call) => call.sql.includes("INSERT INTO job_ranking_snapshots"))).toBe(false);
  });

  it("applies versioned culture priorities and persists attributed culture evidence", async () => {
    const { pool, calls } = createPool([
      currentApplyNowRow({
        current_job_description: "Work independently with minimal supervision. No-meeting days protect deep work.",
        evaluation_payload: {
          culture_evidence: [
            { signal: "AUTONOMY", quote: "Work independently with minimal supervision." },
            { signal: "FOCUS_PROTECTION", quote: "No-meeting days protect deep work." },
          ],
        },
      }),
    ]);
    const preferences = Stage3WorkPreferencesSchema.parse({
      culture_priorities: [
        { priority_order: 1, name: "autonomy", configured_weight: 60 },
        { priority_order: 2, name: "low meeting load", configured_weight: 40 },
      ],
    });
    const preferenceContext = {
      workspaceId: "workspace-1",
      userId: "user-1",
      contextId: "preference-context-1",
      contextHash: "preference-hash-1",
      revisionsByDomain: { stage3: "revision-1" },
      laneIntent: null,
      stage3: preferences,
    };

    await materializeApplicationRankings(pool, "workspace-1", { preferenceContext });

    const insert = calls.find((call) => call.sql.includes("INSERT INTO job_ranking_snapshots"));
    const provenance = JSON.parse(String(insert?.params?.[25]));
    expect(insert?.params?.[38]).toBe(80);
    expect(provenance.culture_priority_policy_version).toBe("culture_priority_mapping_v1");
    // Culture priorities are a label now: the composite weights are unchanged and the AI budget is not moved.
    expect(provenance.effective_ranking_weights).toEqual({
      requirementFit: 37.5,
      requirementCoverage: 15,
      evidenceCompleteness: 10,
      laneConfidence: 10,
    });
    expect(provenance.ai_labels_display_only).toBe(true);
    expect(provenance.culture_evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({
        signal: "AUTONOMY",
        source_name: "GREENHOUSE",
        observed_at: "2026-10-18T00:00:00.000Z",
        scope: "JOB_DESCRIPTION",
      }),
    ]));
  });

  it("does not count one description quote toward multiple culture priorities", async () => {
    const { pool, calls } = createPool([
      currentApplyNowRow({
        evaluation_payload: {
          culture_evidence: [
            { signal: "AUTONOMY", quote: "Work independently with minimal supervision." },
            { signal: "FOCUS_PROTECTION", quote: "Work independently with minimal supervision." },
          ],
        },
      }),
    ]);
    const preferences = Stage3WorkPreferencesSchema.parse({
      culture_priorities: [
        { priority_order: 1, name: "autonomy", configured_weight: 60 },
        { priority_order: 2, name: "focus protection", configured_weight: 40 },
      ],
    });
    const preferenceContext = {
      workspaceId: "workspace-1",
      userId: "user-1",
      contextId: "preference-context-2",
      contextHash: "preference-hash-2",
      revisionsByDomain: { stage3: "revision-1" },
      laneIntent: null,
      stage3: preferences,
    };

    const result = await materializeApplicationRankings(pool, "workspace-1", { preferenceContext });

    const insert = calls.find((call) => call.sql.includes("INSERT INTO job_ranking_snapshots"));
    const provenance = JSON.parse(String(insert?.params?.[25]));
    expect(result.snapshotsInserted).toBe(1);
    expect(insert?.params?.[38]).toBeNull();
    expect(provenance.culture_evidence.filter((item: { score: number | null }) => item.score !== null)).toHaveLength(1);
  });

  it("neutralizes unsupported optional culture quotes without failing ranking materialization", async () => {
    const { pool, calls } = createPool([
      currentApplyNowRow({
        evaluation_payload: {
          culture_evidence: [{
            signal: "AUTONOMY",
            score: 100,
            quote: "This quote is not in the current job description.",
          }],
        },
      }),
    ]);

    const result = await materializeApplicationRankings(pool, "workspace-1");
    const insert = calls.find((call) => call.sql.includes("INSERT INTO job_ranking_snapshots"));
    const availability = JSON.parse(String(insert?.params?.[24]));
    const provenance = JSON.parse(String(insert?.params?.[25]));

    expect(result.snapshotsInserted).toBe(1);
    expect(availability.ai_label_autonomy).toBe(false);
    expect(provenance.culture_evidence).toEqual([{
      signal: "AUTONOMY",
      score: null,
      quote: null,
      source_name: "GREENHOUSE",
      source_url: "https://jobs.example.test/role",
      observed_at: "2026-10-18T00:00:00.000Z",
      scope: "JOB_DESCRIPTION",
      confidence: "UNKNOWN",
      uncertainty_code: "SOURCE_QUOTE_NOT_VERIFIED",
      score_derivation_version: "quote_phrase_rules_v1",
    }]);
  });

  it("can materialize rankings only for an explicit bounded job-version set", async () => {
    const { pool, calls } = createPool([currentApplyNowRow()]);

    await materializeApplicationRankings(pool, "workspace-1", {
      preferenceContext: null,
      jobVersionIds: ["job-version-1"],
    });

    const select = calls.find((call) => call.sql.includes("FROM v_apply_now_jobs_scoped"));
    expect(select?.sql).toContain("shortlist.job_version_id::uuid = ANY($2::uuid[])");
    expect(select?.params).toEqual(["workspace-1", ["job-version-1"], null]);
  });

  it("persists an incomplete rank but never marks it Top 10 when a required deterministic signal is missing", async () => {
    const { pool, calls } = createPool([
      currentApplyNowRow({ recommendation_requirement_score: null }), // the raw score (80) is present: only the stored adjusted score counts
    ]);

    const result = await materializeApplicationRankings(pool, "workspace-1");

    const insert = calls.find((call) => call.sql.includes("INSERT INTO job_ranking_snapshots"));
    expect(result.incompleteRequiredInputs).toBe(1);
    expect(insert?.params?.[22]).toBe(false);
    expect(insert?.params?.[9]).toBeNull();
  });

  it("treats a stored adjusted score outside the 0-1 fraction as missing, never as a percent", async () => {
    const { pool, calls } = createPool([currentApplyNowRow({ recommendation_requirement_score: 80 })]);
    const result = await materializeApplicationRankings(pool, "workspace-1");
    const insert = calls.find((call) => call.sql.includes("INSERT INTO job_ranking_snapshots"));
    expect(result.incompleteRequiredInputs).toBe(1);
    expect(insert?.params?.[22]).toBe(false);
  });

  it("persists a Top 10 ready ranking snapshot when an optional AI label is unknown", async () => {
    const { pool, calls } = createPool([
      currentApplyNowRow({
        evaluation_payload: {
          nd_friendly_score: 80,
          politics_stress_score: 20,
          sensory_overload_index: null,
          strategic_value_score: null,
          focus_protection_score: null,
        },
      }),
    ]);

    const result = await materializeApplicationRankings(pool, "workspace-1");
    const insert = calls.find((call) => call.sql.includes("INSERT INTO job_ranking_snapshots"));

    expect(result.snapshotsInserted).toBe(1);
    // Unknown optional AI labels no longer affect Top 10 readiness.
    expect(insert?.params?.[22]).toBe(true);
    expect(insert?.params?.[15]).toBeNull();
    expect(insert?.params?.[23]).toBe(false);
  });

  it("supports a no-write dry run with an explicit transaction rollback", async () => {
    const { pool, calls } = createPool([currentApplyNowRow()]);

    const result = await materializeApplicationRankings(pool, "workspace-1", { dryRun: true });

    expect(result.dryRun).toBe(true);
    expect(result.snapshotsWouldInsert).toBe(1);
    expect(calls.some((call) => call.sql.includes("INSERT INTO job_ranking_snapshots"))).toBe(false);
    expect(calls.some((call) => call.sql === "ROLLBACK")).toBe(true);
  });

  it("ranks an otherwise-equivalent one-day posting above a 45-day posting", async () => {
    const dayMilliseconds = 24 * 60 * 60 * 1000;
    const asOf = Date.now();
    const { pool, calls } = createPool([
      currentApplyNowRow({
        canonical_job_id: "fresh-job",
        posted_at: new Date(asOf - dayMilliseconds).toISOString(),
      }),
      currentApplyNowRow({
        canonical_job_id: "older-job",
        posted_at: new Date(asOf - 45 * dayMilliseconds).toISOString(),
      }),
    ], [1, 1]);

    const result = await materializeApplicationRankings(pool, "workspace-1");
    const inserts = calls.filter((call) => call.sql.includes("INSERT INTO job_ranking_snapshots"));
    const freshParams = inserts[0]?.params;
    const olderParams = inserts[1]?.params;

    expect(result.snapshotsInserted).toBe(2);
    expect(freshParams?.[27]).toBe(100);
    expect(olderParams?.[27]).toBe(40);
    expect(Number(freshParams?.[20])).toBeGreaterThan(Number(olderParams?.[20]));
    expect(Number(freshParams?.[20]) - Number(olderParams?.[20])).toBeCloseTo(7.5, 1);
    expect(freshParams?.[28]).toBe(50);
    expect(freshParams?.[29]).toBe(freshParams?.[20]);
  });

  it("uses ON CONFLICT DO NOTHING and counts an already-current immutable artifact", async () => {
    const { pool } = createPool([currentApplyNowRow()], [0]);

    const result = await materializeApplicationRankings(pool, "workspace-1");

    expect(result.snapshotsAlreadyCurrent).toBe(1);
    expect(result.snapshotsInserted).toBe(0);
  });

  it.each([
    "scripts/materialize_application_rankings.ts",
    "scripts/rematch_current_actionable_profile.ts",
    "scripts/run_stage1_3_staging_evaluation_smoke.ts",
  ])("%s exits non-zero when the ranking policy is invalid", (script) => {
    expect(readFileSync(script, "utf8")).toMatch(/if \(\w+\.policyError\)[\s\S]{0,160}process\.exitCode = 1/);
  });
});

describe("ranking freshness on the list age basis (ADR 0002 decision 12)", () => {
  const AS_OF = new Date("2026-12-14T00:00:00.000Z");
  const preference = (weights: { base_rank_pct: number; freshness_pct: number; remote_freedom_pct: number }) =>
    ({ stage3: Stage3WorkPreferencesSchema.parse({ application_priority_weights: weights }) }) as never;
  const score = (overrides: Record<string, unknown>, weights = { base_rank_pct: 75, freshness_pct: 12.5, remote_freedom_pct: 12.5 }) =>
    scoreApplyNowRow(currentApplyNowRow(overrides) as ApplyNowContextRow, preference(weights), POLICY_WEIGHTS, AS_OF);

  it("scores a posting date, a repost date and first seen with the basis shown", () => {
    const posted = score({ posted_at: "2026-12-12T00:00:00.000Z" });
    expect(posted.postingAge).toMatchObject({ basis: "POSTED_AT", ageDays: 2 });
    expect(posted.freshnessScore).toBe(100);
    const reposted = score({ posted_at: "2026-09-01T00:00:00.000Z", reposted_at: "2026-12-05T00:00:00.000Z", freshness_basis: "REPOSTED_AT" });
    expect(reposted.postingAge).toMatchObject({ basis: "REPOSTED_AT", ageDays: 9 });
    expect(reposted.freshnessScore).toBe(80);
    const firstSeen = score({ posted_at: null, reposted_at: null, freshness_basis: null, first_seen_at: "2026-12-13T00:00:00.000Z" });
    expect(firstSeen.postingAge).toMatchObject({ basis: "FIRST_SEEN", ageDays: 1 });
    expect(firstSeen.freshnessScore).toBe(100);
    const unknown = score({ posted_at: null, reposted_at: null, freshness_basis: null, first_seen_at: null });
    expect(unknown.postingAge.basis).toBe("UNKNOWN");
    expect(unknown.freshnessScore).toBeNull();
  });

  it("does not reset on a new version or a re-import: first seen is the earliest over every version", () => {
    const reimported = score({
      posted_at: null, reposted_at: null, freshness_basis: null,
      first_seen_at: "2026-12-13T00:00:00.000Z", // the newest version, written by the re-import
      job_first_seen_at: "2026-10-01T00:00:00.000Z", // the earliest sighting of the job
    });
    expect(reimported.postingAge).toMatchObject({ basis: "FIRST_SEEN", basisAt: "2026-10-01T00:00:00.000Z", ageDays: 74 });
  });

  it("changes nothing in the order when the freshness weight is 0", () => {
    const weights = { base_rank_pct: 87.5, freshness_pct: 0, remote_freedom_pct: 12.5 };
    const fresh = score({ posted_at: "2026-12-13T00:00:00.000Z" }, weights);
    const old = score({ posted_at: "2026-01-01T00:00:00.000Z" }, weights);
    expect(fresh.finalPriorityScore).toBe(old.finalPriorityScore);
    const weighted = { base_rank_pct: 75, freshness_pct: 12.5, remote_freedom_pct: 12.5 };
    expect(score({ posted_at: "2026-12-13T00:00:00.000Z" }, weighted).finalPriorityScore)
      .toBeGreaterThan(score({ posted_at: "2026-01-01T00:00:00.000Z" }, weighted).finalPriorityScore as number);
  });

  it("stores the basis, its date and the clock in the provenance, and reports the limit as not set", async () => {
    const { pool, calls } = createPool([currentApplyNowRow({ posted_at: "2026-12-04T00:00:00.000Z" })]);
    const result = await materializeApplicationRankings(pool, "workspace-1", { asOf: AS_OF });
    const insert = calls.find((call) => call.sql.includes("INSERT INTO job_ranking_snapshots"));
    const provenance = JSON.parse(String(insert?.params?.[25]));
    expect(provenance.freshness).toMatchObject({ basis: "POSTED_AT", basis_at: "2026-12-04T00:00:00.000Z", job_age_days: 10, age_computed_at: AS_OF.toISOString() });
    expect(result.listAgeLimit).toEqual({ status: "NOT_SET", notice: "list age limit not set" });
    const set = await materializeApplicationRankings(createPool([currentApplyNowRow()]).pool, "workspace-1", { activeLists: { list_age_limit_days: 45 } });
    expect(set.listAgeLimit).toEqual({ status: "SET", days: 45 });
  });
});
