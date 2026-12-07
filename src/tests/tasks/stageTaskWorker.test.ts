import { LANE_ROUTER_RULE_VERSION } from "../../pipeline/laneRouter.js";
import { describe, expect, it, vi } from "vitest";
import { planPipelineStageRound } from "../../tasks/pipelineStageScheduler.js";
import { scopeSeedQuery } from "../../tasks/seedQueryScope.js";
import { createTaskIntentV2 } from "../../tasks/taskIntent.js";
import {
  PipelineWorkerCancelledError,
  buildPipelineTaskKey,
  parsePipelineStageTaskLimits,
  parsePipelineTaskTypes,
  runPipelineStageTaskWorker as runPipelineStageTaskWorkerImpl,
  seedRecoverablePipelineTasks,
  type PipelineStageWorkerDependencies,
  type PipelineStageWorkerOptions,
} from "../../tasks/stageTaskWorker.js";
import { classifyDescriptionQuality } from "../../pipeline/descriptionQuality.js";
import { openAiWorkForSuite } from "../fixtures/aiWorkSwitch.js";

openAiWorkForSuite();

describe("stage worker while the owner's AI switch is closed", () => {
  const ctx = {
    workspaceId: "11111111-1111-4111-8111-111111111111",
    workspaceKey: "default",
    userId: "22222222-2222-4222-8222-222222222222",
    userKey: "local_user",
    role: "OWNER" as const,
  };
  const statements = async (run: (client: any) => Promise<unknown>) => {
    const calls: Array<[string, unknown[]]> = [];
    const query = vi.fn(async (sql: string, params: unknown[] = []) => {
      calls.push([sql, params]);
      return { rows: [], rowCount: 0 };
    });
    vi.stubEnv("AI_EVALUATION_ENABLED", "false");
    try {
      await run({ query });
    } finally {
      vi.stubEnv("AI_EVALUATION_ENABLED", "true");
    }
    return calls;
  };
  const reconcileQueries = (calls: Array<[string, unknown[]]>) =>
    calls.filter(([sql]) => sql.includes("FROM pipeline_tasks AS task") && sql.includes("task.status = 'PENDING'"));
  const runWorker = (taskTypes: Array<"DECIDE_RECOMMENDATION" | "ENQUEUE_EXPLANATION">) => statements((client) =>
    runPipelineStageTaskWorkerImpl(client, { context: ctx, seed: false, taskTypes, maxTasks: 1, heartbeatSeconds: 0 }));

  it("reconciles only the types it may claim", async () => {
    const calls = reconcileQueries(await runWorker(["DECIDE_RECOMMENDATION", "ENQUEUE_EXPLANATION"]));
    expect(calls).toHaveLength(1);
    expect(calls[0]![1]).toContainEqual(["DECIDE_RECOMMENDATION"]);
    expect(JSON.stringify(calls[0]![1])).not.toContain("ENQUEUE_EXPLANATION");
  });

  it("does not reconcile at all when every requested type is held (an empty list would mean all types)", async () => {
    expect(reconcileQueries(await runWorker(["ENQUEUE_EXPLANATION"]))).toEqual([]);
  });

  it("does not run the AI enqueue seed query", async () => {
    const calls = await statements((client) =>
      seedRecoverablePipelineTasks(client, { context: ctx, taskTypes: ["ENQUEUE_EXPLANATION"] }));
    expect(calls.filter(([sql]) => sql.includes("last_deferral.budget_run_id"))).toEqual([]);
  });
});

describe("stageTaskWorker", () => {
  it("parses a validated task allowlist for deterministic recovery", () => {
    expect(parsePipelineTaskTypes("FETCH_JOB_CONTENT,NORMALIZE_OBSERVATION")).toEqual([
      "FETCH_JOB_CONTENT",
      "NORMALIZE_OBSERVATION",
    ]);
    expect(parsePipelineTaskTypes("NORMALIZE_OBSERVATION, MATCH_PROFILE_EVIDENCE, NORMALIZE_OBSERVATION")).toEqual([
      "NORMALIZE_OBSERVATION",
      "MATCH_PROFILE_EVIDENCE",
    ]);
    expect(() => parsePipelineTaskTypes("NOT_A_STAGE")).toThrow("Unsupported PIPELINE_TASK_WORKER_TASK_TYPES");
    expect(() => parsePipelineTaskTypes("  , ")).toThrow("must contain at least one task type");
  });

  it("blocks substantive stages when a sectioned Gmail description lacks fetched-source evidence", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const sectionedAlertText = [
      "About the role: Build and operate a research data platform used by scientists.",
      "Responsibilities: Design services, implement data workflows, and support production releases.",
      "Requirements: Experience with Python, cloud systems, and cross-functional technical delivery.",
      "The position is full-time and based in Singapore with a hybrid work arrangement.",
    ].join(" ");
    expect(classifyDescriptionQuality(sectionedAlertText).status).toBe("COMPLETE");
    const task = {
      id: "task-snippet",
      workspace_id: ctx.workspaceId,
      task_type: "APPLY_HARD_GATES",
      task_key: "APPLY_HARD_GATES:version-snippet:hard_gate_v1",
      payload: { canonical_job_id: "canonical-snippet", job_version_id: "version-snippet" },
      status: "RUNNING",
      available_at: new Date().toISOString(),
      lease_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      lease_expires_at: new Date(Date.now() + 300000).toISOString(),
      heartbeat_at: new Date().toISOString(),
      claimed_by: "worker:test",
      attempt_count: 1,
      max_attempts: 8,
      last_error: null,
      dead_letter_reason: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      completed_at: null,
    };
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0 };
      if (sql.includes("WITH claimable AS")) return { rows: [task], rowCount: 1 };
      if (sql.includes("SELECT canonical.latest_job_version_id::text AS latest_job_version_id")) {
        return { rows: [{ latest_job_version_id: "version-snippet", description_text: sectionedAlertText, has_source_content_evidence: false }], rowCount: 1 };
      }
      if (sql.includes("FROM raw_job_observations") && sql.includes("source_name = 'GMAIL_ALERT'")) {
        return { rows: [{ raw_email_alert_id: "alert-snippet" }], rowCount: 1 };
      }
      if (sql.includes("UPDATE pipeline_tasks") || sql.includes("UPDATE pipeline_task_attempts")) {
        return { rows: [{ id: task.id }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    const client = { query } as any;
    const deps = dependencies();

    const summary = await runPipelineStageTaskWorkerImpl(client, {
      context: ctx,
      seed: false,
      reconcileStalePending: false,
      taskTypes: ["APPLY_HARD_GATES"],
      maxTasks: 1,
      heartbeatSeconds: 0,
    }, deps);

    expect(summary.blocked).toBe(1);
    expect(summary.failed).toBe(0);
    expect(deps.runHardGates).not.toHaveBeenCalled();
    expect(calls.some((call) => call.params?.some((value) => typeof value === "string" && value.includes("SOURCE_CONTENT_QUALITY_GATE")))).toBe(true);
    expect(calls.some((call) => call.sql.includes("lifecycle_status = 'SOURCE_BLOCKED'"))).toBe(true);
    expect(calls.some((call) => call.sql.includes("HARD_REJECTED"))).toBe(false);
  });

  const ctx = {
    workspaceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    workspaceKey: "default",
    userId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    userKey: "local_user",
    role: "OWNER" as const,
  };

  function runPipelineStageTaskWorker(
    clientOrPool: Parameters<typeof runPipelineStageTaskWorkerImpl>[0],
    options: PipelineStageWorkerOptions = {},
    dependenciesOverride?: PipelineStageWorkerDependencies,
  ) {
    const client = clientOrPool as any;
    if (client && typeof client.query === "function" && !client.__contentQualityFixture) {
      const originalQuery = client.query.bind(client);
      client.query = async (sql: unknown, ...args: unknown[]) => {
        if (typeof sql === "string" && sql.includes("SELECT canonical.latest_job_version_id::text AS latest_job_version_id")) {
          const parameters = args[0] as unknown[] | undefined;
          return {
            rows: [{
              latest_job_version_id: parameters?.[1] ?? "version-1",
              description_text: "Responsibilities include leading delivery, coordinating teams, documenting decisions, resolving risks, and maintaining reliable services. Requirements include relevant experience, strong communication skills, technical judgment, and the ability to manage cross-functional work in a regulated environment. The role supports partner teams and improves service quality.",
              has_source_content_evidence: true,
            }],
            rowCount: 1,
          };
        }
        return originalQuery(sql, ...args);
      };
      client.__contentQualityFixture = true;
    }
    return runPipelineStageTaskWorkerImpl(
      client,
      { reconcileStalePending: false, ...options },
      dependenciesOverride,
    );
  }

  function dependencies(overrides: Partial<PipelineStageWorkerDependencies> = {}): PipelineStageWorkerDependencies {
    return {
      fetchJobContent: vi.fn(async () => ({ kind: "BLOCKED" as const, reason: "MISSING_POSTING_URL" as const })),
      runNormalization: vi.fn(async () => ({
        totalDiscovered: 0,
        totalProcessed: 0,
        totalErrors: 0,
        details: [],
      })),
      runRequirementsExtraction: vi.fn(async () => ({
        discovered: 0,
        processed: 0,
        deterministicInserted: 0,
        quotedInserted: 0,
        quotedFailed: 0,
        errors: 0,
        metrics: {
          quotedAttempted: 0,
          quotedSucceeded: 0,
          quotedValidationFailures: 0,
          quotedProviderFailures: 0,
          retryWaitTransitions: 0,
          quotedPassRate: 0,
          byProviderModel: {},
        },
        details: [],
      })),
      runHardGates: vi.fn(async () => ({
        passed: 0,
        hardRejected: 0,
        needsVerification: 0,
        errors: 0,
      })),
      runEmbeddingBatchWithFallback: vi.fn(async () => ({
        seededSpaces: {
          primarySpaceId: "primary-space",
          fallbackSpaceId: "fallback-space",
        },
        inputBuild: {
          inserted: 0,
          fromRequirements: 0,
          fromProfileFacts: 0,
          fromJobVersions: 0,
          fromLanePrototypes: 0,
        },
        primary: {
          batchId: null,
          embeddingSpaceId: "primary-space",
          processed: 0,
          processedInputIds: [],
          succeeded: 0,
          failed: 0,
          failedInputIds: [],
          runType: "PRIMARY",
          errors: [],
        },
      })),
      runLaneRouting: vi.fn(async () => ({ routed: 0, deferred: 0 })),
      runDeterministicMatcher: vi.fn(async () => ({ matchedJobs: 0, skippedJobs: 0, errors: 0 })),
      runRecommendationDecider: vi.fn(async () => ({
        updated: 0,
        decisionsInserted: 0,
        errors: 0,
        policySnapshotId: "policy",
        policySnapshotHash: "hash",
      })),
      runExplanationQueueEnqueuer: vi.fn(async () => ({ enqueued: 0, updated: 0, deferred: 0 })),
      ...overrides,
    } as PipelineStageWorkerDependencies;
  }

  it("applies job and observation allowlists to every task claim", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return { rows: [], rowCount: 0 };
    });
    const client = { query } as any;

    const summary = await runPipelineStageTaskWorker(client, {
      context: ctx,
      seed: false,
      taskTypes: ["PUBLISH_EMBEDDING"],
      jobVersionIds: ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"],
      observationIds: ["bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"],
      maxTasks: 1,
      heartbeatSeconds: 0,
    });

    const claim = calls.find((call) => call.sql.includes("WITH claimable AS"));
    expect(claim?.sql).toContain("payload->>'job_version_id' = ANY($6::text[])");
    expect(claim?.sql).toContain("payload->>'observation_id' = ANY($7::text[])");
    expect(claim?.sql).toContain("scoped_child.derived_from_observation_id::text = ANY($7::text[])");
    expect(claim?.sql).toContain("scoped_parent.job_version_id::text = candidate.payload->>'job_version_id'");
    expect(claim?.params?.[5]).toEqual(["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"]);
    expect(claim?.params?.[6]).toEqual(["bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"]);
    expect(summary.claimed).toBe(0);
  });

  it("parses per-stage task drain limits", () => {
    expect(
      parsePipelineStageTaskLimits("NORMALIZE_OBSERVATION=600,DECIDE_RECOMMENDATION=800"),
    ).toEqual({
      NORMALIZE_OBSERVATION: 600,
      DECIDE_RECOMMENDATION: 800,
    });
    expect(() => parsePipelineStageTaskLimits("NORMALIZE_OBSERVATION=0")).toThrow("positive integer");
    expect(() => parsePipelineStageTaskLimits("UNKNOWN_STAGE=10")).toThrow("Unsupported pipeline stage");
  });

  it("allocates bounded round-robin quanta so an earlier backlog cannot drain ahead of later stages", () => {
    const types = ["NORMALIZE_OBSERVATION", "PUBLISH_EMBEDDING", "MATCH_PROFILE_EVIDENCE"] as const;
    const downstreamFirst = ["MATCH_PROFILE_EVIDENCE", "PUBLISH_EMBEDDING", "NORMALIZE_OBSERVATION"];
    const firstRound = planPipelineStageRound(types, 1, {}, {}, 100, 100);
    expect(firstRound).toEqual(downstreamFirst.map((taskType) => ({ taskType, claimLimit: 1 })));
    const scarceBudgetRound = planPipelineStageRound(types, 1, {}, {}, 100, 1);
    expect(scarceBudgetRound.map((entry) => entry.taskType)).toEqual(downstreamFirst);

    const secondRound = planPipelineStageRound(
      types,
      1,
      { NORMALIZE_OBSERVATION: 1, PUBLISH_EMBEDDING: 1, MATCH_PROFILE_EVIDENCE: 1 },
      {},
      100,
      97,
    );
    expect(secondRound).toEqual(downstreamFirst.map((taskType) => ({ taskType, claimLimit: 1 })));
  });

  it("preserves parameters that follow a non-terminal limit placeholder when scoping a seed query", () => {
    const scoped = scopeSeedQuery(
      `SELECT c.id AS canonical_job_id, jv.id AS job_version_id
       FROM canonical_jobs c
       JOIN job_versions jv ON jv.canonical_job_id = c.id
       WHERE c.workspace_id = $1
         AND jv.source_provider = $3
         AND jv.embedding_model = $4
       ORDER BY jv.observed_at ASC
       LIMIT $2`,
      [ctx.workspaceId, 100, "gemini", "embedding-model"],
      { jobVersionIds: ["target-version"] },
      1,
    );

    expect(scoped.sql).toContain("jv.source_provider = $2");
    expect(scoped.sql).toContain("jv.embedding_model = $3");
    expect(scoped.sql).toContain("scoped_seed.job_version_id::text = ANY($4::text[])");
    expect(scoped.sql).toContain("LIMIT $5");
    expect(scoped.params).toEqual([ctx.workspaceId, "gemini", "embedding-model", ["target-version"], 1]);
  });

  it("preserves a limit parameter also referenced in the seed query body", () => {
    const scoped = scopeSeedQuery(
      `SELECT c.id AS canonical_job_id, jv.id AS job_version_id
       FROM canonical_jobs c
       JOIN job_versions jv ON jv.canonical_job_id = c.id
       WHERE c.workspace_id = $1 AND jv.priority <= $2
       LIMIT $2`,
      [ctx.workspaceId, 100],
      { jobVersionIds: ["target-version"] },
      1,
    );

    expect(scoped.sql).toContain("jv.priority <= $2");
    expect(scoped.sql).toContain("scoped_seed.job_version_id::text = ANY($3::text[])");
    expect(scoped.sql).toContain("LIMIT $4");
    expect(scoped.params).toEqual([ctx.workspaceId, 100, ["target-version"], 1]);
  });

  it("pushes the exact target filter into bounded seed queries before their limit", () => {
    const scoped = scopeSeedQuery(
      `SELECT c.id AS canonical_job_id, jv.id AS job_version_id
       FROM canonical_jobs c
       JOIN job_versions jv ON jv.canonical_job_id = c.id
       WHERE c.workspace_id = $1
       ORDER BY jv.observed_at ASC
       LIMIT $2`,
      [ctx.workspaceId, 200],
      { jobVersionIds: ["target-version"], observationIds: ["target-observation"] },
      1,
    );

    expect(scoped.sql).toContain("scoped_seed.job_version_id::text = ANY($2::text[])");
    expect(scoped.sql).toContain("scoped_seed.observation_id::text = ANY($3::text[])");
    expect(scoped.sql).toContain("LIMIT $4");
    expect(scoped.params).toEqual([ctx.workspaceId, ["target-version"], ["target-observation"], 1]);
    expect(scoped.sql).not.toContain("LIMIT $2\n       ) AS scoped_seed");
  });

  it("keeps the oldest downstream stages first for every bounded run", () => {
    const intakeFirst = [
      "FETCH_JOB_CONTENT",
      "NORMALIZE_OBSERVATION",
      "EXTRACT_DETERMINISTIC_REQUIREMENTS",
      "APPLY_HARD_GATES",
      "ROUTE_LANE",
      "MATCH_PROFILE_EVIDENCE",
      "DECIDE_RECOMMENDATION",
      "ENQUEUE_EXPLANATION",
    ] as const;
    const reversedInput = [...intakeFirst].reverse();
    const firstRound = planPipelineStageRound(intakeFirst, 1, {}, {}, 100, 1);
    const nextRound = planPipelineStageRound(reversedInput, 1, {}, {}, 100, 1);

    expect(firstRound[0]?.taskType).toBe("ENQUEUE_EXPLANATION");
    expect(nextRound[0]?.taskType).toBe("ENQUEUE_EXPLANATION");
  });

  it("versions profile matching task keys by active profile version", () => {
    expect(
      buildPipelineTaskKey("MATCH_PROFILE_EVIDENCE", "version-1", "deterministic_matcher_v1", "profile-2")
    ).toBe("MATCH_PROFILE_EVIDENCE:version-1:deterministic_matcher_v1:profile:profile-2");
    expect(buildPipelineTaskKey("ROUTE_LANE", "version-1", "lane_router_v1")).toBe(
      "ROUTE_LANE:version-1:lane_router_v1"
    );
    expect(
      buildPipelineTaskKey("EXTRACT_DETERMINISTIC_REQUIREMENTS", "version-1", "deterministic_v4", undefined, "repair")
    ).toBe("EXTRACT_DETERMINISTIC_REQUIREMENTS:version-1:deterministic_v4:repair");
    expect(
      buildPipelineTaskKey("MATCH_PROFILE_EVIDENCE", "version-1", "deterministic_matcher_v1", "profile-2", "repair")
    ).toBe("MATCH_PROFILE_EVIDENCE:version-1:deterministic_matcher_v1:repair:profile:profile-2");
    expect(buildPipelineTaskKey("PUBLISH_EMBEDDING", "version-1", "embedding_publication_v1", undefined, "repair")).toBe(
      "PUBLISH_EMBEDDING:version-1:embedding_publication_v1:repair"
    );
    expect(buildPipelineTaskKey("ROUTE_LANE", "version-1", "lane_router_v1", undefined, "repair")).toBe(
      "ROUTE_LANE:version-1:lane_router_v1:repair"
    );
    expect(buildPipelineTaskKey("DECIDE_RECOMMENDATION", "version-1", "recommendation_decider_v4", undefined, "repair")).toBe(
      "DECIDE_RECOMMENDATION:version-1:recommendation_decider_v4:repair"
    );
  });

  it("honors cancellation before seeding or claiming tasks", async () => {
    const controller = new AbortController();
    controller.abort(new PipelineWorkerCancelledError("test cancellation before claim"));
    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }));
    const fakeClient = { query } as any;

    await expect(
      runPipelineStageTaskWorker(
        fakeClient,
        {
          context: ctx,
          seed: false,
          taskTypes: ["NORMALIZE_OBSERVATION"],
          maxTasks: 1,
          heartbeatSeconds: 0,
          abortSignal: controller.signal,
        },
        dependencies()
      )
    ).rejects.toThrow(/test cancellation before claim/);

    expect(query).not.toHaveBeenCalled();
  });

  it("stops before claiming more work when cancellation is requested after a task completes", async () => {
    const controller = new AbortController();
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    let claimCalls = 0;

    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("WITH claimable AS")) {
        claimCalls += 1;
        return {
          rows: [
            {
              id: "task-1",
              workspace_id: ctx.workspaceId,
              task_type: "NORMALIZE_OBSERVATION",
              task_key: "NORMALIZE_OBSERVATION:obs-1:normalizer_v1",
              payload: { observation_id: "obs-1" },
              status: "RUNNING",
              available_at: new Date().toISOString(),
              lease_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
              lease_expires_at: new Date(Date.now() + 300000).toISOString(),
              heartbeat_at: new Date().toISOString(),
              claimed_by: "worker:test",
              attempt_count: 1,
              max_attempts: 8,
              last_error: null,
              dead_letter_reason: null,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              completed_at: null,
            },
          ],
        };
      }
      if (sql.includes("INSERT INTO pipeline_task_attempts")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("FROM raw_job_observations obs")) {
        return {
          rows: [
            {
              canonical_job_id: "job-1",
              job_version_id: "version-1",
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("UPDATE pipeline_task_attempts")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("UPDATE pipeline_tasks")) {
        return { rows: [{ id: "task-1" }], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO pipeline_tasks")) {
        return { rows: [{ id: "task-next" }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    const fakeClient = { query } as any;
    const deps = dependencies({
      runNormalization: vi.fn(async () => {
        controller.abort(new PipelineWorkerCancelledError("test cancellation after task"));
        return {
          totalDiscovered: 1,
          totalProcessed: 1,
          totalErrors: 0,
          details: [{ observationId: "obs-1", versionId: "version-1", isNewJob: true }],
        };
      }),
    });

    await expect(
      runPipelineStageTaskWorker(
        fakeClient,
        {
          context: ctx,
          seed: false,
          taskTypes: ["NORMALIZE_OBSERVATION"],
          maxTasks: 2,
          claimBatchSize: 1,
          leaseSeconds: 300,
          heartbeatSeconds: 0,
          claimedBy: "worker:test",
          abortSignal: controller.signal,
        },
        deps
      )
    ).rejects.toThrow(/test cancellation after task/);

    expect(claimCalls).toBe(1);
    expect(
      calls.some(
        (call) =>
          call.sql.includes("UPDATE pipeline_tasks") &&
          (call.params?.[3] === "RETRY_WAIT" || call.params?.[3] === "DEAD_LETTER")
      )
    ).toBe(false);
  });

  it("releases a task when cancellation arrives immediately after claim", async () => {
    const controller = new AbortController();
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("WITH claimable AS")) {
        controller.abort(new PipelineWorkerCancelledError("test cancellation immediately after claim"));
        return {
          rows: [{
            id: "task-immediate-cancel",
            workspace_id: ctx.workspaceId,
            task_type: "NORMALIZE_OBSERVATION",
            task_key: "NORMALIZE_OBSERVATION:obs-immediate:normalizer_v1",
            payload: { observation_id: "obs-immediate" },
            status: "RUNNING",
            available_at: new Date().toISOString(),
            lease_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
            lease_expires_at: new Date(Date.now() + 300000).toISOString(),
            heartbeat_at: new Date().toISOString(),
            claimed_by: "worker:test",
            attempt_count: 1,
            max_attempts: 8,
            last_error: null,
            dead_letter_reason: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            completed_at: null,
          }],
        };
      }
      if (sql.includes("INSERT INTO pipeline_task_attempts")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("UPDATE pipeline_tasks") && sql.includes("SET status = 'RETRY_WAIT'")) {
        return { rows: [{ id: "task-immediate-cancel" }], rowCount: 1 };
      }
      if (sql.includes("UPDATE pipeline_task_attempts")) {
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });

    await expect(
      runPipelineStageTaskWorker(
        { query } as any,
        {
          context: ctx,
          seed: false,
          taskTypes: ["NORMALIZE_OBSERVATION"],
          maxTasks: 1,
          claimBatchSize: 1,
          heartbeatSeconds: 0,
          claimedBy: "worker:test",
          abortSignal: controller.signal,
        },
        dependencies()
      )
    ).rejects.toThrow(/immediately after claim/);

    expect(calls.some((call) => call.sql.includes("SET status = 'RETRY_WAIT'"))).toBe(true);
    expect(calls.some((call) => call.sql.includes("metadata = COALESCE(metadata"))).toBe(true);
  });

  it("runs a claimed normalization task, completes it, and enqueues the deterministic successor", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("WITH claimable AS")) {
        return {
          rows: [
            {
              id: "task-1",
              workspace_id: ctx.workspaceId,
              task_type: "NORMALIZE_OBSERVATION",
              task_key: "NORMALIZE_OBSERVATION:obs-1:normalizer_v1",
              payload: { observation_id: "obs-1" },
              status: "RUNNING",
              available_at: new Date().toISOString(),
              lease_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
              lease_expires_at: new Date(Date.now() + 300000).toISOString(),
              heartbeat_at: new Date().toISOString(),
              claimed_by: "worker:test",
              attempt_count: 1,
              max_attempts: 8,
              last_error: null,
              dead_letter_reason: null,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              completed_at: null,
            },
          ],
        };
      }
      if (sql.includes("INSERT INTO pipeline_task_attempts")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("FROM raw_job_observations obs")) {
        return {
          rows: [
            {
              canonical_job_id: "job-1",
              job_version_id: "version-1",
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("UPDATE pipeline_task_attempts")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("UPDATE pipeline_tasks")) {
        return { rows: [{ id: "task-1" }], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO pipeline_tasks")) {
        return { rows: [{ id: "task-next" }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    const fakeClient = { query } as any;
    const deps = dependencies({
      runNormalization: vi.fn(async () => ({
        totalDiscovered: 1,
        totalProcessed: 1,
        totalErrors: 0,
        details: [{ observationId: "obs-1", versionId: "version-1", isNewJob: true }],
      })),
    });

    const summary = await runPipelineStageTaskWorker(
      fakeClient,
      {
        context: ctx,
        seed: false,
        taskTypes: ["NORMALIZE_OBSERVATION"],
        maxTasks: 1,
        claimBatchSize: 1,
        leaseSeconds: 300,
        heartbeatSeconds: 0,
        claimedBy: "worker:test",
      },
      deps
    );

    expect(summary.completed).toBe(1);
    expect(summary.failed).toBe(0);
    expect(deps.runNormalization).toHaveBeenCalledWith(fakeClient, {
      context: ctx,
      observationIds: ["obs-1"],
      limit: 1,
    });
    expect(
      calls.some(
        (call) =>
          call.sql.includes("INSERT INTO pipeline_tasks") &&
          call.params?.[1] === "EXTRACT_DETERMINISTIC_REQUIREMENTS" &&
          call.params?.[2] === "EXTRACT_DETERMINISTIC_REQUIREMENTS:version-1:deterministic_v6"
      )
    ).toBe(true);
  });

  it("completes deterministic extraction tasks when no deterministic patterns are found", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const extractionPayload = { canonical_job_id: "job-empty", job_version_id: "version-empty" };
    const extractionIntent = createTaskIntentV2({
      workspaceId: ctx.workspaceId,
      taskType: "EXTRACT_DETERMINISTIC_REQUIREMENTS",
      stageVersion: "deterministic_v6",
      producer: "stageTaskWorker:EXTRACT_DETERMINISTIC_REQUIREMENTS",
      requestId: "EXTRACT_DETERMINISTIC_REQUIREMENTS:version-empty:deterministic_v6",
      payload: extractionPayload,
    });
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("WITH claimable AS")) {
        return {
          rows: [
            {
              id: "task-empty-requirements",
              workspace_id: ctx.workspaceId,
              task_type: "EXTRACT_DETERMINISTIC_REQUIREMENTS",
              task_key: "EXTRACT_DETERMINISTIC_REQUIREMENTS:version-empty:deterministic_v6",
              payload: { ...extractionPayload, task_intent: extractionIntent },
              status: "RUNNING",
              available_at: new Date().toISOString(),
              lease_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
              lease_expires_at: new Date(Date.now() + 300000).toISOString(),
              heartbeat_at: new Date().toISOString(),
              claimed_by: "worker:test",
              attempt_count: 1,
              max_attempts: 8,
              last_error: null,
              dead_letter_reason: null,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              completed_at: null,
            },
          ],
        };
      }
      if (sql.includes("INSERT INTO pipeline_task_attempts")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("FROM job_versions jv") && sql.includes("JOIN job_requirements jr")) {
        return { rows: [{ exists: false }], rowCount: 1 };
      }
      if (sql.includes("FROM job_version_pipeline_state ps") && sql.includes("requirement_extraction_runs rer")) {
        return { rows: [{ exists: true }], rowCount: 1 };
      }
      if (sql.includes("UPDATE pipeline_task_attempts")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("UPDATE pipeline_tasks")) {
        return { rows: [{ id: "task-empty-requirements" }], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO pipeline_tasks")) {
        return { rows: [{ id: "task-gate" }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    const fakeClient = { query } as any;
    const deps = dependencies({
      runRequirementsExtraction: vi.fn(async () => ({
        discovered: 1,
        processed: 1,
        deterministicInserted: 0,
        quotedInserted: 0,
        quotedFailed: 0,
        errors: 0,
        metrics: {
          quotedAttempted: 0,
          quotedSucceeded: 0,
          quotedValidationFailures: 0,
          quotedProviderFailures: 0,
          retryWaitTransitions: 0,
          quotedPassRate: 0,
          byProviderModel: {},
        },
        details: [
          {
            canonicalJobId: "job-empty",
            jobVersionId: "version-empty",
            deterministicInserted: 0,
            quotedInserted: 0,
            warning: "No deterministic requirements identified.",
          },
        ],
      })),
    });

    const summary = await runPipelineStageTaskWorker(
      fakeClient,
      {
        context: ctx,
        seed: false,
        taskTypes: ["EXTRACT_DETERMINISTIC_REQUIREMENTS"],
        maxTasks: 1,
        claimBatchSize: 1,
        leaseSeconds: 300,
        heartbeatSeconds: 0,
        claimedBy: "worker:test",
      },
      deps
    );

    expect(summary.completed).toBe(1);
    expect(summary.failed).toBe(0);
    expect(summary.errors).toEqual([]);
    expect(deps.runRequirementsExtraction).toHaveBeenCalledWith(fakeClient, {
      context: ctx,
      jobVersionIds: ["version-empty"],
      limit: 1,
      quotedMode: "deterministic_only",
      failFastOnQuotedProviderFailure: false,
      ignoreRetryWindow: true,
      reprocess: false,
    });
    const gateTaskInsert = calls.find(
      (call) =>
        call.sql.includes("INSERT INTO pipeline_tasks") &&
        call.params?.[1] === "APPLY_HARD_GATES" &&
        call.params?.[2] === "APPLY_HARD_GATES:version-empty:hard_gate_v1",
    );
    expect(gateTaskInsert).toBeDefined();
    expect(gateTaskInsert?.params?.[3]).toMatchObject({
      canonical_job_id: "job-empty",
      job_version_id: "version-empty",
      task_intent: {
        taskType: "APPLY_HARD_GATES",
        target: { canonicalJobId: "job-empty", jobVersionId: "version-empty" },
      },
    });
    expect((gateTaskInsert?.params?.[3] as Record<string, unknown>).task_intent)
      .not.toEqual(extractionIntent);
  });

  it("defers an old match task until deterministic requirements have been repaired", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("WITH claimable AS")) {
        return {
          rows: [
            {
              id: "task-stale-match",
              workspace_id: ctx.workspaceId,
              task_type: "MATCH_PROFILE_EVIDENCE",
              task_key: "MATCH_PROFILE_EVIDENCE:version-stale:deterministic_matcher_v1:profile:profile-1",
              payload: { canonical_job_id: "job-stale", job_version_id: "version-stale" },
              status: "RUNNING",
              available_at: new Date().toISOString(),
              lease_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
              lease_expires_at: new Date(Date.now() + 300000).toISOString(),
              heartbeat_at: new Date().toISOString(),
              claimed_by: "worker:test",
              attempt_count: 2,
              max_attempts: 8,
              last_error: "previous matcher prerequisite failure",
              dead_letter_reason: null,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              completed_at: null,
            },
          ],
        };
      }
      if (sql.includes("SELECT c.id AS canonical_job_id") && sql.includes("c.latest_job_version_id")) {
        return {
          rows: [{
            canonical_job_id: "job-stale",
            processing_state: "LANE_ROUTED",
            primary_lane: "CORE_AI_DATA",
            lane_evidence: null,
            gate_decision: "PASS",
            recommendation_eligibility: null,
            recommendation_outcome: null,
            latest_job_version_id: "version-stale",
          }],
          rowCount: 1,
        };
      }
      if (sql.includes("FROM job_version_pipeline_state ps") && sql.includes("requirement_extraction_runs rer")) {
        return { rows: [{ exists: false }], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO pipeline_task_attempts")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("UPDATE pipeline_task_attempts")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO pipeline_tasks")) {
        return { rows: [{ id: "task-repair-requirements" }], rowCount: 1 };
      }
      if (sql.includes("UPDATE pipeline_tasks")) {
        return { rows: [{ id: "task-stale-match" }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    const fakeClient = { query } as any;
    const deps = dependencies();

    const summary = await runPipelineStageTaskWorker(
      fakeClient,
      {
        context: ctx,
        seed: false,
        taskTypes: ["MATCH_PROFILE_EVIDENCE"],
        maxTasks: 1,
        claimBatchSize: 1,
        leaseSeconds: 300,
        heartbeatSeconds: 0,
        claimedBy: "worker:test",
      },
      deps
    );

    expect(summary.completed).toBe(0);
    expect(summary.blocked).toBe(1);
    expect(summary.failed).toBe(0);
    expect(summary.errors).toEqual([]);
    expect(deps.runDeterministicMatcher).not.toHaveBeenCalled();
    expect(
      calls.some(
        (call) =>
          call.sql.includes("INSERT INTO pipeline_tasks") &&
          call.params?.[1] === "EXTRACT_DETERMINISTIC_REQUIREMENTS" &&
          (call.params?.[3] as Record<string, unknown>)?.repair_existing_state === true
      )
    ).toBe(true);
    expect(
      calls.some(
        (call) =>
          call.sql.includes("UPDATE pipeline_tasks") &&
          call.sql.includes("BLOCKED_DEPENDENCY") &&
          call.params?.[4] === "EXTRACT_DETERMINISTIC_REQUIREMENTS:version-stale"
      )
    ).toBe(true);
  });

  it("blocks semantic-incomplete matching and schedules embedding repair", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    let stateReads = 0;
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0 };
      if (sql.includes("WITH claimable AS")) {
        return {
          rows: [{
            id: "task-semantic-gap",
            workspace_id: ctx.workspaceId,
            task_type: "MATCH_PROFILE_EVIDENCE",
            task_key: "MATCH_PROFILE_EVIDENCE:version-gap:deterministic_matcher_v1:profile:profile-1",
            payload: { canonical_job_id: "job-gap", job_version_id: "version-gap" },
            status: "RUNNING",
            available_at: new Date().toISOString(),
            lease_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
            lease_expires_at: new Date(Date.now() + 300000).toISOString(),
            heartbeat_at: new Date().toISOString(),
            claimed_by: "worker:test",
            attempt_count: 1,
            max_attempts: 8,
            last_error: null,
            dead_letter_reason: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            completed_at: null,
          }],
        };
      }
      if (sql.includes("INSERT INTO pipeline_task_attempts")) return { rows: [], rowCount: 1 };
      if (sql.includes("c.is_test_fixture")) return { rows: [{ exists: false }], rowCount: 1 };
      if (sql.includes("FROM job_versions jv") && sql.includes("JOIN canonical_jobs c")) {
        stateReads += 1;
        return {
          rows: [{
            canonical_job_id: "job-gap",
            processing_state: "LANE_ROUTED",
            primary_lane: "CORE_AI_DATA",
            lane_evidence: null,
            routing_disposition: "ROUTED",
            profile_match_status: "UNKNOWN",
            gate_decision: "PASS",
            recommendation_eligibility: null,
            recommendation_outcome: null,
            latest_job_version_id: "version-gap",
          }],
        };
      }
      if (sql.includes("FROM job_version_pipeline_state ps") && sql.includes("requirement_extraction_runs rer")) {
        return { rows: [{ exists: true }], rowCount: 1 };
      }
      if (sql.includes("WITH configured_spaces AS")) {
        return {
          rows: [{
            has_active_space: true,
            requirements_complete: false,
            profile_facts_complete: true,
            complete_cohort: false,
          }],
        };
      }
      if (sql.includes("INSERT INTO pipeline_tasks")) return { rows: [{ id: "task-embedding-repair" }], rowCount: 1 };
      if (sql.includes("UPDATE pipeline_task_attempts")) return { rows: [], rowCount: 1 };
      if (sql.includes("UPDATE pipeline_tasks")) return { rows: [{ id: "task-semantic-gap" }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    const fakeClient = { query } as any;
    const deps = dependencies({ runDeterministicMatcher: vi.fn(async () => ({ matchedJobs: 0, skippedJobs: 1, errors: 0 })) });

    const summary = await runPipelineStageTaskWorker(
      fakeClient,
      {
        context: ctx,
        seed: false,
        taskTypes: ["MATCH_PROFILE_EVIDENCE"],
        maxTasks: 1,
        heartbeatSeconds: 0,
      },
      deps,
    );

    expect(stateReads).toBeGreaterThanOrEqual(2);
    const profileEmbeddingCheck = calls.find((call) => call.sql.includes("WITH configured_spaces AS"));
    expect(profileEmbeddingCheck?.sql).toContain("fact.fact_type <> 'CONTACT'");
    expect(profileEmbeddingCheck?.sql).toContain("fact.confidentiality IN ('PUBLIC', 'PRIVATE_REUSABLE')");
    expect(summary).toMatchObject({ completed: 0, blocked: 1, failed: 0, deadLettered: 0 });
    expect(deps.runDeterministicMatcher).toHaveBeenCalledOnce();
    expect(
      calls.some((call) =>
        call.sql.includes("INSERT INTO pipeline_tasks") && call.params?.[1] === "PUBLISH_EMBEDDING",
      ),
    ).toBe(true);
    expect(
      calls.some((call) =>
        call.sql.includes("UPDATE pipeline_tasks") &&
        call.sql.includes("BLOCKED_DEPENDENCY") &&
        call.params?.[4] === "REQUIREMENT_EMBEDDING_MISSING:version-gap",
      ),
    ).toBe(true);
  });

  it("blocks a job the matcher left without a match run because a requirement has no embedding, and schedules the embedding repair", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    let stateReads = 0;
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0 };
      if (sql.includes("WITH claimable AS")) {
        return {
          rows: [{
            id: "task-semantic-gap",
            workspace_id: ctx.workspaceId,
            task_type: "MATCH_PROFILE_EVIDENCE",
            task_key: "MATCH_PROFILE_EVIDENCE:version-gap:deterministic_matcher_v1:profile:profile-1",
            payload: { canonical_job_id: "job-gap", job_version_id: "version-gap" },
            status: "RUNNING",
            available_at: new Date().toISOString(),
            lease_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
            lease_expires_at: new Date(Date.now() + 300000).toISOString(),
            heartbeat_at: new Date().toISOString(),
            claimed_by: "worker:test",
            attempt_count: 1,
            max_attempts: 8,
            last_error: null,
            dead_letter_reason: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            completed_at: null,
          }],
        };
      }
      if (sql.includes("INSERT INTO pipeline_task_attempts")) return { rows: [], rowCount: 1 };
      if (sql.includes("c.is_test_fixture")) return { rows: [{ exists: false }], rowCount: 1 };
      if (sql.includes("FROM job_versions jv") && sql.includes("JOIN canonical_jobs c")) {
        stateReads += 1;
        return {
          rows: [{
            canonical_job_id: "job-gap",
            processing_state: "LANE_ROUTED",
            primary_lane: "CORE_AI_DATA",
            lane_evidence: null,
            routing_disposition: "ROUTED",
            profile_match_status: null,
            gate_decision: "PASS",
            recommendation_eligibility: null,
            recommendation_outcome: null,
            latest_job_version_id: "version-gap",
          }],
        };
      }
      if (sql.includes("FROM job_version_pipeline_state ps") && sql.includes("requirement_extraction_runs rer")) {
        return { rows: [{ exists: true }], rowCount: 1 };
      }
      if (sql.includes("WITH configured_spaces AS")) {
        return {
          rows: [{
            has_active_space: true,
            requirements_complete: false,
            profile_facts_complete: true,
            complete_cohort: false,
          }],
        };
      }
      if (sql.includes("INSERT INTO pipeline_tasks")) return { rows: [{ id: "task-embedding-repair" }], rowCount: 1 };
      if (sql.includes("UPDATE pipeline_task_attempts")) return { rows: [], rowCount: 1 };
      if (sql.includes("UPDATE pipeline_tasks")) return { rows: [{ id: "task-semantic-gap" }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    const fakeClient = { query } as any;
    const deps = dependencies({ runDeterministicMatcher: vi.fn(async () => ({ matchedJobs: 0, skippedJobs: 0, errors: 0, blockedOnRequirementEmbeddings: ["job-gap"] })) });

    const summary = await runPipelineStageTaskWorker(
      fakeClient,
      {
        context: ctx,
        seed: false,
        taskTypes: ["MATCH_PROFILE_EVIDENCE"],
        maxTasks: 1,
        heartbeatSeconds: 0,
      },
      deps,
    );

    expect(stateReads).toBeGreaterThanOrEqual(1);
    const profileEmbeddingCheck = calls.find((call) => call.sql.includes("WITH configured_spaces AS"));
    expect(profileEmbeddingCheck?.sql).toContain("fact.fact_type <> 'CONTACT'");
    expect(profileEmbeddingCheck?.sql).toContain("fact.confidentiality IN ('PUBLIC', 'PRIVATE_REUSABLE')");
    expect(summary).toMatchObject({ completed: 0, blocked: 1, failed: 0, deadLettered: 0 });
    expect(deps.runDeterministicMatcher).toHaveBeenCalledOnce();
    expect(
      calls.some((call) =>
        call.sql.includes("INSERT INTO pipeline_tasks") && call.params?.[1] === "PUBLISH_EMBEDDING" &&
        JSON.stringify(call.params).includes('"embedding_repair_round":1'),
      ),
    ).toBe(true);
    expect(
      calls.some((call) =>
        call.sql.includes("UPDATE pipeline_tasks") &&
        call.sql.includes("BLOCKED_DEPENDENCY") &&
        call.params?.[4] === "REQUIREMENT_EMBEDDING_MISSING:version-gap",
      ),
    ).toBe(true);
  });

  it("after three repair rounds a job still missing a requirement embedding goes to NEEDS_MANUAL_REVIEW (infrastructure failure), not another repair", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    let stateReads = 0;
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0 };
      if (sql.includes("WITH claimable AS")) {
        return {
          rows: [{
            id: "task-semantic-gap",
            workspace_id: ctx.workspaceId,
            task_type: "MATCH_PROFILE_EVIDENCE",
            task_key: "MATCH_PROFILE_EVIDENCE:version-gap:deterministic_matcher_v1:profile:profile-1",
            payload: { canonical_job_id: "job-gap", job_version_id: "version-gap" },
            status: "RUNNING",
            available_at: new Date().toISOString(),
            lease_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
            lease_expires_at: new Date(Date.now() + 300000).toISOString(),
            heartbeat_at: new Date().toISOString(),
            claimed_by: "worker:test",
            attempt_count: 1,
            max_attempts: 8,
            last_error: null,
            dead_letter_reason: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            completed_at: null,
          }],
        };
      }
      if (sql.includes("INSERT INTO pipeline_task_attempts")) return { rows: [], rowCount: 1 };
      if (sql.includes("c.is_test_fixture")) return { rows: [{ exists: false }], rowCount: 1 };
      if (sql.includes("FROM job_versions jv") && sql.includes("JOIN canonical_jobs c")) {
        stateReads += 1;
        return {
          rows: [{
            canonical_job_id: "job-gap",
            processing_state: "LANE_ROUTED",
            primary_lane: "CORE_AI_DATA",
            lane_evidence: null,
            routing_disposition: "ROUTED",
            profile_match_status: null,
            gate_decision: "PASS",
            recommendation_eligibility: null,
            recommendation_outcome: null,
            latest_job_version_id: "version-gap",
          }],
        };
      }
      if (sql.includes("FROM job_version_pipeline_state ps") && sql.includes("requirement_extraction_runs rer")) {
        return { rows: [{ exists: true }], rowCount: 1 };
      }
      if (sql.includes("WITH configured_spaces AS")) {
        return {
          rows: [{
            has_active_space: true,
            requirements_complete: false,
            profile_facts_complete: true,
            complete_cohort: false,
          }],
        };
      }
      if (sql.includes("embedding_repair_seq")) return { rows: [{ payload: { embedding_repair_round: 3, embedding_repair_seq: 3, missing_requirements: 1 } }], rowCount: 1 };
      if (sql.includes("per_space")) return { rows: [{ validated: 1, missing: 1 }], rowCount: 1 };
      if (sql.includes("INSERT INTO pipeline_tasks")) return { rows: [{ id: "task-embedding-repair" }], rowCount: 1 };
      if (sql.includes("UPDATE pipeline_task_attempts")) return { rows: [], rowCount: 1 };
      if (sql.includes("UPDATE pipeline_tasks")) return { rows: [{ id: "task-semantic-gap" }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    const fakeClient = { query } as any;
    const deps = dependencies({ runDeterministicMatcher: vi.fn(async () => ({ matchedJobs: 0, skippedJobs: 0, errors: 0, blockedOnRequirementEmbeddings: ["job-gap"] })) });

    const summary = await runPipelineStageTaskWorker(
      fakeClient,
      {
        context: ctx,
        seed: false,
        taskTypes: ["MATCH_PROFILE_EVIDENCE"],
        maxTasks: 1,
        heartbeatSeconds: 0,
      },
      deps,
    );

    expect(summary).toMatchObject({ completed: 0, blocked: 0 });
    expect(calls.some((call) => call.sql.includes("UPDATE canonical_jobs") && call.sql.includes("NEEDS_MANUAL_REVIEW"))).toBe(true);
    // No further repair task is queued and the job is never rejected.
    expect(calls.some((call) => call.sql.includes("INSERT INTO pipeline_tasks") && call.params?.[1] === "PUBLISH_EMBEDDING")).toBe(false);
    expect(calls.some((call) => call.sql.includes("processing_state = 'HARD_REJECTED'") || call.sql.includes("gate_decision = 'HARD_REJECT'"))).toBe(false);
  });

  it("a flip-flopping missing count cannot loop forever: the absolute repair-task bound sends the job to NEEDS_MANUAL_REVIEW even though each reading looks like progress", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    let stateReads = 0;
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0 };
      if (sql.includes("WITH claimable AS")) {
        return {
          rows: [{
            id: "task-semantic-gap",
            workspace_id: ctx.workspaceId,
            task_type: "MATCH_PROFILE_EVIDENCE",
            task_key: "MATCH_PROFILE_EVIDENCE:version-gap:deterministic_matcher_v1:profile:profile-1",
            payload: { canonical_job_id: "job-gap", job_version_id: "version-gap" },
            status: "RUNNING",
            available_at: new Date().toISOString(),
            lease_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
            lease_expires_at: new Date(Date.now() + 300000).toISOString(),
            heartbeat_at: new Date().toISOString(),
            claimed_by: "worker:test",
            attempt_count: 1,
            max_attempts: 8,
            last_error: null,
            dead_letter_reason: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            completed_at: null,
          }],
        };
      }
      if (sql.includes("INSERT INTO pipeline_task_attempts")) return { rows: [], rowCount: 1 };
      if (sql.includes("c.is_test_fixture")) return { rows: [{ exists: false }], rowCount: 1 };
      if (sql.includes("FROM job_versions jv") && sql.includes("JOIN canonical_jobs c")) {
        stateReads += 1;
        return {
          rows: [{
            canonical_job_id: "job-gap",
            processing_state: "LANE_ROUTED",
            primary_lane: "CORE_AI_DATA",
            lane_evidence: null,
            routing_disposition: "ROUTED",
            profile_match_status: null,
            gate_decision: "PASS",
            recommendation_eligibility: null,
            recommendation_outcome: null,
            latest_job_version_id: "version-gap",
          }],
        };
      }
      if (sql.includes("FROM job_version_pipeline_state ps") && sql.includes("requirement_extraction_runs rer")) {
        return { rows: [{ exists: true }], rowCount: 1 };
      }
      if (sql.includes("WITH configured_spaces AS")) {
        return {
          rows: [{
            has_active_space: true,
            requirements_complete: false,
            profile_facts_complete: true,
            complete_cohort: false,
          }],
        };
      }
      if (sql.includes("embedding_repair_seq")) return { rows: [{ payload: { embedding_repair_round: 1, embedding_repair_seq: 4, missing_requirements: 10 } }], rowCount: 1 };
      if (sql.includes("per_space")) return { rows: [{ validated: 1, missing: 9 }], rowCount: 1 };
      if (sql.includes("INSERT INTO pipeline_tasks")) return { rows: [{ id: "task-embedding-repair" }], rowCount: 1 };
      if (sql.includes("UPDATE pipeline_task_attempts")) return { rows: [], rowCount: 1 };
      if (sql.includes("UPDATE pipeline_tasks")) return { rows: [{ id: "task-semantic-gap" }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    const fakeClient = { query } as any;
    const deps = dependencies({ runDeterministicMatcher: vi.fn(async () => ({ matchedJobs: 0, skippedJobs: 0, errors: 0, blockedOnRequirementEmbeddings: ["job-gap"] })) });

    const summary = await runPipelineStageTaskWorker(
      fakeClient,
      {
        context: ctx,
        seed: false,
        taskTypes: ["MATCH_PROFILE_EVIDENCE"],
        maxTasks: 1,
        heartbeatSeconds: 0,
      },
      deps,
    );

    expect(summary).toMatchObject({ completed: 0, blocked: 0 });
    expect(calls.some((call) => call.sql.includes("UPDATE canonical_jobs") && call.sql.includes("NEEDS_MANUAL_REVIEW"))).toBe(true);
    // No further repair task is queued and the job is never rejected.
    expect(calls.some((call) => call.sql.includes("INSERT INTO pipeline_tasks") && call.params?.[1] === "PUBLISH_EMBEDDING")).toBe(false);
    expect(calls.some((call) => call.sql.includes("processing_state = 'HARD_REJECTED'") || call.sql.includes("gate_decision = 'HARD_REJECT'"))).toBe(false);
  });

  it("a retried MATCH task for a job already in NEEDS_MANUAL_REVIEW with the exhausted reason fails visibly instead of completing silently", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    let stateReads = 0;
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0 };
      if (sql.includes("WITH claimable AS")) {
        return {
          rows: [{
            id: "task-semantic-gap",
            workspace_id: ctx.workspaceId,
            task_type: "MATCH_PROFILE_EVIDENCE",
            task_key: "MATCH_PROFILE_EVIDENCE:version-gap:deterministic_matcher_v1:profile:profile-1",
            payload: { canonical_job_id: "job-gap", job_version_id: "version-gap" },
            status: "RUNNING",
            available_at: new Date().toISOString(),
            lease_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
            lease_expires_at: new Date(Date.now() + 300000).toISOString(),
            heartbeat_at: new Date().toISOString(),
            claimed_by: "worker:test",
            attempt_count: 1,
            max_attempts: 8,
            last_error: null,
            dead_letter_reason: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            completed_at: null,
          }],
        };
      }
      if (sql.includes("INSERT INTO pipeline_task_attempts")) return { rows: [], rowCount: 1 };
      if (sql.includes("c.is_test_fixture")) return { rows: [{ exists: false }], rowCount: 1 };
      if (sql.includes("FROM job_versions jv") && sql.includes("JOIN canonical_jobs c")) {
        stateReads += 1;
        return {
          rows: [{
            canonical_job_id: "job-gap",
            processing_state: "NEEDS_MANUAL_REVIEW",
            primary_lane: "CORE_AI_DATA",
            lane_evidence: null,
            routing_disposition: "ROUTED",
            profile_match_status: null,
            gate_decision: "PASS",
            recommendation_eligibility: null,
            recommendation_outcome: null,
            latest_job_version_id: "version-gap",
          }],
        };
      }
      if (sql.includes("FROM job_version_pipeline_state ps") && sql.includes("requirement_extraction_runs rer")) {
        return { rows: [{ exists: true }], rowCount: 1 };
      }
      if (sql.includes("WITH configured_spaces AS")) {
        return {
          rows: [{
            has_active_space: true,
            requirements_complete: false,
            profile_facts_complete: true,
            complete_cohort: false,
          }],
        };
      }
      if (sql.includes("SELECT rejection_reason FROM canonical_jobs")) return { rows: [{ rejection_reason: "REQUIREMENT_EMBEDDING_REPAIR_EXHAUSTED: requirement embeddings still missing" }], rowCount: 1 };
      if (sql.includes("embedding_repair_seq")) return { rows: [{ payload: { embedding_repair_round: 3, embedding_repair_seq: 3, missing_requirements: 1 } }], rowCount: 1 };
      if (sql.includes("per_space")) return { rows: [{ validated: 1, missing: 1 }], rowCount: 1 };
      if (sql.includes("INSERT INTO pipeline_tasks")) return { rows: [{ id: "task-embedding-repair" }], rowCount: 1 };
      if (sql.includes("UPDATE pipeline_task_attempts")) return { rows: [], rowCount: 1 };
      if (sql.includes("UPDATE pipeline_tasks")) return { rows: [{ id: "task-semantic-gap" }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    const fakeClient = { query } as any;
    const deps = dependencies({ runDeterministicMatcher: vi.fn(async () => ({ matchedJobs: 0, skippedJobs: 0, errors: 0, blockedOnRequirementEmbeddings: ["job-gap"] })) });

    const summary = await runPipelineStageTaskWorker(
      fakeClient,
      {
        context: ctx,
        seed: false,
        taskTypes: ["MATCH_PROFILE_EVIDENCE"],
        maxTasks: 1,
        heartbeatSeconds: 0,
      },
      deps,
    );

    expect(summary).toMatchObject({ completed: 0, blocked: 0 });
    expect(deps.runDeterministicMatcher).not.toHaveBeenCalled();
    expect(calls.some((call) => call.sql.includes("INSERT INTO pipeline_tasks") && call.params?.[1] === "PUBLISH_EMBEDDING")).toBe(false);
    expect(calls.some((call) => call.sql.includes("UPDATE canonical_jobs") && call.sql.includes("HARD_REJECT"))).toBe(false);
  });

  it("completes stale pre-lane decision tasks without creating a dependency block", async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("WITH claimable AS")) {
        return {
          rows: [{
            id: "task-stale-decision",
            workspace_id: ctx.workspaceId,
            task_type: "DECIDE_RECOMMENDATION",
            task_key: "DECIDE_RECOMMENDATION:version-prelane:recommendation_decider_v4",
            payload: { canonical_job_id: "job-prelane", job_version_id: "version-prelane" },
            status: "RUNNING",
            available_at: new Date().toISOString(),
            lease_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
            lease_expires_at: new Date(Date.now() + 300000).toISOString(),
            heartbeat_at: new Date().toISOString(),
            claimed_by: "worker:test",
            attempt_count: 1,
            max_attempts: 8,
            last_error: null,
            dead_letter_reason: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            completed_at: null,
          }],
        };
      }
      if (sql.includes("FROM job_versions jv") && sql.includes("JOIN canonical_jobs c")) {
        return {
          rows: [{
            canonical_job_id: "job-prelane",
            processing_state: "PREQUALIFIED",
            primary_lane: null,
            lane_evidence: null,
            gate_decision: "PASS",
            recommendation_eligibility: null,
            recommendation_outcome: null,
            latest_job_version_id: "version-prelane",
          }],
          rowCount: 1,
        };
      }
      if (sql.includes("INSERT INTO pipeline_task_attempts")) return { rows: [], rowCount: 1 };
      if (sql.includes("UPDATE pipeline_task_attempts")) return { rows: [], rowCount: 1 };
      if (sql.includes("UPDATE pipeline_tasks")) return { rows: [{ id: "task-stale-decision" }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    const fakeClient = { query } as any;
    const deps = dependencies();

    const summary = await runPipelineStageTaskWorker(fakeClient, {
      context: ctx,
      seed: false,
      taskTypes: ["DECIDE_RECOMMENDATION"],
      maxTasks: 1,
      claimBatchSize: 1,
      leaseSeconds: 300,
      heartbeatSeconds: 0,
      claimedBy: "worker:test",
    }, deps);

    expect(summary.completed).toBe(1);
    expect(summary.blocked).toBe(0);
    expect(deps.runRecommendationDecider).not.toHaveBeenCalled();
  });

  it("seeds deterministic repair before matching and requires a completed extraction audit", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (
        sql.includes("SELECT c.id AS canonical_job_id") &&
        sql.includes("AS repair_existing_state")
      ) {
        return {
          rows: [
            {
              canonical_job_id: "job-stale",
              job_version_id: "version-stale",
              repair_existing_state: true,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("SELECT c.id AS canonical_job_id") && sql.includes("active_profile.id AS profile_version_id")) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("INSERT INTO pipeline_tasks")) {
        return { rows: [{ id: "task-repair" }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    const fakeClient = { query } as any;

    const summary = await seedRecoverablePipelineTasks(fakeClient, {
      context: ctx,
      maxSeedPerType: 1,
    });

    expect(summary.byType.EXTRACT_DETERMINISTIC_REQUIREMENTS).toEqual({ inserted: 1, existing: 0 });
    expect(summary.byType.MATCH_PROFILE_EVIDENCE ?? { inserted: 0, existing: 0 }).toEqual({
      inserted: 0,
      existing: 0,
    });
    const extractionSeed = calls.find(
      (call) => call.sql.includes("AS repair_existing_state")
    );
    expect(extractionSeed?.sql).toContain("requirement_extraction_runs rer");
    expect(extractionSeed?.sql).toContain("ps.stage_status = 'COMPLETED'");
    const matchSeed = calls.find(
      (call) => call.sql.includes("active_profile.id AS profile_version_id")
    );
    expect(matchSeed?.sql).toContain("target_jv.active_requirement_set_id");
    expect(matchSeed?.sql).toContain("rer.run_type = 'DETERMINISTIC'");
    expect(matchSeed?.sql).toContain("mr.job_version_id = target_jv.id");
    expect(matchSeed?.sql).toContain("mr.job_content_hash = target_jv.content_hash");
    expect(matchSeed?.sql).toContain("mr.context_fingerprint IS NOT NULL");
    expect(matchSeed?.sql).toContain("mr.embedding_space_id IS NOT NULL");

    const decisionSeed = calls.find(
      (call) => call.sql.includes("c.recommendation_outcome IS NULL")
    );
    expect(decisionSeed?.sql).not.toContain("'LANE_ROUTED', 'MATCHED'");
    expect(decisionSeed?.sql).toContain("current_match.canonical_job_id = c.id");
    expect(decisionSeed?.sql).toContain("current_match.context_fingerprint IS NOT NULL");
  });

  it("refuses a job lead in the batched seed even when the seed query returns it", async () => {
    const written: string[] = [];
    const candidate = (name: string) => ({ canonical_job_id: `job-${name}`, job_version_id: `version-${name}`, deferred_budget_run_id: null });
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes("to_regclass('v_job_lead_state')")) return { rows: [{ available: true }] };
      if (sql.includes("FROM v_job_lead_state lead")) return { rows: [{ id: "job-lead" }] };
      // The query's own lead filter is not applied here: both candidates come back.
      if (sql.includes("last_deferral.budget_run_id")) return { rows: [candidate("lead"), candidate("employer")] };
      if (sql.includes("c.recommendation_requirement_score > $3::numeric")) {
        return { rows: [{ id: "version-lead" }, { id: "version-employer" }] };
      }
      if (sql.includes("INSERT INTO pipeline_tasks")) {
        written.push(String(params?.[1]));
        return { rows: [{ id: "task-enqueue" }] };
      }
      return { rows: [] };
    });

    const summary = await seedRecoverablePipelineTasks({ query } as any, {
      context: ctx,
      taskTypes: ["ENQUEUE_EXPLANATION"],
      routingDeferredReplayVersion: "test-lane-revision",
      maxSeedPerType: 5,
    });

    expect(summary.byType.ENQUEUE_EXPLANATION).toEqual({ inserted: 1, existing: 0 });
    expect(written).toHaveLength(1);
    expect(written[0]).toContain("version-employer");
    expect(written[0]).not.toContain("version-lead");
  });

  it("seeds AI enqueue first and still reaches every later stage after the seed time budget is spent", async () => {
    const seedTypesQueried: string[] = [];
    let now = 1_700_000_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("last_deferral.budget_run_id")) {
        seedTypesQueried.push("ENQUEUE_EXPLANATION");
        return {
          rows: [{ canonical_job_id: "job-review", job_version_id: "version-review", deferred_budget_run_id: null }],
          rowCount: 1,
        };
      }
      if (sql.includes("obs.job_version_id IS NULL")) {
        seedTypesQueried.push("NORMALIZE_OBSERVATION");
        // A slow upstream seed uses up the whole budget, as in production.
        now += 60_000;
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("c.recommendation_requirement_score > $3::numeric")) return { rows: [{ id: "version-review" }], rowCount: 1 };
      if (sql.includes("INSERT INTO pipeline_tasks")) {
        now += 60_000;
        return { rows: [{ id: "task-enqueue" }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });

    try {
      const summary = await seedRecoverablePipelineTasks({ query } as any, {
        context: ctx,
        maxSeedPerType: 1,
        timeBudgetMs: 1_000,
      });

      expect(summary.byType.ENQUEUE_EXPLANATION).toEqual({ inserted: 1, existing: 0 });
      expect(summary.timeBudgetExceeded).toBe(true);
      expect(seedTypesQueried).toEqual(["ENQUEUE_EXPLANATION", "NORMALIZE_OBSERVATION"]);
      // The steps after the slow one still ran: extraction, matching, decision and the availability re-check.
      for (const marker of ["extractor_version_stale", "superseded_match_run_id", "decider_reassessment_required", "v_job_availability_current availability"]) {
        expect(query.mock.calls.some(([sql]) => String(sql).includes(marker)), marker).toBe(true);
      }
    } finally {
      clock.mockRestore();
    }
  });

  it("seeds embedding repair for semantic match orphans before matching", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (sql.includes("mr.status <> 'COMPLETED'") && sql.includes("c.profile_match_status = 'UNKNOWN'")) {
        return {
          rows: [{
            canonical_job_id: "job-orphan",
            job_version_id: "version-orphan",
            repair_match_run_id: "match-orphan",
          }],
          rowCount: 1,
        };
      }
      if (sql.includes("INSERT INTO pipeline_tasks")) {
        return { rows: [{ id: "task-embedding-repair" }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });

    const summary = await seedRecoverablePipelineTasks({ query } as any, {
      context: ctx,
      taskTypes: ["PUBLISH_EMBEDDING"],
      maxSeedPerType: 1,
    });

    expect(summary.byType.PUBLISH_EMBEDDING).toEqual({ inserted: 1, existing: 0 });
    const orphanSeed = calls.find(
      (call) => call.sql.includes("mr.status <> 'COMPLETED'") && call.sql.includes("c.profile_match_status = 'UNKNOWN'")
    );
    expect(orphanSeed?.sql).toContain("COALESCE(c.processing_state, c.processing_status) = 'LANE_ROUTED'");
    expect(orphanSeed?.sql).toContain("mr.embedding_space_id IS NULL");
  });

  it("projects the version column used by scoped observation seeding", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return { rows: [], rowCount: 0 };
    });

    await seedRecoverablePipelineTasks({ query } as any, {
      context: ctx,
      taskTypes: ["NORMALIZE_OBSERVATION"],
      jobVersionIds: ["selected-version"],
      maxSeedPerType: 1,
    });

    const normalizationSeed = calls.find((call) => call.sql.includes("FROM raw_job_observations obs"));
    expect(normalizationSeed?.sql).toContain("obs.job_version_id AS job_version_id");
    expect(normalizationSeed?.sql).toContain("scoped_seed.job_version_id::text = ANY($2::text[])");
    expect(normalizationSeed?.params).toEqual([ctx.workspaceId, ["selected-version"], 1]);
  });

  it("does not seed unrelated provider stages during a stage-scoped recovery", async () => {
    const calls: string[] = [];
    const query = vi.fn(async (sql: string) => {
      calls.push(sql);
      return { rows: [], rowCount: 0 };
    });

    await seedRecoverablePipelineTasks({ query } as any, {
      context: ctx,
      taskTypes: ["MATCH_PROFILE_EVIDENCE"],
      maxSeedPerType: 1,
    });

    expect(calls.some((sql) => sql.includes("active_profile.id AS profile_version_id"))).toBe(true);
    expect(calls.some((sql) => sql.includes("FROM embedding_inputs"))).toBe(false);
    expect(calls.some((sql) => sql.includes("FROM raw_job_observations obs"))).toBe(false);
  });

  it("automatically seeds technical routing-deferred recovery tasks", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return { rows: [], rowCount: 0 };
    });

    await seedRecoverablePipelineTasks({ query } as any, {
      context: ctx,
      taskTypes: ["ROUTE_LANE"],
      maxSeedPerType: 103,
    });

    const routeSeed = calls.find(
      (call) =>
        call.sql.includes("SELECT c.id AS canonical_job_id") &&
        call.sql.includes("COALESCE(c.processing_state, c.processing_status) = 'PREQUALIFIED'") &&
        call.sql.includes("ROUTING_DEFERRED")
    );
    expect(routeSeed?.sql).toContain("$2::boolean");
    expect(routeSeed?.sql).toContain("COALESCE(c.routing_disposition, 'TECHNICAL_DEFERRED') = 'TECHNICAL_DEFERRED'");
    expect(routeSeed?.sql).toContain("c.gate_decision = 'NEEDS_VERIFICATION'");
    expect(routeSeed?.sql).toContain("NEEDS_VERIFICATION_TRAVEL");
    expect(routeSeed?.sql).not.toContain("NEEDS_VERIFICATION_WORK_AUTHORIZATION");
    expect(routeSeed?.params?.[1]).toBe(true);
    expect(routeSeed?.params?.[2]).toBe(`lanes_2.3.0@${LANE_ROUTER_RULE_VERSION}`);
    expect(routeSeed?.params?.[3]).toBe(103);
  });

  it("seeds embeddings for previously gated workability-verification jobs", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return { rows: [], rowCount: 0 };
    });

    await seedRecoverablePipelineTasks({ query } as any, {
      context: ctx,
      taskTypes: ["PUBLISH_EMBEDDING"],
      maxSeedPerType: 1,
    });

    const verificationSeed = calls.find((call) =>
      call.sql.includes("COALESCE(c.processing_state, c.processing_status) = 'PREQUALIFIED'") &&
      call.sql.includes("FROM embedding_inputs ei") &&
      call.sql.includes("NOT EXISTS") &&
      call.sql.includes("c.gate_decision = 'NEEDS_VERIFICATION'")
    );
    expect(verificationSeed).toBeDefined();
    expect(verificationSeed?.sql).toContain("GATE_UNKNOWN_WORK_MODE");
    expect(verificationSeed?.sql).toContain("NEEDS_VERIFICATION_TRAVEL");
    expect(verificationSeed?.sql).not.toContain("NEEDS_VERIFICATION_WORK_AUTHORIZATION");
  });

  it("resolves advisory policy rechecks only after a deterministic hard-gate rerun completes", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("WITH claimable AS")) {
        return {
          rows: [{
            id: "task-policy-recheck",
            workspace_id: ctx.workspaceId,
            task_type: "APPLY_HARD_GATES",
            task_key: "policy-recheck:request-1",
            payload: {
              canonical_job_id: "job-1",
              job_version_id: "version-1",
              policy_recheck_request_id: "request-1",
              force_policy_recalculation: true,
              reprocess: true,
            },
            status: "RUNNING",
            available_at: new Date().toISOString(),
            lease_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
            lease_expires_at: new Date(Date.now() + 300000).toISOString(),
            heartbeat_at: new Date().toISOString(),
            claimed_by: "worker:test",
            attempt_count: 1,
            max_attempts: 8,
            last_error: null,
            dead_letter_reason: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            completed_at: null,
          }],
        };
      }
      if (sql.includes("INSERT INTO pipeline_task_attempts")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("FROM job_versions jv") && sql.includes("JOIN canonical_jobs c")) {
        return {
          rows: [{
            canonical_job_id: "job-1",
            processing_state: "PREQUALIFIED",
            primary_lane: null,
            lane_evidence: null,
            gate_decision: null,
            recommendation_eligibility: null,
            recommendation_outcome: null,
          }],
          rowCount: 1,
        };
      }
      if (sql.includes("UPDATE policy_recheck_requests")) {
        return { rows: [{ id: "request-1" }], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO pipeline_tasks")) {
        return { rows: [{ id: "task-next" }], rowCount: 1 };
      }
      if (sql.includes("UPDATE pipeline_task_attempts") || sql.includes("UPDATE pipeline_tasks")) {
        return { rows: [{ id: "task-policy-recheck" }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    const fakeClient = { query } as any;
    const deps = dependencies();

    const summary = await runPipelineStageTaskWorker(
      fakeClient,
      {
        context: ctx,
        seed: false,
        taskTypes: ["APPLY_HARD_GATES"],
        maxTasks: 1,
        claimBatchSize: 1,
        leaseSeconds: 300,
        heartbeatSeconds: 0,
        claimedBy: "worker:test",
      },
      deps
    );

    expect(summary.errors).toEqual([]);
    expect(summary.completed).toBe(1);
    expect(deps.runHardGates).toHaveBeenCalledWith(fakeClient, expect.objectContaining({
      jobVersionIds: ["version-1"],
      reprocess: true,
    }));
    const resolution = calls.find((call) => call.sql.includes("UPDATE policy_recheck_requests"));
    expect(resolution?.params?.slice(0, 4)).toEqual([ctx.workspaceId, "request-1", "job-1", "version-1"]);
    expect(resolution?.params?.[4]).toBe("DETERMINISTIC_GATE_RECHECK_COMPLETED:PREQUALIFIED");
  });

  it("passes forced preference recalculation through hard-gate tasks", async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("WITH claimable AS")) {
        return {
          rows: [
            {
              id: "task-gate",
              workspace_id: ctx.workspaceId,
              task_type: "APPLY_HARD_GATES",
              task_key: "APPLY_HARD_GATES:version-1:preference:focused:1",
              payload: {
                canonical_job_id: "job-1",
                job_version_id: "version-1",
                force_policy_recalculation: true,
                verification_answer_revision_id: "answer-revision-1",
              },
              status: "RUNNING",
              available_at: new Date().toISOString(),
              lease_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
              lease_expires_at: new Date(Date.now() + 300000).toISOString(),
              heartbeat_at: new Date().toISOString(),
              claimed_by: "worker:test",
              attempt_count: 1,
              max_attempts: 8,
              last_error: null,
              dead_letter_reason: null,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              completed_at: null,
            },
          ],
        };
      }
      if (sql.includes("INSERT INTO pipeline_task_attempts")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("FROM job_versions jv") && sql.includes("JOIN canonical_jobs c")) {
        return {
          rows: [
            {
              canonical_job_id: "job-1",
              processing_state: "PREQUALIFIED",
              primary_lane: null,
              lane_evidence: null,
              gate_decision: null,
              recommendation_eligibility: null,
              recommendation_outcome: null,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("UPDATE pipeline_task_attempts")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("UPDATE pipeline_tasks")) {
        return { rows: [{ id: "task-gate" }], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO pipeline_tasks")) {
        return { rows: [{ id: "task-next" }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    const fakeClient = { query } as any;
    const deps = dependencies();

    const summary = await runPipelineStageTaskWorker(
      fakeClient,
      {
        context: ctx,
        seed: false,
        taskTypes: ["APPLY_HARD_GATES"],
        maxTasks: 1,
        claimBatchSize: 1,
        leaseSeconds: 300,
        heartbeatSeconds: 0,
        claimedBy: "worker:test",
      },
      deps
    );

    expect(summary.completed).toBe(1);
    expect(deps.runHardGates).toHaveBeenCalledWith(fakeClient, {
      context: ctx,
      jobVersionIds: ["version-1"],
      limit: 1,
      reprocess: true,
      pageReadHosts: [],
      verificationAnswerRevisionId: "answer-revision-1",
      verificationJobVersionId: "version-1",
    });
  });

  it("sends a workability verification gate through embeddings and routing", async () => {
    const insertedTaskTypes: string[] = [];
    const states = [
      {
        canonical_job_id: "job-unknown-mode",
        processing_state: "RAW_STAGED",
        gate_decision: null,
        gate_rejection_reason: null,
        latest_job_version_id: "version-unknown-mode",
      },
      {
        canonical_job_id: "job-unknown-mode",
        processing_state: "NEEDS_VERIFICATION",
        gate_decision: "NEEDS_VERIFICATION",
        gate_rejection_reason: "GATE_UNKNOWN_WORK_MODE",
        latest_job_version_id: "version-unknown-mode",
      },
      {
        canonical_job_id: "job-unknown-mode",
        processing_state: "NEEDS_VERIFICATION",
        gate_decision: "NEEDS_VERIFICATION",
        gate_rejection_reason: "GATE_UNKNOWN_WORK_MODE",
        latest_job_version_id: "version-unknown-mode",
      },
    ];
    const task = {
      id: "task-unknown-mode-gate",
      workspace_id: ctx.workspaceId,
      task_type: "APPLY_HARD_GATES",
      task_key: "APPLY_HARD_GATES:version-unknown-mode:hard_gate_v1",
      payload: { canonical_job_id: "job-unknown-mode", job_version_id: "version-unknown-mode" },
      status: "RUNNING",
      available_at: new Date().toISOString(),
      lease_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      lease_expires_at: new Date(Date.now() + 300000).toISOString(),
      heartbeat_at: new Date().toISOString(),
      claimed_by: "worker:test",
      attempt_count: 1,
      max_attempts: 8,
      last_error: null,
      dead_letter_reason: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      completed_at: null,
    };
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0 };
      if (sql.includes("WITH claimable AS")) return { rows: [task], rowCount: 1 };
      if (sql.includes("FROM job_versions jv") && sql.includes("JOIN canonical_jobs c")) {
        return { rows: [states.shift()], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO pipeline_tasks")) {
        insertedTaskTypes.push(String(params?.[1]));
        return { rows: [{ id: "task-embedding-successor" }], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO pipeline_task_attempts") ||
          sql.includes("UPDATE pipeline_task_attempts") ||
          sql.includes("UPDATE pipeline_tasks")) {
        return { rows: [{ id: task.id }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    const fakeClient = { query } as any;
    const deps = dependencies();

    const summary = await runPipelineStageTaskWorker(
      fakeClient,
      {
        context: ctx,
        seed: false,
        taskTypes: ["APPLY_HARD_GATES"],
        maxTasks: 1,
        claimBatchSize: 1,
        leaseSeconds: 300,
        heartbeatSeconds: 0,
        claimedBy: "worker:test",
      },
      deps,
    );

    expect(summary.completed).toBe(1);
    expect(deps.runHardGates).toHaveBeenCalled();
    expect(insertedTaskTypes).toContain("PUBLISH_EMBEDDING");
    expect(insertedTaskTypes).not.toContain("DECIDE_RECOMMENDATION");
  });

  it("does not attach an answer revision to a repair/replay gate task", async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("WITH claimable AS")) {
        return {
          rows: [
            {
              id: "task-repair-gate",
              workspace_id: ctx.workspaceId,
              task_type: "APPLY_HARD_GATES",
              task_key: "APPLY_HARD_GATES:version-repair:hard_gate_v1:repair",
              payload: {
                canonical_job_id: "job-repair",
                job_version_id: "version-repair",
                force_policy_recalculation: true,
                reprocess: true,
                repair_reason: "gate-null",
              },
              status: "RUNNING",
              available_at: new Date().toISOString(),
              lease_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
              lease_expires_at: new Date(Date.now() + 300000).toISOString(),
              heartbeat_at: new Date().toISOString(),
              claimed_by: "worker:test",
              attempt_count: 1,
              max_attempts: 8,
              last_error: null,
              dead_letter_reason: null,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              completed_at: null,
            },
          ],
        };
      }
      if (sql.includes("INSERT INTO pipeline_task_attempts")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("FROM job_versions jv") && sql.includes("JOIN canonical_jobs c")) {
        return {
          rows: [
            {
              canonical_job_id: "job-repair",
              processing_state: "PREQUALIFIED",
              primary_lane: null,
              lane_evidence: null,
              gate_decision: null,
              recommendation_eligibility: null,
              recommendation_outcome: null,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("UPDATE pipeline_task_attempts")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("UPDATE pipeline_tasks")) {
        return { rows: [{ id: "task-repair-gate" }], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO pipeline_tasks")) {
        return { rows: [{ id: "task-next" }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    const fakeClient = { query } as any;
    const deps = dependencies();

    const summary = await runPipelineStageTaskWorker(
      fakeClient,
      {
        context: ctx,
        seed: false,
        taskTypes: ["APPLY_HARD_GATES"],
        maxTasks: 1,
        claimBatchSize: 1,
        leaseSeconds: 300,
        heartbeatSeconds: 0,
        claimedBy: "worker:test",
      },
      deps
    );

    expect(summary.completed).toBe(1);
    expect(deps.runHardGates).toHaveBeenCalledWith(fakeClient, {
      context: ctx,
      jobVersionIds: ["version-repair"],
      limit: 1,
      reprocess: true,
      pageReadHosts: [],
      verificationJobVersionId: "version-repair",
    });
  });

  it("completes stale hard-gate tasks after the job has advanced", async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("WITH claimable AS")) {
        return {
          rows: [
            {
              id: "task-stale-gate",
              workspace_id: ctx.workspaceId,
              task_type: "APPLY_HARD_GATES",
              task_key: "APPLY_HARD_GATES:version-routed:hard_gate_v1",
              payload: { canonical_job_id: "job-routed", job_version_id: "version-routed" },
              status: "RUNNING",
              available_at: new Date().toISOString(),
              lease_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
              lease_expires_at: new Date(Date.now() + 300000).toISOString(),
              heartbeat_at: new Date().toISOString(),
              claimed_by: "worker:test",
              attempt_count: 1,
              max_attempts: 8,
              last_error: null,
              dead_letter_reason: null,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              completed_at: null,
            },
          ],
        };
      }
      if (sql.includes("INSERT INTO pipeline_task_attempts")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("FROM job_versions jv") && sql.includes("JOIN canonical_jobs c")) {
        return {
          rows: [
            {
              canonical_job_id: "job-routed",
              processing_state: "ROUTING_DEFERRED",
              primary_lane: "UNCLASSIFIED",
              lane_evidence: "ROUTING_ERROR: embedding provider unavailable",
              gate_decision: null,
              recommendation_eligibility: "VERIFY",
              recommendation_outcome: "TRACK",
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("UPDATE pipeline_task_attempts")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("UPDATE pipeline_tasks")) {
        return { rows: [{ id: "task-stale-gate" }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    const fakeClient = { query } as any;
    const deps = dependencies();

    const summary = await runPipelineStageTaskWorker(
      fakeClient,
      {
        context: ctx,
        seed: false,
        taskTypes: ["APPLY_HARD_GATES"],
        maxTasks: 1,
        claimBatchSize: 1,
        leaseSeconds: 300,
        heartbeatSeconds: 0,
        claimedBy: "worker:test",
      },
      deps
    );

    expect(summary.completed).toBe(1);
    expect(summary.failed).toBe(0);
    expect(deps.runHardGates).not.toHaveBeenCalled();
  });

  it("reroutes a forced legacy preference task to the latest job version", async () => {
    const insertedTasks: Array<{ params: unknown[] | undefined }> = [];
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0 };
      if (sql.includes("WITH claimable AS")) {
        return {
          rows: [{
            id: "task-forced-preference-old-version",
            workspace_id: ctx.workspaceId,
            task_type: "APPLY_HARD_GATES",
            task_key: "APPLY_HARD_GATES:version-old:preference:focused:1782216000000",
            payload: {
              canonical_job_id: "job-forced-preference",
              job_version_id: "version-old",
              force_policy_recalculation: true,
              preference_mode_key: "focused",
              preference_mode_updated_at: "2026-06-23T12:00:00.000Z",
            },
            status: "RUNNING",
            available_at: new Date().toISOString(),
            lease_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
            lease_expires_at: new Date(Date.now() + 300000).toISOString(),
            heartbeat_at: new Date().toISOString(),
            claimed_by: "worker:test",
            attempt_count: 1,
            max_attempts: 8,
            last_error: null,
            dead_letter_reason: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            completed_at: null,
          }],
        };
      }
      if (sql.includes("FROM job_versions jv") && sql.includes("JOIN canonical_jobs c")) {
        return {
          rows: [{
            canonical_job_id: "job-forced-preference",
            processing_state: "PREQUALIFIED",
            primary_lane: null,
            lane_evidence: null,
            routing_disposition: null,
            profile_match_status: "UNKNOWN",
            gate_decision: "PASS",
            recommendation_eligibility: "VERIFY",
            recommendation_outcome: "TRACK",
            latest_job_version_id: "version-current",
          }],
          rowCount: 1,
        };
      }
      if (sql.includes("INSERT INTO pipeline_task_attempts")) return { rows: [], rowCount: 1 };
      if (sql.includes("INSERT INTO pipeline_tasks")) {
        insertedTasks.push({ params });
        return { rows: [{ id: "task-forced-preference-current" }], rowCount: 1 };
      }
      if (sql.includes("UPDATE pipeline_task_attempts")) return { rows: [], rowCount: 1 };
      if (sql.includes("UPDATE pipeline_tasks")) return { rows: [{ id: "task-forced-preference-old-version" }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    const client = { query } as any;
    const deps = dependencies();

    const summary = await runPipelineStageTaskWorker(client, {
      context: ctx,
      seed: false,
      taskTypes: ["APPLY_HARD_GATES"],
      maxTasks: 1,
      heartbeatSeconds: 0,
    }, deps);

    expect(summary.completed).toBe(1);
    expect(summary.successorTasksCreated).toBe(1);
    expect(deps.runHardGates).not.toHaveBeenCalled();
    expect(insertedTasks).toHaveLength(1);
    expect(insertedTasks[0]?.params?.[2]).toBe(
      "APPLY_HARD_GATES:version-current:hard_gate_v1:repair"
    );
    expect(insertedTasks[0]?.params?.[3]).toMatchObject({
      canonical_job_id: "job-forced-preference",
      job_version_id: "version-current",
      force_policy_recalculation: true,
      task_intent: {
        schemaVersion: "task_intent_v2",
        producer: "api.preference_mode_change",
        requestId: "preference:focused:1782216000000",
                triggerRevisionId: "1782216000000",
        mode: "FORCE_RECOMPUTE",
        target: { jobVersionId: "version-current" },
      },
    });
  });

  it("reroutes a forced stale embedding publication instead of discharging it", async () => {
    const insertedTasks: Array<{ params: unknown[] | undefined }> = [];
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0 };
      if (sql.includes("WITH claimable AS")) {
        return { rows: [{
          id: "task-forced-embedding-old-version",
          workspace_id: ctx.workspaceId,
          task_type: "PUBLISH_EMBEDDING",
          task_key: "PUBLISH_EMBEDDING:version-old:embedding_publication_v1:repair",
          payload: {
            canonical_job_id: "job-forced-embedding",
            job_version_id: "version-old",
            reprocess_existing_state: true,
          },
          status: "RUNNING",
          available_at: new Date().toISOString(),
          lease_id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
          lease_expires_at: new Date(Date.now() + 300000).toISOString(),
          heartbeat_at: new Date().toISOString(),
          claimed_by: "worker:test",
          attempt_count: 1,
          max_attempts: 8,
          last_error: null,
          dead_letter_reason: null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          completed_at: null,
        }] };
      }
      if (sql.includes("job.latest_job_version_id = version.id")) return { rows: [{ is_current: false }] };
      if (sql.includes("FROM job_versions jv") && sql.includes("JOIN canonical_jobs c")) {
        return { rows: [{
          canonical_job_id: "job-forced-embedding",
          processing_state: "PREQUALIFIED",
          primary_lane: null,
          lane_evidence: null,
          routing_disposition: null,
          profile_match_status: "UNKNOWN",
          gate_decision: "PASS",
          recommendation_eligibility: "ELIGIBLE",
          recommendation_outcome: "REVIEW",
          latest_job_version_id: "version-current",
        }] };
      }
      if (sql.includes("INSERT INTO pipeline_task_attempts")) return { rows: [], rowCount: 1 };
      if (sql.includes("INSERT INTO pipeline_tasks")) {
        insertedTasks.push({ params });
        return { rows: [{ id: "task-forced-embedding-current" }], rowCount: 1 };
      }
      if (sql.includes("UPDATE pipeline_task_attempts")) return { rows: [], rowCount: 1 };
      if (sql.includes("UPDATE pipeline_tasks")) return { rows: [{ id: "task-forced-embedding-old-version" }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    const client = { query } as any;
    const deps = dependencies();

    const summary = await runPipelineStageTaskWorker(client, {
      context: ctx,
      seed: false,
      taskTypes: ["PUBLISH_EMBEDDING"],
      maxTasks: 1,
      heartbeatSeconds: 0,
    }, deps);

    expect(summary.completed).toBe(1);
    expect(summary.successorTasksCreated).toBe(1);
    expect(deps.runEmbeddingBatchWithFallback).not.toHaveBeenCalled();
    expect(insertedTasks[0]?.params?.[2]).toBe(
      "PUBLISH_EMBEDDING:version-current:embedding_publication_v1:repair"
    );
    expect(insertedTasks[0]?.params?.[3]).toMatchObject({
      canonical_job_id: "job-forced-embedding",
      job_version_id: "version-current",
      reprocess_existing_state: true,
      task_intent: {
        mode: "FORCE_RECOMPUTE",
        target: { jobVersionId: "version-current" },
      },
    });
  });

  it("reroutes a forced extraction replay to the latest job version", async () => {
    const insertedTasks: Array<{ params: unknown[] | undefined }> = [];
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0 };
      if (sql.includes("WITH claimable AS")) {
        return {
          rows: [{
            id: "task-forced-extraction-old-version",
            workspace_id: ctx.workspaceId,
            task_type: "EXTRACT_DETERMINISTIC_REQUIREMENTS",
            task_key: "EXTRACT_DETERMINISTIC_REQUIREMENTS:version-old:deterministic_v4:repair",
            payload: {
              canonical_job_id: "job-forced-extraction",
              job_version_id: "version-old",
              reprocess: true,
            },
            status: "RUNNING",
            available_at: new Date().toISOString(),
            lease_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
            lease_expires_at: new Date(Date.now() + 300000).toISOString(),
            heartbeat_at: new Date().toISOString(),
            claimed_by: "worker:test",
            attempt_count: 1,
            max_attempts: 8,
            last_error: null,
            dead_letter_reason: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            completed_at: null,
          }],
        };
      }
      if (sql.includes("FROM job_versions jv") && sql.includes("JOIN canonical_jobs c")) {
        return {
          rows: [{
            canonical_job_id: "job-forced-extraction",
            processing_state: "PREQUALIFIED",
            primary_lane: null,
            lane_evidence: null,
            routing_disposition: null,
            profile_match_status: "UNKNOWN",
            gate_decision: "PASS",
            recommendation_eligibility: "VERIFY",
            recommendation_outcome: "TRACK",
            latest_job_version_id: "version-current",
          }],
          rowCount: 1,
        };
      }
      if (sql.includes("INSERT INTO pipeline_task_attempts")) return { rows: [], rowCount: 1 };
      if (sql.includes("INSERT INTO pipeline_tasks")) {
        insertedTasks.push({ params });
        return { rows: [{ id: "task-forced-extraction-current" }], rowCount: 1 };
      }
      if (sql.includes("UPDATE pipeline_task_attempts")) return { rows: [], rowCount: 1 };
      if (sql.includes("UPDATE pipeline_tasks")) return { rows: [{ id: "task-forced-extraction-old-version" }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    const client = { query } as any;
    const deps = dependencies();

    const summary = await runPipelineStageTaskWorker(client, {
      context: ctx,
      seed: false,
      taskTypes: ["EXTRACT_DETERMINISTIC_REQUIREMENTS"],
      maxTasks: 1,
      heartbeatSeconds: 0,
    }, deps);

    expect(summary.completed).toBe(1);
    expect(summary.successorTasksCreated).toBe(1);
    expect(deps.runRequirementsExtraction).not.toHaveBeenCalled();
    expect(insertedTasks).toHaveLength(1);
    expect(insertedTasks[0]?.params?.[2]).toBe(
      "EXTRACT_DETERMINISTIC_REQUIREMENTS:version-current:deterministic_v6:repair"
    );
    expect(insertedTasks[0]?.params?.[3]).toMatchObject({
      canonical_job_id: "job-forced-extraction",
      job_version_id: "version-current",
      reprocess: true,
      task_intent: {
        schemaVersion: "task_intent_v2",
        mode: "FORCE_RECOMPUTE",
        target: { jobVersionId: "version-current" },
      },
    });
  });

  it("excludes marked release fixtures from operational task seeding", async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("c.is_test_fixture") && sql.includes("FROM job_versions jv")) {
        return { rows: [{ job_version_id: "d0000000-0000-4000-8000-000000000001", archived_at: null, is_test_fixture: true }] };
      }
      if (sql.includes("FROM canonical_jobs c") && sql.includes("active_profile.id AS profile_version_id")) {
        return {
          rows: [{
            canonical_job_id: "c0000000-0000-4000-8000-000000000001",
            job_version_id: "d0000000-0000-4000-8000-000000000001",
            profile_version_id: "profile-1",
            reprocess_existing_state: true,
          }],
        };
      }
      if (sql.includes("INSERT INTO pipeline_tasks")) {
        throw new Error("fixture must not be enqueued for operational processing");
      }
      return { rows: [] };
    });

    const summary = await seedRecoverablePipelineTasks({ query } as any, {
      context: ctx,
      taskTypes: ["MATCH_PROFILE_EVIDENCE"],
      routingDeferredReplayVersion: "test-lane-revision",
      maxSeedPerType: 1,
    });

    expect(summary.inserted).toBe(0);
    expect(summary.existing).toBe(0);
    expect(query.mock.calls.some(([sql]) => String(sql).includes("c.is_test_fixture IS NOT TRUE"))).toBe(true);
  });

  it("completes queued release fixtures without executing or seeding pipeline work", async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0 };
      if (sql.includes("WITH claimable AS")) {
        return {
          rows: [{
            id: "fixture-task",
            workspace_id: ctx.workspaceId,
            task_type: "ROUTE_LANE",
            task_key: "ROUTE_LANE:d0000000-0000-4000-8000-000000000001:lane_router_v1",
            payload: {
              canonical_job_id: "c0000000-0000-4000-8000-000000000001",
              job_version_id: "d0000000-0000-4000-8000-000000000001",
            },
            status: "RUNNING",
            available_at: new Date().toISOString(),
            lease_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
            lease_expires_at: new Date(Date.now() + 300000).toISOString(),
            heartbeat_at: new Date().toISOString(),
            claimed_by: "worker:test",
            attempt_count: 1,
            max_attempts: 3,
            last_error: null,
            dead_letter_reason: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            completed_at: null,
          }],
        };
      }
      if (sql.includes("INSERT INTO pipeline_task_attempts") || sql.includes("UPDATE pipeline_task_attempts")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("c.is_test_fixture")) return { rows: [{ exists: true }] };
      if (sql.includes("UPDATE pipeline_tasks")) return { rows: [{ id: "fixture-task" }], rowCount: 1 };
      if (sql.includes("INSERT INTO pipeline_tasks")) throw new Error("fixture must not seed successors");
      return { rows: [] };
    });
    const fakeClient = { query } as any;
    const deps = dependencies();

    const summary = await runPipelineStageTaskWorker(
      fakeClient,
      { context: ctx, seed: false, taskTypes: ["ROUTE_LANE"], maxTasks: 1, heartbeatSeconds: 0 },
      deps,
    );

    expect(summary).toMatchObject({ claimed: 1, completed: 1, failed: 0, blocked: 0 });
    expect(deps.runLaneRouting).not.toHaveBeenCalled();
  });

  it("drains more than 500 predecessor tasks and leaves a second drain idempotent", async () => {
    const totalTasks = 525;
    let claimed = 0;
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0 };
      if (sql.includes("WITH claimable AS")) {
        const taskType = params?.[1];
        if (taskType !== "NORMALIZE_OBSERVATION" || claimed >= totalTasks) return { rows: [] };
        const limit = Number(params?.[2] ?? 1);
        const count = Math.min(limit, totalTasks - claimed);
        const rows = Array.from({ length: count }, (_, index) => {
          const taskNumber = claimed + index + 1;
          return {
            id: `task-${taskNumber}`,
            workspace_id: ctx.workspaceId,
            task_type: "NORMALIZE_OBSERVATION",
            task_key: `NORMALIZE_OBSERVATION:observation-${taskNumber}:normalizer_v1`,
            payload: { observation_id: `observation-${taskNumber}` },
            status: "RUNNING",
            available_at: new Date().toISOString(),
            lease_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
            lease_expires_at: new Date(Date.now() + 300000).toISOString(),
            heartbeat_at: new Date().toISOString(),
            claimed_by: "worker:test",
            attempt_count: 1,
            max_attempts: 8,
            last_error: null,
            dead_letter_reason: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            completed_at: null,
          };
        });
        claimed += count;
        return { rows };
      }
      if (sql.includes("INSERT INTO pipeline_task_attempts") || sql.includes("UPDATE pipeline_task_attempts")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("c.is_test_fixture")) return { rows: [{ exists: false }] };
      if (sql.includes("SELECT jv.canonical_job_id, obs.job_version_id")) {
        const observationId = String(params?.[1]);
        return { rows: [{ canonical_job_id: `job-${observationId}`, job_version_id: `version-${observationId}` }] };
      }
      if (sql.includes("UPDATE pipeline_tasks")) return { rows: [{ id: "completed" }], rowCount: 1 };
      if (sql.includes("INSERT INTO pipeline_tasks")) return { rows: [{ id: "next" }], rowCount: 1 };
      return { rows: [] };
    });
    const fakeClient = { query } as any;
    const runNormalization = vi.fn(async () => ({ totalDiscovered: 1, totalProcessed: 1, totalErrors: 0, details: [] }));
    const deps = dependencies({ runNormalization });
    const options: PipelineStageWorkerOptions = {
      context: ctx,
      seed: false,
      taskTypes: ["NORMALIZE_OBSERVATION"],
      maxTasks: 600,
      maxTasksByType: { NORMALIZE_OBSERVATION: 600 },
      claimBatchSize: 25,
      heartbeatSeconds: 0,
    };

    const firstDrain = await runPipelineStageTaskWorker(fakeClient, options, deps);
    const secondDrain = await runPipelineStageTaskWorker(fakeClient, options, deps);

    expect(firstDrain).toMatchObject({ claimed: totalTasks, completed: totalTasks, failed: 0 });
    expect(secondDrain).toMatchObject({ claimed: 0, completed: 0, failed: 0 });
    expect(runNormalization).toHaveBeenCalledTimes(totalTasks);
  });

  it("runs embedding publication with a job-version scope", async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("WITH claimable AS")) {
        return {
          rows: [
            {
              id: "task-embed",
              workspace_id: ctx.workspaceId,
              task_type: "PUBLISH_EMBEDDING",
              task_key: "PUBLISH_EMBEDDING:version-1:embedding_publication_v1",
              payload: { canonical_job_id: "job-1", job_version_id: "version-1" },
              status: "RUNNING",
              available_at: new Date().toISOString(),
              lease_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
              lease_expires_at: new Date(Date.now() + 300000).toISOString(),
              heartbeat_at: new Date().toISOString(),
              claimed_by: "worker:test",
              attempt_count: 1,
              max_attempts: 3,
              last_error: null,
              dead_letter_reason: null,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              completed_at: null,
            },
          ],
        };
      }
      if (sql.includes("INSERT INTO pipeline_task_attempts")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("is_test_fixture")) {
        return { rows: [{ exists: false }], rowCount: 1 };
      }
      if (sql.includes("job.latest_job_version_id = version.id")) {
        return { rows: [{ is_current: true }], rowCount: 1 };
      }
      if (sql.includes("SELECT EXISTS")) {
        return { rows: [{ exists: true }], rowCount: 1 };
      }
      if (sql.includes("FROM job_versions jv") && sql.includes("JOIN canonical_jobs c")) {
        return {
          rows: [
            {
              canonical_job_id: "job-1",
              processing_state: "PREQUALIFIED",
              primary_lane: null,
              lane_evidence: null,
              gate_decision: null,
              recommendation_eligibility: null,
              recommendation_outcome: null,
              latest_job_version_id: "version-1",
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("UPDATE pipeline_task_attempts")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("UPDATE pipeline_tasks")) {
        return { rows: [{ id: "task-embed" }], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO pipeline_tasks")) {
        return { rows: [{ id: "task-next" }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    const fakeClient = { query } as any;
    const deps = dependencies();

    const summary = await runPipelineStageTaskWorker(
      fakeClient,
      {
        context: ctx,
        seed: false,
        taskTypes: ["PUBLISH_EMBEDDING"],
        maxTasks: 1,
        claimBatchSize: 1,
        leaseSeconds: 300,
        heartbeatSeconds: 0,
        claimedBy: "worker:test",
      },
      deps
    );

    expect(summary.completed).toBe(1);
    expect(deps.runEmbeddingBatchWithFallback).toHaveBeenCalledWith(500, fakeClient, {
      context: ctx,
      jobVersionIds: ["version-1"],
      includeProfileFacts: true,
      includeLanePrototypes: true,
    });
    expect(
      query.mock.calls.some(([sql]) =>
        String(sql).includes("repair_action = $2") && String(sql).includes("BLOCKED_DEPENDENCY"),
      ),
    ).toBe(true);
  });

  it("completes stale embedding tasks without provider calls or successor work", async () => {
    const calls: string[] = [];
    const query = vi.fn(async (sql: string) => {
      calls.push(sql);
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("WITH claimable AS")) {
        return {
          rows: [{
            id: "task-stale-embed",
            workspace_id: ctx.workspaceId,
            task_type: "PUBLISH_EMBEDDING",
            task_key: "PUBLISH_EMBEDDING:version-old:embedding_publication_v1",
            payload: { canonical_job_id: "job-1", job_version_id: "version-old" },
            status: "RUNNING",
            available_at: new Date().toISOString(),
            lease_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
            lease_expires_at: new Date(Date.now() + 300000).toISOString(),
            heartbeat_at: new Date().toISOString(),
            claimed_by: "worker:test",
            attempt_count: 1,
            max_attempts: 3,
            last_error: null,
            dead_letter_reason: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            completed_at: null,
          }],
        };
      }
      if (sql.includes("INSERT INTO pipeline_task_attempts")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("is_test_fixture")) {
        return { rows: [{ exists: false }], rowCount: 1 };
      }
      if (sql.includes("job.latest_job_version_id = version.id")) {
        return { rows: [{ is_current: false }], rowCount: 1 };
      }
      if (sql.includes("UPDATE pipeline_task_attempts")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("UPDATE pipeline_tasks")) {
        return { rows: [{ id: "task-stale-embed" }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    const fakeClient = { query } as any;
    const deps = dependencies();

    const summary = await runPipelineStageTaskWorker(
      fakeClient,
      {
        context: ctx,
        seed: false,
        taskTypes: ["PUBLISH_EMBEDDING"],
        maxTasks: 1,
        claimBatchSize: 1,
        leaseSeconds: 300,
        heartbeatSeconds: 0,
        claimedBy: "worker:test",
      },
      deps,
    );

    expect(summary).toMatchObject({ claimed: 1, completed: 1, failed: 0, deadLettered: 0 });
    expect(deps.runEmbeddingBatchWithFallback).not.toHaveBeenCalled();
    expect(calls.some((sql) => sql.includes("UPDATE pipeline_tasks") &&
      sql.includes("SET status = 'COMPLETED'") &&
      sql.includes("lease_id = NULL") &&
      sql.includes("completed_at = NOW()"))).toBe(true);
    expect(calls.some((sql) => sql.includes("UPDATE pipeline_task_attempts") &&
      sql.includes("SET status = 'COMPLETED'"))).toBe(true);
    expect(query.mock.calls.some(([sql]) => String(sql).includes("INSERT INTO pipeline_tasks"))).toBe(false);
  });

  it("blocks a technical routing deferral and enqueues automatic embedding repair", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("WITH claimable AS")) {
        return {
          rows: [
            {
              id: "task-route",
              workspace_id: ctx.workspaceId,
              task_type: "ROUTE_LANE",
              task_key: "ROUTE_LANE:version-1:lane_router_v1",
              payload: { canonical_job_id: "job-1", job_version_id: "version-1" },
              status: "RUNNING",
              available_at: new Date().toISOString(),
              lease_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
              lease_expires_at: new Date(Date.now() + 300000).toISOString(),
              heartbeat_at: new Date().toISOString(),
              claimed_by: "worker:test",
              attempt_count: 1,
              max_attempts: 1,
              last_error: null,
              dead_letter_reason: null,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              completed_at: null,
            },
          ],
        };
      }
      if (sql.includes("INSERT INTO pipeline_task_attempts")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("canonical.is_test_fixture")) {
        return { rows: [{ exists: false }], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO pipeline_tasks")) {
        return { rows: [{ id: "task-repair" }], rowCount: 1 };
      }
      if (sql.includes("FROM job_versions jv") && sql.includes("JOIN canonical_jobs c")) {
        return {
          rows: [
            {
              canonical_job_id: "job-1",
              processing_state: "ROUTING_DEFERRED",
              primary_lane: null,
              lane_evidence: "ROUTING_ERROR: embedding provider unavailable",
              gate_decision: null,
              recommendation_eligibility: null,
              recommendation_outcome: null,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("UPDATE pipeline_task_attempts")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("UPDATE pipeline_tasks")) {
        return { rows: [{ id: "task-route" }], rowCount: 1 };
      }
      if (sql.includes("UPDATE canonical_jobs")) {
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    const fakeClient = { query } as any;
    const deps = dependencies({
      runLaneRouting: vi.fn(async () => ({ routed: 0, deferred: 1 })),
    });

    const summary = await runPipelineStageTaskWorker(
      fakeClient,
      {
        context: ctx,
        seed: false,
        taskTypes: ["ROUTE_LANE"],
        maxTasks: 1,
        claimBatchSize: 1,
        leaseSeconds: 300,
        heartbeatSeconds: 0,
        claimedBy: "worker:test",
      },
      deps
    );

    expect(summary.failed).toBe(0);
    expect(summary.deadLettered).toBe(0);
    expect(summary.blocked).toBe(1);
    expect(deps.runLaneRouting).toHaveBeenCalledWith(fakeClient, {
      context: ctx,
      jobVersionIds: ["version-1"],
      limit: 1,
    });
    expect(
      calls.some(
        (call) =>
          call.sql.includes("INSERT INTO pipeline_tasks") &&
          call.params?.[1] === "PUBLISH_EMBEDDING"
      )
    ).toBe(true);
    expect(
      calls.some(
        (call) =>
          call.sql.includes("UPDATE pipeline_tasks") &&
          call.sql.includes("BLOCKED_DEPENDENCY") &&
          call.params?.[4] === "PROVIDER_TEMPORARILY_UNAVAILABLE:version-1"
      )
    ).toBe(true);
  });

  it("treats a route task that races with completed matching as an idempotent no-op", async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("WITH claimable AS")) {
        return {
          rows: [
            {
              id: "task-route",
              workspace_id: ctx.workspaceId,
              task_type: "ROUTE_LANE",
              task_key: "ROUTE_LANE:version-1:lane_router_v1",
              payload: { canonical_job_id: "job-1", job_version_id: "version-1" },
              status: "RUNNING",
              available_at: new Date().toISOString(),
              lease_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
              lease_expires_at: new Date(Date.now() + 300000).toISOString(),
              heartbeat_at: new Date().toISOString(),
              claimed_by: "worker:test",
              attempt_count: 1,
              max_attempts: 1,
              last_error: null,
              dead_letter_reason: null,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              completed_at: null,
            },
          ],
        };
      }
      if (sql.includes("INSERT INTO pipeline_task_attempts")) return { rows: [], rowCount: 1 };
      if (sql.includes("FROM job_versions jv") && sql.includes("JOIN canonical_jobs c")) {
        return {
          rows: [
            {
              canonical_job_id: "job-1",
              processing_state: "MATCHED",
              primary_lane: "CORE_AI_DATA",
              lane_evidence: "matched by another worker",
              gate_decision: "PASS",
              recommendation_eligibility: true,
              recommendation_outcome: null,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("UPDATE pipeline_tasks")) return { rows: [{ id: "task-route" }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    const fakeClient = { query } as any;
    const deps = dependencies({
      runLaneRouting: vi.fn(async () => ({ routed: 0, deferred: 0 })),
    });

    const summary = await runPipelineStageTaskWorker(
      fakeClient,
      {
        context: ctx,
        seed: false,
        taskTypes: ["ROUTE_LANE"],
        maxTasks: 1,
        claimBatchSize: 1,
        leaseSeconds: 300,
        heartbeatSeconds: 0,
        claimedBy: "worker:test",
      },
      deps
    );

    expect(summary.completed).toBe(1);
    expect(summary.failed).toBe(0);
    expect(summary.deadLettered).toBe(0);
    expect(deps.runLaneRouting).toHaveBeenCalledWith(fakeClient, {
      context: ctx,
      jobVersionIds: ["version-1"],
      limit: 1,
    });
  });

  it("uses one explicit budget run identity for explanation tasks in a worker invocation", async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("WITH claimable AS")) {
        return {
          rows: [
            {
              id: "task-explanation",
              workspace_id: ctx.workspaceId,
              task_type: "ENQUEUE_EXPLANATION",
              task_key: "ENQUEUE_EXPLANATION:version-1:explanation_v2",
              payload: { canonical_job_id: "job-1", job_version_id: "version-1" },
              status: "RUNNING",
              available_at: new Date().toISOString(),
              lease_id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
              lease_expires_at: new Date(Date.now() + 300000).toISOString(),
              heartbeat_at: new Date().toISOString(),
              claimed_by: "worker:test",
              attempt_count: 1,
              max_attempts: 3,
              last_error: null,
              dead_letter_reason: null,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              completed_at: null,
            },
          ],
        };
      }
      if (sql.includes("UPDATE pipeline_tasks")) {
        return { rows: [{ id: "task-explanation" }], rowCount: 1 };
      }
      if (sql.includes("c.recommendation_requirement_score > $3::numeric")) return { rows: [{ id: "version-review" }], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    });
    const fakeClient = { query } as any;
    const runExplanationQueueEnqueuer = vi.fn(async () => ({ enqueued: 1, updated: 0, deferred: 0 }));
    const deps = dependencies({ runExplanationQueueEnqueuer });

    const summary = await runPipelineStageTaskWorker(
      fakeClient,
      {
        context: ctx,
        seed: false,
        taskTypes: ["ENQUEUE_EXPLANATION"],
        maxTasks: 1,
        claimBatchSize: 1,
        heartbeatSeconds: 0,
        claimedBy: "worker:test",
        budgetRunId: "22222222-2222-4222-8222-222222222222",
      },
      deps
    );

    expect(summary.completed).toBe(1);
    expect(runExplanationQueueEnqueuer).toHaveBeenCalledWith(fakeClient, {
      context: ctx,
      jobVersionIds: ["version-1"],
      limit: 1,
      budgetRunId: "22222222-2222-4222-8222-222222222222",
    });
  });

  it("stops claiming before the absolute deadline and safely completes a slow current task", async () => {
    vi.useFakeTimers();
    const start = new Date("2026-10-14T00:00:00.000Z");
    vi.setSystemTime(start);
    let claimCalls = 0;

    const query = vi.fn(async (sql: string) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("WITH claimable AS")) {
        claimCalls += 1;
        if (claimCalls > 1) return { rows: [], rowCount: 0 };
        return {
          rows: [{
            id: "task-slow",
            workspace_id: ctx.workspaceId,
            task_type: "ENQUEUE_EXPLANATION",
            task_key: "ENQUEUE_EXPLANATION:version-slow:explanation_v2",
            payload: { canonical_job_id: "job-slow", job_version_id: "version-slow" },
            status: "RUNNING",
            available_at: new Date().toISOString(),
            lease_id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
            lease_expires_at: new Date(Date.now() + 300000).toISOString(),
            heartbeat_at: new Date().toISOString(),
            claimed_by: "worker:test",
            attempt_count: 1,
            max_attempts: 3,
            last_error: null,
            dead_letter_reason: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            completed_at: null,
          }],
        };
      }
      if (sql.includes("SELECT EXISTS")) return { rows: [{ exists: false }], rowCount: 1 };
      if (sql.includes("INSERT INTO pipeline_task_attempts")) return { rows: [], rowCount: 1 };
      if (sql.includes("UPDATE pipeline_tasks")) return { rows: [{ id: "task-slow" }], rowCount: 1 };
      if (sql.includes("c.recommendation_requirement_score > $3::numeric")) return { rows: [{ id: "version-review" }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });

    const slowExplanation = vi.fn(async () => {
      // Simulate a 1.5s operation against a 1s worker deadline.
      vi.setSystemTime(new Date(start.getTime() + 1500));
      return { enqueued: 0, updated: 0, deferred: 0 };
    });

    try {
      const summary = await runPipelineStageTaskWorker(
        { query } as any,
        {
          context: ctx,
          seed: false,
          taskTypes: ["ENQUEUE_EXPLANATION"],
          maxTasks: 2,
          claimBatchSize: 1,
          heartbeatSeconds: 0,
          wallClockMs: 1000,
          minTimeToStartTaskMs: 200,
          claimedBy: "worker:test",
        },
        dependencies({ runExplanationQueueEnqueuer: slowExplanation })
      );

      expect(summary.claimed).toBe(1);
      expect(summary.completed).toBe(1);
      expect(summary.failed).toBe(0);
      expect(summary.exitReason).toBe("WALL_CLOCK_BUDGET_REACHED");
      expect(summary.durationMs).toBeGreaterThanOrEqual(1500);
      expect(claimCalls).toBe(1);
      expect(query.mock.calls.some(([sql]) => String(sql).includes("UPDATE pipeline_tasks"))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("scoped seed query (KNOWN GAP, follow-up owner W9, 2026-11-30)", () => {
  // scopeSeedQuery wraps the seed without an outer ORDER BY, so under a cap the scoped path's choice is
  // best-effort. Unscoped production runs keep the seed's real ORDER BY. Planned design: each seed returns an
  // explicit ordering column and the wrapper orders by that column, with no SQL parsing.
  it.todo("scoped seeds do not guarantee the cap ordering");
});
