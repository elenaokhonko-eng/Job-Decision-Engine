import { describe, expect, it } from "vitest";

import { DRY_RUN_FIRST_LINE, formatPlan, parseArguments, parseMaxTasks } from "../../app/staleBlockedTaskClosure/run.js";
import { CLOSURE_REPAIR_ACTION, DryRunWriteEscapeError, classifyBlockedTask, classifyHost, guardDryRun, type ClosurePlan } from "../../tasks/blockedTaskClosure.js";
import { DESIGNED_COMPLETION_REPAIR_ACTION_PREFIXES } from "../../tasks/designedNoOps.js";
import type { BlockedTaskOnDecidedJobRow } from "../../tasks/integrityZeroChecks.js";

const row = (over: Partial<BlockedTaskOnDecidedJobRow> = {}): BlockedTaskOnDecidedJobRow => ({
  taskId: "t1", taskType: "ROUTE_LANE", waitsOn: "JOB_CONTENT", blockedOnEmpty: false, cutoffWait: false,
  canonicalJobId: "job-1", ownership: "VERSION", taskJobVersionId: "v-old", observationId: null,
  latestJobVersionId: "v-new", decisionNeedsMatch: false, processingState: "UNMATCHED", contentComplete: true, laneRoutingWaitingOnContent: false, ...over,
});

describe("host classification", () => {
  it("flags LinkedIn hosts, their subdomains and lnkd.in, and nothing that only looks like them", () => {
    for (const url of [
      "https://linkedin.com/jobs/view/1", "https://www.linkedin.com/jobs/view/1?x=1", "https://de.linkedin.com/jobs",
      "https://LinkedIn.com./jobs", "https://lnkd.in/abc", "http://uk.linkedin.com:8443/x",
    ]) {
      expect([url, classifyHost(url).linkedIn]).toEqual([url, true]);
    }
    for (const url of [
      "https://careers.example.test/jobs/1", "https://notlinkedin.com/x", "https://linkedin.com.evil.test/x",
      "https://evil.test/?u=https://www.linkedin.com/jobs/1", "https://www.linkedin.com@evil.test/x", "https://lnkd.in.evil.test/x",
    ]) {
      expect([url, classifyHost(url).linkedIn]).toEqual([url, false]);
    }
  });

  it("returns the host only: lower case, no trailing dot, no path, query, credentials or port", () => {
    expect(classifyHost("https://User:pw@Careers.Example.TEST.:8443/a/b?token=secret#frag")).toEqual({ host: "careers.example.test", linkedIn: false });
    expect(JSON.stringify(classifyHost("https://careers.example.test/a?token=secret"))).not.toContain("secret");
  });

  it("gives no host for a missing or unusable value, and still treats it as not LinkedIn", () => {
    for (const value of [null, undefined, "", "   ", "not a url", "/relative/path", "mailto:someone"]) {
      const info = classifyHost(value as string | null | undefined);
      expect(info.linkedIn).toBe(false);
      if (value !== "mailto:someone") expect(info.host).toBeNull();
    }
  });
});

describe("closure groups", () => {
  it("group 1: a stage task blocked on content for a version the job replaced", () => {
    expect(classifyBlockedTask([row()])).toEqual({ group: "REPLACED_VERSION" });
    expect(classifyBlockedTask([row({ taskType: "PUBLISH_EMBEDDING", waitsOn: "JOB_CONTENT" })])).toEqual({ group: "REPLACED_VERSION" });
    // The version must be known to belong to the job; a payload id that matched nothing is not enough.
    expect(classifyBlockedTask([row({ ownership: "JOB" })])).toEqual({ unclassified: "VERSION_NOT_A_VERSION_OF_THE_JOB" });
  });

  it("group 3: the current version of a job whose decision needs no match", () => {
    expect(classifyBlockedTask([row({ taskJobVersionId: "v-new" })])).toEqual({ group: "CONTENT_WAIT_ON_DECIDED_JOB" });
    expect(classifyBlockedTask([row({ taskJobVersionId: "v-new", decisionNeedsMatch: true })]))
      .toEqual({ unclassified: "CURRENT_VERSION_AND_DECISION_NEEDS_A_MATCH" });
    // Only UNMATCHED: the states the route and embedding seeds still work on are left blocked.
    for (const state of ["PREQUALIFIED", "ROUTING_DEFERRED", "NEEDS_VERIFICATION", "RAW_STAGED", "HARD_REJECTED", null]) {
      expect(classifyBlockedTask([row({ taskJobVersionId: "v-new", processingState: state })]))
        .toEqual({ unclassified: "CURRENT_VERSION_STATE_NOT_UNMATCHED" });
    }
  });

  it("group 2: a fetch task with no named wait, owned through its observation", () => {
    const fetch = row({ taskType: "FETCH_JOB_CONTENT", waitsOn: "UNKNOWN", blockedOnEmpty: true, ownership: "OBSERVATION", observationId: "o1", taskJobVersionId: null });
    expect(classifyBlockedTask([fetch])).toEqual({ group: "FETCH_NOT_NEEDED" });
    // Without complete content the task's failure protects the job from snippet-expiry archiving.
    expect(classifyBlockedTask([{ ...fetch, contentComplete: false }])).toEqual({ unclassified: "JOB_CONTENT_NOT_COMPLETE" });
    expect(classifyBlockedTask([{ ...fetch, blockedOnEmpty: false, waitsOn: "JOB_CONTENT" }]))
      .toEqual({ unclassified: "FETCH_TASK_WITH_A_NAMED_WAIT_OR_NO_OBSERVATION" });
    expect(classifyBlockedTask([{ ...fetch, observationId: null }]))
      .toEqual({ unclassified: "FETCH_TASK_WITH_A_NAMED_WAIT_OR_NO_OBSERVATION" });
  });

  it("group 4: any counted task of a MANUALLY_REMOVED job, whatever its type or wait", () => {
    const removed = { processingState: "MANUALLY_REMOVED" };
    // The 94 counted tasks of the incident: 44 ENQUEUE_EXPLANATION plus one each of three stage tasks per job, all BLOCKED_DEPENDENCY.
    expect(classifyBlockedTask([row({ ...removed, taskType: "ENQUEUE_EXPLANATION", waitsOn: "UNKNOWN", taskJobVersionId: null })]))
      .toEqual({ group: "JOB_MANUALLY_REMOVED" });
    for (const taskType of ["EXTRACT_DETERMINISTIC_REQUIREMENTS", "MATCH_PROFILE_EVIDENCE", "ROUTE_LANE", "DECIDE_RECOMMENDATION"]) {
      expect(classifyBlockedTask([row({ ...removed, taskType, waitsOn: "PROFILE_VERSION_ACTIVE" })])).toEqual({ group: "JOB_MANUALLY_REMOVED" });
    }
    // A current version, a replaced version and a decision that needs a match make no difference: the owner removed the job.
    expect(classifyBlockedTask([row({ ...removed, taskJobVersionId: "v-new", decisionNeedsMatch: true })])).toEqual({ group: "JOB_MANUALLY_REMOVED" });
    expect(classifyBlockedTask([row({ ...removed, ownership: "JOB", contentComplete: false })])).toEqual({ group: "JOB_MANUALLY_REMOVED" });
    // A fetch task goes to the group too, with or without an observation (it requests nothing when closed).
    expect(classifyBlockedTask([row({ ...removed, taskType: "FETCH_JOB_CONTENT", blockedOnEmpty: true, observationId: null })])).toEqual({ group: "JOB_MANUALLY_REMOVED" });
    // Other states keep their old verdicts, and a task that belongs to two jobs is still refused.
    expect(classifyBlockedTask([row({ processingState: "HARD_REJECTED", taskJobVersionId: "v-new" })])).toEqual({ unclassified: "CURRENT_VERSION_STATE_NOT_UNMATCHED" });
    expect(classifyBlockedTask([row(removed), row({ ...removed, canonicalJobId: "job-2" })])).toEqual({ unclassified: "BELONGS_TO_MORE_THAN_ONE_JOB" });
  });

  it("anything else is unclassified, never closed", () => {
    expect(classifyBlockedTask([row({ waitsOn: "PROFILE_VERSION_ACTIVE" })])).toEqual({ unclassified: "NOT_WAITING_FOR_JOB_CONTENT" });
    expect(classifyBlockedTask([row({ taskType: "ENQUEUE_EXPLANATION" })])).toEqual({ unclassified: "TASK_TYPE_NOT_COVERED" });
    expect(classifyBlockedTask([row({ taskJobVersionId: null })])).toEqual({ unclassified: "NO_JOB_VERSION_IN_PAYLOAD" });
    expect(classifyBlockedTask([row(), row({ canonicalJobId: "job-2" })])).toEqual({ unclassified: "BELONGS_TO_MORE_THAN_ONE_JOB" });
    expect(classifyBlockedTask([])).toEqual({ unclassified: "NO_ROW" });
  });

  it("the four reasons are designed completions and no other code is added by accident", () => {
    for (const code of ["SUPERSEDED_BY_REPLACED_VERSION", "FETCH_NOT_NEEDED_JOB_DECIDED", "CONTENT_WAIT_ON_DECIDED_JOB", "JOB_MANUALLY_REMOVED"]) {
      expect(DESIGNED_COMPLETION_REPAIR_ACTION_PREFIXES).toContain(code);
    }
    expect(CLOSURE_REPAIR_ACTION.JOB_MANUALLY_REMOVED).toBe("JOB_MANUALLY_REMOVED");
  });
});

describe("command arguments and report", () => {
  it("parses the options, refuses unknown, empty and repeated ones, and does not echo them", () => {
    expect(parseArguments(["--target", "replay", "--max-tasks=5", "--apply", "--confirm-workspace=abc"])).toMatchObject({
      target: "replay", maxTasks: "5", apply: true, confirmWorkspace: "abc", confirmProduction: false,
    });
    for (const bad of [["--nope"], ["--target="], ["--apply", "--apply"], ["postgres://user:pw@host/db"]]) {
      expect(() => parseArguments(bad)).toThrow(/An argument is not a known option, is empty or is given twice\./);
      try { parseArguments(bad); } catch (error) { expect(String((error as Error).message)).not.toContain("pw@host"); }
    }
    expect(parseMaxTasks(null)).toBe(100);
    expect(parseMaxTasks("7")).toBe(7);
    for (const bad of ["0", "-1", "1.5", "abc", "1000000"]) expect(() => parseMaxTasks(bad)).toThrow(/--max-tasks/);
  });

  it("prints short ids and the host only, flags a host that is not LinkedIn, and reports truncation", () => {
    const fullTask = "11111111-2222-3333-4444-555555555555";
    const fullJob = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const plan: ClosurePlan = {
      checkCount: 3,
      closableByGroup: { REPLACED_VERSION: 0, FETCH_NOT_NEEDED: 2, CONTENT_WAIT_ON_DECIDED_JOB: 0, JOB_MANUALLY_REMOVED: 0 },
      selected: [
        { taskId: fullTask, taskType: "FETCH_JOB_CONTENT", canonicalJobId: fullJob, group: "FETCH_NOT_NEEDED", repairAction: "FETCH_NOT_NEEDED_JOB_DECIDED", waitsOn: "NONE", jobVersionId: null, host: { host: "careers.example.test", linkedIn: false } },
      ],
      truncated: 1, maxTasks: 1, unclassified: [{ taskId: fullTask, taskType: "ROUTE_LANE", canonicalJobId: null, waitsOn: "X", reason: "NO_ROW" }], cutoffWaits: 0,
    };
    const text = formatPlan(plan).join("\n");
    expect(text).toContain("task=11111111 job=aaaaaaaa type=FETCH_JOB_CONTENT host=careers.example.test NOT-LINKEDIN");
    expect(text).toContain("WARNING: fetch tasks on a host that is not LinkedIn: careers.example.test");
    expect(text).toContain("TRUNCATED: 1 more closable task(s)");
    expect(text).not.toContain(fullTask);
    expect(text).not.toContain(fullJob);
  });

  it("the dry-run guard throws on any statement that could commit or leave the simulated transaction, and passes the engine's own", async () => {
    const seen: string[] = [];
    const guarded = guardDryRun({ query: async (sql: string) => ({ rows: [{ sql }] }) }, (text) => seen.push(text));
    for (const ok of ["SELECT 1", "SAVEPOINT blocked_closure_trial_1", "ROLLBACK TO SAVEPOINT blocked_closure_trial_1", "RELEASE SAVEPOINT blocked_closure_trial_1", "SET LOCAL lock_timeout = '5s'", "UPDATE pipeline_tasks SET status = 'COMPLETED'"]) {
      await expect(guarded.query(ok)).resolves.toBeDefined();
    }
    // Hidden behind comments, a second statement, a body or a call: an allow-list sees through them.
    for (const bad of ["/* x */ COMMIT", "-- x\nCOMMIT", "SELECT 1; COMMIT", "select 1;commit;", "DO $$ BEGIN COMMIT; END $$", "CALL p()", "COPY t FROM STDIN", "CREATE TABLE t (a int)", "ALTER TABLE t ADD b int", "DROP TABLE t", "GRANT ALL ON t TO u", "VACUUM", "LISTEN c", "NOTIFY c", "SET statement_timeout = 0", "/* a */ /* b */ ROLLBACK", "SELECT 1 -- c\n; COMMIT", "UPDATE t SET a = 1; BEGIN", "SELECT E'\\''; COMMIT; --'", "SELECT \"a'b\"; COMMIT; SELECT 'c'", "SELECT 1 AS a$$; COMMIT; SELECT 1 AS b$$", "SELECT $q$ x $q$", "SELECT 1 AS \u00e9$$; COMMIT; SELECT 1 AS \u00e9$$", "SELECT \u00f1$$; COMMIT; SELECT \u00f1$$", "SELECT \u00e9"]) {
      await expect(guarded.query(bad)).rejects.toBeInstanceOf(DryRunWriteEscapeError);
    }
    // A semicolon inside a string literal, a comment or a trailing one is not a second statement.
    for (const ok of ["SELECT 'a; COMMIT'", "SELECT 1 /* ; COMMIT */", "-- COMMIT\nSELECT 1", "SELECT 1;", "WITH x AS (SELECT 1) SELECT * FROM x", "(SELECT 1)", "ROLLBACK TO blocked_closure_trial_2", "SELECT $$ x; COMMIT $$", "SELECT 1 -- caf\u00e9\n", "SELECT 1 /* \u00f1 */", "SELECT 'caf\u00e9 \u00f1'", "SELECT 1 -- a \"quoted\" word\n", "SELECT 1 /* it's \"x\" */ FROM t", "SELECT * FROM t WHERE a = $1 AND b = ANY($2::uuid[])", "UPDATE t SET a = 'it''s; fine'"]) {
      await expect(guarded.query(ok)).resolves.toBeDefined();
    }
    for (const bad of ["COMMIT", " commit ", "BEGIN", "BEGIN TRANSACTION ISOLATION LEVEL SERIALIZABLE", "START TRANSACTION", "END", "ABORT", "ROLLBACK", "PREPARE TRANSACTION 'x'", "SET TRANSACTION READ WRITE", "SET SESSION statement_timeout = 0", "RESET ALL", "DISCARD ALL"]) {
      await expect(guarded.query(bad)).rejects.toBeInstanceOf(DryRunWriteEscapeError);
    }
    await expect(guarded.query({ text: "COMMIT" } as never)).rejects.toBeInstanceOf(DryRunWriteEscapeError);
    expect(() => (guarded as unknown as { connect: () => unknown }).connect()).toThrow(DryRunWriteEscapeError);
    expect(seen).toContain("COMMIT");
  });

  it("prints per group what would close and which checks it would raise, and the dry run's first line says it is simulated", () => {
    const plan: ClosurePlan = {
      checkCount: 3,
      closableByGroup: { REPLACED_VERSION: 1, FETCH_NOT_NEEDED: 0, CONTENT_WAIT_ON_DECIDED_JOB: 0, JOB_MANUALLY_REMOVED: 0 },
      selected: [],
      truncated: 0, maxTasks: 5, cutoffWaits: 0,
      unclassified: [{ taskId: "99999999-0000-0000-0000-000000000000", taskType: "ROUTE_LANE", canonicalJobId: null, waitsOn: "JOB_CONTENT", reason: "SEED_WOULD_REOPEN", detail: "seeds ROUTE_LANE would select its version again" }],
    };
    const text = formatPlan(plan, {
      REPLACED_VERSION: { wouldClose: 4, risen: [] },
      FETCH_NOT_NEEDED: { wouldClose: 0, risen: [] },
      CONTENT_WAIT_ON_DECIDED_JOB: { wouldClose: 2, risen: ["stage_result_older_than_rule_version", "ranking_integrity"] },
      JOB_MANUALLY_REMOVED: { wouldClose: 3, risen: [] },
    }).join("\n");
    expect(text).toContain("group REPLACED_VERSION reason=SUPERSEDED_BY_REPLACED_VERSION: would close 4, would cause risen checks: none");
    expect(text).toContain("would close 2, would cause risen checks: stage_result_older_than_rule_version, ranking_integrity");
    expect(text).toContain("group JOB_MANUALLY_REMOVED reason=JOB_MANUALLY_REMOVED: would close 3, would cause risen checks: none");
    expect(text).toContain("reason=SEED_WOULD_REOPEN (seeds ROUTE_LANE would select its version again)");
    expect(DRY_RUN_FIRST_LINE).toMatch(/^DRY RUN = SIMULATED APPLY: .*ALWAYS rolled back; nothing is written/);
  });
});
