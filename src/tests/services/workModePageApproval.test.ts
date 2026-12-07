import { afterEach, describe, expect, it, vi } from "vitest";

import {
  approvedPageReadHostsFromEnv,
  PAGE_READ_HOSTS_ENV,
} from "../../tasks/stageTaskWorker.js";
import { PAGE_HOSTS_ENV } from "../../app/productionRun/networkGuardRules.js";
import { isAllowedPageRead } from "../../app/productionRun/networkGuardRules.js";
import { enrichWorkModeIfNeeded, isPageReadApproved, PAGE_NOT_READ_EVIDENCE } from "../../services/workModeEnrichment.js";
import { seedableObservationsLine } from "../../app/productionRun/databaseReads.js";

// Deterministic: a recording pool and a stubbed fetch. No network.
const context = { workspaceId: "ws-test", workspaceKey: "default", userId: "u1", userKey: "k1", role: "OWNER" } as any;
const URL_ON_HOST = "https://boards.example.test/acme/jobs/1";

function recordingPool() {
  const writes: string[] = [];
  const pool: any = {
    query: vi.fn(async (sql: string) => {
      if (/^\s*(INSERT|UPDATE)/i.test(sql)) writes.push(sql);
      return { rows: [] };
    }),
  };
  return { pool, writes };
}

const job = (over: Record<string, unknown> = {}) => ({
  canonical_job_id: "job-1",
  job_version_id: "jv-1",
  canonical_url: URL_ON_HOST,
  workplace_type: "UNKNOWN",
  location: "London",
  description_text: "Build data services.",
  ...over,
});

function stubFetch(html = "<html><body>This role is fully remote.</body></html>") {
  const fetchSpy = vi.fn(async () => new Response(html, { status: 200, headers: { "content-type": "text/html" } }));
  vi.stubGlobal("fetch", fetchSpy);
  return fetchSpy;
}

afterEach(() => vi.unstubAllGlobals());

describe("work-mode page read needs the owner's approval of the host", () => {
  it("makes no request and stores nothing when no host is approved (the default)", async () => {
    const fetchSpy = stubFetch();
    const { pool, writes } = recordingPool();
    const result = await enrichWorkModeIfNeeded(pool, context, job());
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result).toMatchObject({ workplace_type: "UNKNOWN", status: "SKIPPED", evidence_quote: PAGE_NOT_READ_EVIDENCE, fetch_skipped: true });
    expect(writes).toEqual([]);
  });

  it("makes no request for a host that is not on the approved list", async () => {
    const fetchSpy = stubFetch();
    const { pool, writes } = recordingPool();
    const result = await enrichWorkModeIfNeeded(pool, context, job(), { pageReadHosts: ["other.example.test"] });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.workplace_type).toBe("UNKNOWN");
    expect(writes).toEqual([]);
  });

  it("does not leave a cached result that stops a later approved read", async () => {
    const fetchSpy = stubFetch();
    const { pool, writes } = recordingPool();
    await enrichWorkModeIfNeeded(pool, context, job());
    expect(writes).toEqual([]);
    const later = await enrichWorkModeIfNeeded(pool, context, job(), { pageReadHosts: ["boards.example.test"] });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(later).toMatchObject({ workplace_type: "REMOTE", source_type: "CANONICAL_PAGE", status: "ENRICHED" });
  });

  it("reads the page as before when the host is approved (case-insensitive)", async () => {
    const fetchSpy = stubFetch();
    const { pool } = recordingPool();
    const result = await enrichWorkModeIfNeeded(pool, context, job(), { pageReadHosts: ["Boards.Example.Test"] });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(result.workplace_type).toBe("REMOTE");
  });

  it("keeps the Singapore assumed-hybrid policy, without a request and without a cached row", async () => {
    const fetchSpy = stubFetch();
    const { pool, writes } = recordingPool();
    const result = await enrichWorkModeIfNeeded(pool, context, job({ location: "Singapore" }));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result).toMatchObject({ workplace_type: "ASSUMED_HYBRID", office_days_min: 3, attendance_basis: "OWNER_POLICY_DEFAULT_SG_UNKNOWN_WORK_MODE" });
    expect(writes).toEqual([]);
  });

  it("makes no request when there is no link, and still stores the unknown as before", async () => {
    const fetchSpy = stubFetch();
    const { pool, writes } = recordingPool();
    const result = await enrichWorkModeIfNeeded(pool, context, job({ canonical_url: null }));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.status).toBe("GENUINELY_UNKNOWN");
    expect(writes.length).toBe(1);
  });
});

describe("the enrichment's approval rule equals the network guard's", () => {
  it.each([
    "https://boards.example.test/a",
    "http://boards.example.test/a",
    "https://boards.example.test:8443/a",
    "https://user:pw@boards.example.test/a",
    "https://user@boards.example.test/a",
    "https://sub.boards.example.test/a",
    "https://other.example.test/a",
    "https://BOARDS.example.test/a",
  ])("%s", (link) => {
    const hosts = ["boards.example.test"];
    expect(isPageReadApproved(link, hosts)).toBe(isAllowedPageRead(new URL(link), "GET", new Set(hosts)));
  });
});

describe("worker settings", () => {
  it("reads the approved hosts from the run's variable, and none without it", () => {
    expect(PAGE_READ_HOSTS_ENV).toBe(PAGE_HOSTS_ENV);
    expect(approvedPageReadHostsFromEnv({})).toEqual([]);
    expect(approvedPageReadHostsFromEnv({ [PAGE_HOSTS_ENV]: "A.example.test, b.example.test" })).toEqual(["a.example.test", "b.example.test"]);
  });
});

describe("plan line for observations the run queues itself", () => {
  it("names the sources with --include-normalize and says they are left alone without it", () => {
    expect(seedableObservationsLine({ ASHBY: 2, GREENHOUSE: 3 }, true)).toBe("normalise seed will consider 5 (ASHBY=2, GREENHOUSE=3); at most 200 per pass, besides the open tasks above");
    expect(seedableObservationsLine({ ASHBY: 2 }, false)).toContain("left alone");
    expect(seedableObservationsLine({}, true)).toContain("will consider 0");
  });
});
