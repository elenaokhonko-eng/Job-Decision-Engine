import { describe, expect, it } from "vitest";

import { allowedEmbeddingPaths, GUARD_EXIT_CODE, isAllowedRequest } from "../../app/productionRun/networkGuardRules.js";
import { redactor } from "../../app/productionRun/run.js";
import { applyProcessSettings, taskTypesFor, workerEnvironment } from "../../app/productionRun/settings.js";
import {
  NETWORK_BLOCKED_EXIT_CODE,
  NO_PROGRESS_YET,
  passProgress,
  stopReasons,
  workerStopReasons,
  type PassProgress,
  type RescoreState,
} from "../../modules/decision/index.js";

const state = (over: Partial<RescoreState> = {}): RescoreState => ({
  deadLetterIds: [], processingError: 0, protectedRejected: [], scored: [], withoutScoreRejected: [], zero: {},
  staleByStage: {}, waitingByState: {}, pending: {}, providerAttempts: { total: 0, failed: 0 }, ...over,
});
const reasons = (now: Partial<RescoreState>, base: Partial<RescoreState> = {}, prev = base, allowed: string[] = []) =>
  stopReasons(state(base), state(prev), state(now), new Set(allowed));

describe("stop rules of the production run", () => {
  it("stops on a new dead letter, not on one that was there", () => {
    expect(reasons({ deadLetterIds: ["old", "new"] }, { deadLetterIds: ["old"] })).toEqual(["new dead letter(s): 1, first new"]);
    expect(reasons({ deadLetterIds: ["old"] }, { deadLetterIds: ["old"] })).toEqual([]);
  });

  it("stops when processing errors rise above the start", () => {
    expect(reasons({ processingError: 2 }, { processingError: 1 })).toEqual(["PROCESSING_ERROR jobs rose: 1 to 2"]);
    expect(reasons({ processingError: 1 }, { processingError: 1 })).toEqual([]);
  });

  it("stops when a saved or rated-yes job is newly rejected and not allowed", () => {
    const now = { protectedRejected: ["old", "allowed", "other"] };
    expect(reasons(now, { protectedRejected: ["old"] }, {}, ["allowed"]))
      .toEqual(["saved or rated-yes job(s) newly rejected without approval: other"]);
    expect(reasons(now, { protectedRejected: ["old"] }, {}, ["allowed", "other"])).toEqual([]);
  });

  it("stops when a score of the last pass is gone and no hard reject explains it", () => {
    expect(reasons({ scored: [], withoutScoreRejected: ["rejected"] }, {}, { scored: ["lost", "rejected"] }))
      .toEqual(["requirement score lost without a hard reject: 1, first lost"]);
  });

  it("stops when a zero check leaves zero, except the reported-only check and checks already above zero", () => {
    expect(reasons(
      { zero: { went_up: 2, already: 9, terminal_outcome_conflict: 1 } },
      { zero: { went_up: 0, already: 3, terminal_outcome_conflict: 0 } },
    )).toEqual(["zero check went_up went from 0 to 2"]);
  });

  it("stops on provider failures only from 3 failures and above 5 percent", () => {
    expect(reasons({ providerAttempts: { total: 3, failed: 3 } })).toHaveLength(1);
    expect(reasons({ providerAttempts: { total: 2, failed: 2 } })).toEqual([]);
    expect(reasons({ providerAttempts: { total: 60, failed: 3 } })).toEqual([]);
    expect(reasons({ providerAttempts: { total: 59, failed: 3 } })).toHaveLength(1);
  });

  it("stops on a blocked request and on a worker without a summary", () => {
    expect(workerStopReasons({ exitCode: 97, summaryPrinted: false })).toHaveLength(2);
    expect(workerStopReasons({ exitCode: null, summaryPrinted: false })[0]).toContain("it was ended");
    // A worker that fails its own exit policy but prints a summary does not stop the run.
    expect(workerStopReasons({ exitCode: 1, summaryPrinted: true })).toEqual([]);
  });

  const walk = (steps: Array<{ claimed: number; stale: number }>) => {
    let progress: PassProgress = NO_PROGRESS_YET;
    return steps.map(({ claimed, stale }) => {
      const next = passProgress(progress, state({ staleByStage: { gate: stale } }), claimed, ["APPLY_HARD_GATES"]);
      progress = next.progress;
      return next.verdict;
    });
  };

  it("is drained after two unchanged passes with at most one claim", () => {
    expect(walk([{ claimed: 0, stale: 0 }, { claimed: 0, stale: 0 }, { claimed: 1, stale: 0 }]))
      .toEqual(["CONTINUE", "CONTINUE", "DRAINED"]);
  });

  it("stops after three unchanged passes that still claim, and a change restarts the count", () => {
    expect(walk([5, 5, 5, 5].map((claimed) => ({ claimed, stale: 1 })))).toEqual(["CONTINUE", "CONTINUE", "CONTINUE", "UNCHANGED"]);
    expect(walk([{ claimed: 5, stale: 2 }, { claimed: 5, stale: 2 }, { claimed: 5, stale: 2 }, { claimed: 5, stale: 1 }]))
      .toEqual(["CONTINUE", "CONTINUE", "CONTINUE", "CONTINUE"]);
  });
});

describe("network guard rules", () => {
  const paths = allowedEmbeddingPaths("gemini-embedding-001");
  const base = "https://generativelanguage.googleapis.com/v1beta/models";

  it.each([
    [`${base}/gemini-embedding-001:batchEmbedContents`, "POST", true],
    [`${base}/gemini-embedding-001:embedContent`, "post", true],
    [`${base}/gemini-3.1-flash-lite:generateContent`, "POST", false],
    [`${base}/gemini-embedding-001:generateContent`, "POST", false],
    [`${base}/text-embedding-004:batchEmbedContents`, "POST", false],
    [`${base}/gemini-embedding-001:embedContent`, "GET", false],
    ["https://generativelanguage.googleapis.com.example.test/v1beta/models/gemini-embedding-001:embedContent", "POST", false],
    ["http://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent", "POST", false],
    ["https://generativelanguage.googleapis.com:8443/v1beta/models/gemini-embedding-001:embedContent", "POST", false],
    ["https://api.openai.com/v1/embeddings", "POST", false],
    ["https://jobs.example.test/posting/1", "GET", false],
  ])("%s %s allowed=%s", (url, method, allowed) => {
    expect(isAllowedRequest(new URL(url), method, paths)).toBe(allowed);
  });

  it("uses one exit code in the guard and the stop rules", () => {
    expect(GUARD_EXIT_CODE).toBe(NETWORK_BLOCKED_EXIT_CODE);
  });
});

// Variables the database driver reads: any of them could point the worker's connection somewhere else.
const LIBPQ = ["PGHOST", "PGHOSTADDR", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSWORD", "PGOPTIONS", "PGSSLMODE", "PGSERVICE", "PGSERVICEFILE", "PGPASSFILE", "PGAPPNAME"];

describe("worker settings", () => {
  const env = workerEnvironment({
    callerEnv: {
      Path: "x", SystemRoot: "y", NODE_OPTIONS: "--import evil", AI_EVALUATION_ENABLED: "true", OPENAI_API_KEY: "o",
      SEARCHAPI_API_KEY: "s", SEARCHAPI_LINKEDIN_ENABLED: "true", PIPELINE_TASK_WORKER_TASK_TYPES: "ENQUEUE_EXPLANATION",
      REQUIREMENTS_ENABLE_QUOTED: "true", WORKSPACE_KEY: "other", SCORING_POLICY: "other", GEMINI_API_KEY: "caller",
      ...Object.fromEntries(LIBPQ.map((name) => [name, "steering"])),
    },
    databaseUrl: "db", directDatabaseUrl: "direct", providerKey: "key", includeNormalize: false,
    deadLetterReportFile: "d.json", reconciliationReportFile: "r.json",
  });

  it("runs the rehearsal's stages only, embeddings only, with AI held", () => {
    expect(env.PIPELINE_TASK_WORKER_TASK_TYPES).toBe(
      "EXTRACT_DETERMINISTIC_REQUIREMENTS,APPLY_HARD_GATES,PUBLISH_EMBEDDING,ROUTE_LANE,MATCH_PROFILE_EVIDENCE,DECIDE_RECOMMENDATION");
    expect(taskTypesFor(true)[0]).toBe("NORMALIZE_OBSERVATION");
    expect(env).toMatchObject({
      AI_EVALUATION_ENABLED: "false", REQUIREMENTS_ENABLE_QUOTED: "false", WORKFLOW_KILL_SWITCH: "true",
      PIPELINE_TASK_WORKER_INCLUDE_QUOTED_REQUIREMENTS: "false", SEARCHAPI_LINKEDIN_ENABLED: "false",
    });
  });

  it("passes on only system variables of the caller", () => {
    expect(env.Path).toBe("x");
    for (const name of ["NODE_OPTIONS", "OPENAI_API_KEY", "SEARCHAPI_API_KEY", "WORKSPACE_KEY", "SCORING_POLICY", ...LIBPQ]) {
      expect(env, name).not.toHaveProperty(name);
    }
    expect(env.GEMINI_API_KEY).toBe("key");
  });

  it("clears steering variables of this process and puts them back", () => {
    const mine: NodeJS.ProcessEnv = { SCORING_POLICY: "x", DATABASE_URL: "d", PGHOST: "h", PATH: "p" };
    const restore = applyProcessSettings(mine);
    expect(mine.SCORING_POLICY).toBeUndefined();
    expect(mine.DATABASE_URL).toBeUndefined();
    expect(mine.PGHOST).toBeUndefined();
    expect(mine.PATH).toBe("p");
    expect(mine.EMBEDDING_PRIMARY_DIMENSIONS).toBe("768");
    restore();
    expect(mine).toEqual({ SCORING_POLICY: "x", DATABASE_URL: "d", PGHOST: "h", PATH: "p" });
  });

  it("removes connection strings, hosts, passwords and the key from worker output", () => {
    const redact = redactor(["postgres://someone:pass-word@db.example.invalid/x", "the-provider-key"]);
    const text = redact("at db.example.invalid with pass-word and the-provider-key, postgres://other:p@h/d");
    expect(text).toBe("at <hidden> with <hidden> and <hidden>, <url>");
  });
});
