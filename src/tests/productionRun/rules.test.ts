import { describe, expect, it } from "vitest";

import {
  allowedEmbeddingPaths,
  GUARD_EXIT_CODE,
  isAllowedPageRead,
  isAllowedRequest,
  PAGE_REQUESTS_PER_READ,
  PageHostListError,
  pageReadOutcome,
  pageLinkIssue,
  parsePageRequestCap,
  PROVIDER_HOST,
  validatePageHosts,
} from "../../app/productionRun/networkGuardRules.js";
import { ATTEMPTS_LEFT_NEEDED_FOR_A_STOP, attemptsLeft, attributeFailedRead, lowAttemptCounts, lowAttemptTaskLines, unapprovableLines, gateTaskLines, tasksTooLowForAStop, pageReadJobs, parsePageRequestEvents } from "../../app/productionRun/pageReadReport.js";
import { assertPageReadApproval } from "../../app/productionRun/arguments.js";
import { LINKEDIN_DOMAINS } from "../../platform/security/index.js";
import { redactor } from "../../app/productionRun/run.js";
import { applyProcessSettings, taskTypesFor, workerEnvironment } from "../../app/productionRun/settings.js";
import {
  NETWORK_BLOCKED_EXIT_CODE,
  NO_PROGRESS_YET,
  onlyWaitsLeft,
  passProgress,
  stopReasons,
  workerStopReasons,
  type PassProgress,
  type RescoreState,
} from "../../modules/decision/index.js";

const state = (over: Partial<RescoreState> = {}): RescoreState => ({
  deadLetterIds: [], processingError: 0, protectedRejected: [], protectedPassing: [], scored: [], withoutScoreRejected: [], zero: {},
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

  it("stops when a saved or rated-yes job leaves PASS and is not allowed; a newly rejected one is reported once", () => {
    expect(reasons({ protectedPassing: ["stays"] }, { protectedPassing: ["stays", "left", "allowed"] }, {}, ["allowed"]))
      .toEqual(["saved or rated-yes job(s) left PASS without approval: left"]);
    expect(reasons({ protectedPassing: ["stays"] }, { protectedPassing: ["stays", "left"] }, {}, ["left"])).toEqual([]);
    expect(reasons({ protectedPassing: [], protectedRejected: ["left"] }, { protectedPassing: ["left"] }))
      .toEqual(["saved or rated-yes job(s) newly rejected without approval: left"]);
    // A job that was not passing at the start is not a leaver.
    expect(reasons({ protectedPassing: [] }, { protectedPassing: [] })).toEqual([]);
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
    for (const name of ["NODE_OPTIONS", "OPENAI_API_KEY", "SEARCHAPI_API_KEY", "WORKSPACE_KEY", "SCORING_POLICY", ...LIBPQ.filter((name) => name !== "PGOPTIONS")]) {
      expect(env, name).not.toHaveProperty(name);
    }
    // PGOPTIONS is the run's own constant, never the caller's value.
    expect(env.PGOPTIONS).toBe("-c idle_in_transaction_session_timeout=120000 -c lock_timeout=20000");
    expect(env.GEMINI_API_KEY).toBe("key");
  });

  it("clears steering variables of this process and puts them back", () => {
    const mine: NodeJS.ProcessEnv = { SCORING_POLICY: "x", DATABASE_URL: "d", PGHOST: "h", PATH: "p" };
    const restore = applyProcessSettings(mine);
    expect(mine.SCORING_POLICY).toBeUndefined();
    expect(mine.DATABASE_URL).toBeUndefined();
    expect(mine.PGHOST).toBeUndefined();
    expect(mine.PGOPTIONS).toBe("-c idle_in_transaction_session_timeout=120000 -c lock_timeout=20000");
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

describe("page host rules of the network guard", () => {
  const hosts = new Set(validatePageHosts(["news.example.test", "Jobs.Example.Test"]));

  it("lowercases and de-duplicates a valid list", () => {
    expect(validatePageHosts([" News.Example.Test ", "news.example.test", "a-b.example.test"])).toEqual(["news.example.test", "a-b.example.test"]);
  });

  it.each([
    ["https://news.example.test/a/b?c=d", "GET", true],
    ["http://news.example.test/", "get", false],
    ["http://news.example.test/", "GET", false],
    ["https://jobs.example.test/", "GET", true],
    ["https://news.example.test:443/", "GET", true],
    ["https://evilnews.example.test/", "GET", false],
    ["https://news.example.test.example.org/", "GET", false],
    ["https://evil.news.example.test/", "GET", false],
    ["https://example.test/", "GET", false],
    ["https://news.example.test./", "GET", false],
    ["https://news.example.test@evil.example.test/", "GET", false],
    ["https://user:pass@news.example.test/", "GET", false],
    ["https://user@news.example.test/", "GET", false],
    ["https://news.example.test:8443/", "GET", false],
    ["http://news.example.test:8080/", "GET", false],
    ["https://news.example.test/", "POST", false],
    ["https://news.example.test/", "HEAD", false],
    ["ftp://news.example.test/", "GET", false],
    ["https://news.example.test.evil.test/", "GET", false],
  ])("%s %s allowed=%s", (url, method, allowed) => {
    expect(isAllowedPageRead(new URL(url), method, hosts)).toBe(allowed);
  });

  it("never lets a listed page host take the embedding provider's place", () => {
    expect(isAllowedRequest(new URL("https://news.example.test/v1beta/models/gemini-embedding-001:embedContent"), "POST",
      allowedEmbeddingPaths("gemini-embedding-001"))).toBe(false);
  });

  it.each([
    ["an empty list", []],
    ["an empty entry", [""]],
    ["linkedin.com", ["linkedin.com"]],
    ["www.linkedin.com", ["www.linkedin.com"]],
    ["a deep LinkedIn subdomain", ["a.b.linkedin.com"]],
    ["linkedin.cn", ["www.linkedin.cn"]],
    ["lnkd.in", ["lnkd.in"]],
    ["a lnkd.in subdomain", ["x.lnkd.in"]],
    ["the LinkedIn CDN", ["media.licdn.com"]],
    ["LinkedIn in capitals", ["WWW.LinkedIn.COM"]],
    ["LinkedIn with a trailing dot", ["www.linkedin.com."]],
    ["an IPv4 address", ["192.168.0.1"]],
    ["a public IPv4 address", ["8.8.8.8"]],
    ["an IPv6 address", ["[::1]"]],
    ["a bare IPv6 address", ["::1"]],
    ["localhost", ["localhost"]],
    ["a loopback address", ["127.0.0.1"]],
    ["a dotless name", ["intranet"]],
    ["the provider host", [PROVIDER_HOST]],
    ["a scheme", ["https://news.example.test"]],
    ["a port", ["news.example.test:8080"]],
    ["a path", ["news.example.test/jobs"]],
    ["a wildcard", ["*.example.test"]],
    ["a leading dot", [".example.test"]],
    ["a space", ["news example.test"]],
    ["credentials", ["user@news.example.test"]],
    ["a trailing dot", ["news.example.test."]],
    ["a valid host next to a bad one", ["news.example.test", "linkedin.com"]],
  ])("refuses %s in the list", (_label, list) => {
    expect(() => validatePageHosts(list)).toThrow(PageHostListError);
  });

  it("refuses every LinkedIn domain and subdomain of the one list of LinkedIn hosts, and names no entry", () => {
    for (const domain of LINKEDIN_DOMAINS) {
      for (const host of [domain, `www.${domain}`, `a.b.${domain}`, domain.toUpperCase()]) {
        expect(() => validatePageHosts([host]), host).toThrow(/LinkedIn/);
        try { validatePageHosts([host]); } catch (error) { expect((error as Error).message).not.toContain(domain); }
      }
    }
  });

  it("accepts a loopback host only when a test passes the explicit option", () => {
    expect(() => validatePageHosts(["127.0.0.1"])).toThrow();
    expect(validatePageHosts(["127.0.0.1", "localhost"], { allowLoopbackForTest: true })).toEqual(["127.0.0.1", "localhost"]);
    // The option does not open anything else.
    expect(() => validatePageHosts(["10.0.0.1"], { allowLoopbackForTest: true })).toThrow();
    expect(() => validatePageHosts(["www.linkedin.com"], { allowLoopbackForTest: true })).toThrow();
  });

  it("parses the request cap", () => {
    expect(parsePageRequestCap("30")).toBe(30);
    expect(PAGE_REQUESTS_PER_READ).toBe(6);
    for (const bad of ["", "0", "-1", "1.5", "abc", "007", "6001", "1e3", " 5"]) expect(() => parsePageRequestCap(bad), bad).toThrow(PageHostListError);
  });
});

describe("approval of page reads against the plan", () => {
  const counts = { "news.example.test": 2, "jobs.example.test": 1 };
  const refusal = (hosts: string[], expected: number, found: Record<string, number> = counts) => {
    try { assertPageReadApproval({ hosts, expected }, found); } catch (error) { return (error as Error).message; }
    return "accepted";
  };

  it("accepts exactly the planned count and hosts", () => {
    expect(refusal(["jobs.example.test", "news.example.test"], 3)).toBe("accepted");
  });

  it("refuses a count mismatch, naming counts and hosts only", () => {
    expect(refusal(["jobs.example.test", "news.example.test"], 2)).toBe(
      "--expect-page-reads=2 but 3 job(s) would ask for a posting page (hosts: news.example.test=2, jobs.example.test=1).");
    expect(refusal(["jobs.example.test"], 1, {})).toContain("0 job(s)");
  });

  it("refuses an extra host and a missing host", () => {
    expect(refusal(["jobs.example.test", "news.example.test", "more.example.test"], 3)).toContain("extra [more.example.test], missing [none]");
    expect(refusal(["news.example.test"], 3)).toContain("extra [none], missing [jobs.example.test]");
    expect(refusal(["other.example.test"], 3)).toContain("extra [other.example.test], missing [jobs.example.test, news.example.test]");
  });
});

describe("page read outcomes and the verdict per job", () => {
  it("describes a settled request without a path or message", () => {
    expect(pageReadOutcome({ status: 200 })).toBe("200");
    expect(pageReadOutcome({ status: 404 })).toBe("404");
    expect(pageReadOutcome({ status: 302 })).toBe("redirect 302");
    expect(pageReadOutcome({ error: new TypeError("https://x.test/private/path") })).toBe("error TypeError");
    expect(pageReadOutcome({ error: Object.assign(new Error("m"), { name: "bad name with /path" }) })).toBe("error Error");
    expect(pageReadOutcome({ error: "a string" })).toBe("error Error");
  });

  it("parses the guard's lines in order and ignores other lines", () => {
    expect(parsePageRequestEvents("noise\nPAGE READ host=a.example.test n=1 outcome=200\r\nPAGE READ host=b.example.test n=2 outcome=redirect 302\nPAGE READ host=b.example.test n=3 outcome=error TypeError\nPAGE READ host=c.example.test n=4\n"))
      .toEqual([
        { host: "a.example.test", n: 1, outcome: "200" },
        { host: "b.example.test", n: 2, outcome: "redirect 302" },
        { host: "b.example.test", n: 3, outcome: "error TypeError" },
      ]);
  });

  const job = (id: string, host: string, status: string | null, source: string | null = "CANONICAL_PAGE") =>
    ({ id, host, enrichment_status: status, enrichment_source_type: source, has_current_gate_result: true });
  const ev = (host: string, ...outcomes: string[]) => outcomes.map((outcome, i) => ({ host, n: i + 1, outcome }));
  const verdicts = (jobs: ReturnType<typeof job>[], events: ReturnType<typeof ev>) => Object.fromEntries(pageReadJobs(jobs, events).map((j) => [j.id, j.verdict]));

  it("read ok: a final 2xx with ENRICHED, or with GENUINELY_UNKNOWN (page read, no work mode found)", () => {
    expect(verdicts([job("a", "h1.example.test", "ENRICHED"), job("b", "h2.example.test", "GENUINELY_UNKNOWN")],
      [...ev("h1.example.test", "200"), ...ev("h2.example.test", "200")])).toEqual({ a: "read ok", b: "read ok" });
  });

  it("read failed, stored as unknown: a non-2xx, an error or an unfollowed redirect with an unknown or assumed row", () => {
    expect(verdicts([
      job("a", "h1.example.test", "GENUINELY_UNKNOWN"), job("b", "h2.example.test", "ASSUMED_HYBRID"),
      job("c", "h3.example.test", "GENUINELY_UNKNOWN"), job("d", "h4.example.test", "FAILED"),
    ], [...ev("h1.example.test", "404"), ...ev("h2.example.test", "error AbortError"), ...ev("h3.example.test", "redirect 302"), ...ev("h4.example.test", "500")]))
      .toEqual({ a: "read failed, stored as unknown", b: "read failed, stored as unknown", c: "read failed, stored as unknown", d: "read failed, stored as unknown" });
  });

  it("not read: no stored row, or no request seen for the host, or a row from another source", () => {
    expect(verdicts([job("a", "h1.example.test", null), job("b", "h2.example.test", "GENUINELY_UNKNOWN"), job("c", "h3.example.test", "ENRICHED", "STORED_DESCRIPTION")],
      ev("h3.example.test", "200"))).toEqual({ a: "not read", b: "not read", c: "not read" });
  });

  it("says so when two jobs share a host and the outcome cannot be assigned, instead of guessing", () => {
    const result = pageReadJobs([job("a", "h.example.test", "GENUINELY_UNKNOWN"), job("b", "h.example.test", "ENRICHED")], ev("h.example.test", "200", "404"));
    expect(result.map((j) => [j.id, j.verdict, j.attribution])).toEqual([
      ["a", "outcome not attributable", "ambiguous: 2 jobs share this host"],
      // A stored ENRICHED page row proves a read whatever the order of requests.
      ["b", "read ok", "ambiguous: 2 jobs share this host"],
    ]);
    expect(result[0]!.request_outcomes).toEqual(["200", "404"]);
  });
});

describe("gate tasks of the page-read jobs", () => {
  const task = (id: string, attempt_count: number, max_attempts = 8, job = "j1") => ({ canonical_job_id: job, task_id: id, status: "PENDING", attempt_count, max_attempts });

  it("needs 3 attempts left: the stop is one, the re-claim another, and a failure at max_attempts dead-letters", () => {
    expect(ATTEMPTS_LEFT_NEEDED_FOR_A_STOP).toBe(3);
    // c used before the run: stop = attempt c+1, re-claim = attempt c+2, whose failure is safe only when c+2 < max.
    for (const [used, max, refused] of [[0, 8, false], [5, 8, false], [6, 8, true], [7, 8, true], [8, 8, true], [0, 3, false], [1, 3, true], [0, 2, true], [0, 1, true]] as const) {
      expect(tasksTooLowForAStop([task("t", used, max)]).length > 0, `${used}/${max}`).toBe(refused);
      expect(attemptsLeft(task("t", used, max))).toBe(max - used);
    }
  });

  it("lists one line per job: its open task, or that the worker seeds one with a full budget", () => {
    expect(gateTaskLines(["j1", "j2", "j3"], [task("t1", 1), task("t3", 7, 8, "j3")])).toEqual([
      "  job j1: open gate task t1 status=PENDING attempt_count=1 waits=0 max_attempts=8 attempts left=7",
      "  job j2: no open task (the worker will seed one with a full budget)",
      "  job j3: open gate task t3 status=PENDING attempt_count=7 waits=0 max_attempts=8 attempts left=1 (fewer than 3: a stop could end in a dead letter)",
    ]);
  });
});

describe("failure attribution narrowed to the page-read jobs on the failing host", () => {
  const running = (id: string, job: string | null) => ({ task_id: id, canonical_job_id: job, attempt_count: 2, max_attempts: 8 });
  const scope = { jobIds: ["j1", "j2"], hostById: { j1: "a.example.test", j2: "b.example.test" }, host: "a.example.test" };

  it("names one task when exactly one RUNNING gate task is a page-read job on the host, and counts the others", () => {
    const result = attributeFailedRead([running("t1", "j1"), running("t2", "j2"), running("t3", "other"), running("t4", null)], scope);
    expect(result.attribution).toBe("one gate task of a page-read job on this host was RUNNING");
    expect(result.job_ids).toEqual(["j1"]);
    expect(result.tasks.map((t) => t.task_id)).toEqual(["t1"]);
    expect(result.other_running_gate_tasks_not_listed).toBe(3);
  });

  it("is ambiguous only when more than one remains, and says none when none does", () => {
    expect(attributeFailedRead([running("t1", "j1"), running("t2", "j1")], scope).attribution).toBe("ambiguous: 2 gate tasks of page-read jobs on this host were RUNNING");
    expect(attributeFailedRead([running("t2", "j2")], scope).attribution).toContain("no RUNNING gate task of a page-read job on this host found (1 other gate task(s) were RUNNING, not listed)");
  });
});

describe("a pickup that only waited for a dependency uses no attempt", () => {
  const task = (attempt_count: number, waited_attempts: number, max_attempts = 8) =>
    ({ task_id: "t", task_type: "MATCH_PROFILE_EVIDENCE", canonical_job_id: "j1", status: "PENDING", attempt_count, max_attempts, waited_attempts });

  it("counts attempts left without the waits, in the warning and in the refusal of the page-read gate tasks", () => {
    // The copy after step 11: 18 pickups of which 16 were waits leave 6 of 8, not -10.
    expect(attemptsLeft(task(18, 16))).toBe(6);
    expect(attemptsLeft(task(6, 0))).toBe(2);
    expect(attemptsLeft(task(6, 6))).toBe(8);
    expect(tasksTooLowForAStop([{ ...task(7, 5), canonical_job_id: "j1" }])).toEqual([]);
    expect(tasksTooLowForAStop([{ ...task(7, 1), canonical_job_id: "j1" }])).toHaveLength(1);
    expect(lowAttemptTaskLines([task(9, 3)])[1]).toBe("    MATCH_PROFILE_EVIDENCE task t job j1 status=PENDING attempt_count=9 waits=3 max_attempts=8 attempts left=2");
  });

  it("never counts more waits than pickups", () => {
    expect(attemptsLeft(task(2, 5))).toBe(8);
  });
});

describe("a run whose last passes only woke tasks that waited again", () => {
  const work = (over: Partial<{ claimed: number; completed: number; failed: number; deadLettered: number; blocked: number }> = {}) =>
    ({ claimed: 143, completed: 0, failed: 0, deadLettered: 0, blocked: 143, ...over });
  const unchanged = (n: number): PassProgress => ({ signature: "s", unchanged: n });
  const types = ["MATCH_PROFILE_EVIDENCE", "ROUTE_LANE"];

  it("is waiting only after two unchanged passes in which every claimed task waited again and nothing is pending", () => {
    expect(onlyWaitsLeft(unchanged(2), state(), work(), types)).toBe(true);
    expect(onlyWaitsLeft(unchanged(3), state(), work(), types)).toBe(true);
  });

  it("is not, after fewer unchanged passes, with work done, a failure, a dead letter, a task not waiting, or pending work", () => {
    expect(onlyWaitsLeft(unchanged(1), state(), work(), types)).toBe(false);
    expect(onlyWaitsLeft(unchanged(2), state(), work({ completed: 1, blocked: 142 }), types)).toBe(false);
    expect(onlyWaitsLeft(unchanged(2), state(), work({ failed: 1, blocked: 142 }), types)).toBe(false);
    expect(onlyWaitsLeft(unchanged(2), state(), work({ deadLettered: 1, blocked: 142 }), types)).toBe(false);
    expect(onlyWaitsLeft(unchanged(2), state(), work({ blocked: 142 }), types)).toBe(false);
    expect(onlyWaitsLeft(unchanged(2), state({ pending: { ROUTE_LANE: 1 } }), work(), types)).toBe(false);
    expect(onlyWaitsLeft(unchanged(2), state(), work({ claimed: 1, blocked: 1 }), types)).toBe(false);
    expect(onlyWaitsLeft(unchanged(2), state(), work({ claimed: Number.NaN, blocked: Number.NaN }), types)).toBe(false);
  });

  it("ignores pending work of stages outside the run", () => {
    expect(onlyWaitsLeft(unchanged(2), state({ pending: { NORMALIZE_OBSERVATION: 250 } }), work(), types)).toBe(true);
  });
});

describe("low-attempt tasks of the run's stages are warnings", () => {
  const task = (id: string, type: string, count: number, max: number) => ({ task_id: id, task_type: type, canonical_job_id: "j1", status: "RUNNING", attempt_count: count, max_attempts: max });

  it("counts by stage and lists each task with its attempts left", () => {
    const tasks = [task("t1", "PUBLISH_EMBEDDING", 1, 3), task("t2", "ROUTE_LANE", 2, 3), task("t3", "PUBLISH_EMBEDDING", 2, 3)];
    expect(lowAttemptCounts(tasks)).toEqual({ PUBLISH_EMBEDDING: 2, ROUTE_LANE: 1 });
    const lines = lowAttemptTaskLines(tasks);
    expect(lines[0]).toContain("WARNING");
    expect(lines[0]).toContain("PUBLISH_EMBEDDING=2, ROUTE_LANE=1");
    expect(lines[0]).not.toContain("refused while");
    expect(lines[1]).toBe("    PUBLISH_EMBEDDING task t1 job j1 status=RUNNING attempt_count=1 waits=0 max_attempts=3 attempts left=2");
    expect(lowAttemptTaskLines([])).toEqual(["  other open tasks of the run's stages with fewer than 3 attempts left: none"]);
  });
});

describe("links that --allow-page-hosts cannot approve", () => {
  it.each([
    ["https://jobs.example.test/p/1", null],
    ["http://jobs.example.test/p/1", "http (not https)"],
    ["https://jobs.example.test:8443/p", "port"],
    ["https://user:pw@jobs.example.test/p", "credentials"],
    ["https://jobs.example.test./p", "trailing dot"],
    ["https://203.0.113.9/p", "IP address"],
    ["https://[2001:db8::1]/p", "IP address"],
    ["https://localhost/p", "not a plain host name"],
    ["not a url", "not a URL"],
  ])("%s -> %s", (link, issue) => {
    expect(pageLinkIssue(link)).toBe(issue);
  });

  it("lists ids and reasons only, with a count by reason", () => {
    expect(unapprovableLines({})).toEqual([]);
    const lines = unapprovableLines({ a: "port", b: "port", c: "IP address" });
    expect(lines[0]).toContain("not approvable: 3 job(s)");
    expect(lines[0]).toContain("port=2, IP address=1");
    expect(lines.slice(1)).toEqual(["    job a: port", "    job b: port", "    job c: IP address"]);
  });
});
