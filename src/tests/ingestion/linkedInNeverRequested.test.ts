import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { verifyUrlLive } from "../../db/db.js";
import { GreenhouseAdapter } from "../../ingestion/adapters/greenhouseAdapter.js";
import { fetchJobContent, type PostingFetcherDependencies } from "../../ingestion/jobContentFetcher.js";
import {
  fetchRefusingLinkedIn,
  isLinkedInUrl,
  LINKEDIN_LINK_SQL_PATTERN,
  LinkedInRequestRefusedError,
} from "../../platform/security/index.js";
import { fetchGreenhouseJobs } from "../../services/adapters/greenhouse.js";
import { fetchStartupJobs } from "../../services/adapters/startupjobs.js";
import { fetchCanonicalWorkMode } from "../../services/workModeEnrichment.js";
import { fetchAshbyJobs } from "../../services/adapters/ashby.js";
import { fetchHimalayasJobs } from "../../services/adapters/himalayas.js";
import { fetchLeverJobs } from "../../services/adapters/lever.js";

// No automated request goes to LinkedIn. Every transport here is a stub that records what it was asked for.
const LINKEDIN_LINKS = [
  "https://www.linkedin.com/jobs/view/4900000001",
  "https://sg.linkedin.com/comm/jobs/view/4900000002?trk=alert",
  "http://linkedin.com./jobs/view/4900000003",
  "https://LinkedIn.CN/jobs/view/4900000004",
  "https://lnkd.in/synthetic",
  "https://media.licdn.com/synthetic.png",
];
const OTHER_LINKS = [
  "https://notlinkedin.com/jobs/1",
  "https://linkedin.com.example.test/jobs/1",
  "https://example.test/linkedin.com/jobs/1",
];
const EXPECTED = { title: "Synthetic Data Architect", companyName: "Example Analytics" };
const INTO_LINKEDIN = "https://www.linkedin.com/jobs/view/4900000009";

function postingTransport(redirectTo: string | null): { deps: PostingFetcherDependencies; requested: string[] } {
  const requested: string[] = [];
  return {
    requested,
    deps: {
      resolveAddresses: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchOnce: async (url) => {
        requested.push(url.toString());
        return {
          url: url.toString(),
          status: redirectTo ? 302 : 200,
          headers: (redirectTo ? { location: redirectTo } : { "content-type": "text/html" }) as Record<string, string>,
          body: Buffer.from(""),
        };
      },
    },
  };
}

/**
 * Global fetch that redirects the first request to `redirectTo` and answers 200 afterwards. Like `fetch`, it follows
 * the redirect itself (recording the target) unless asked not to, so a reader on plain `fetch` fails these tests.
 */
function stubFetch(redirectTo: string | null, status = 302): { requested: string[]; inits: RequestInit[] } {
  const requested: string[] = [];
  const inits: RequestInit[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init: RequestInit = {}) => {
    requested.push(String(input));
    inits.push(init);
    if (requested.length === 1 && redirectTo) {
      if (init.redirect === "manual" || init.redirect === "error") {
        return new Response(null, { status, headers: { location: redirectTo } });
      }
      requested.push(new URL(redirectTo, String(input)).toString());
    }
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }));
  return { requested, inits };
}

afterEach(() => vi.unstubAllGlobals());

describe("the LinkedIn host rule", () => {
  it("covers LinkedIn's hosts and nothing that merely names them", () => {
    for (const link of LINKEDIN_LINKS) expect(isLinkedInUrl(link), link).toBe(true);
    for (const link of [...OTHER_LINKS, "not a url"]) expect(isLinkedInUrl(link), link).toBe(false);
  });

  it("the view of migration 129 holds the same SQL pattern", () => {
    const migration = readFileSync(path.resolve(process.cwd(), "migrations/129_job_recheck_link_view.sql"), "utf8");
    expect(migration).toContain(`chosen.link ~* '${LINKEDIN_LINK_SQL_PATTERN}'`);
  });
});

describe("posting fetch", () => {
  it.each([
    ...LINKEDIN_LINKS,
    "https://www.google.com/url?q=https%3A%2F%2Fwww.linkedin.com%2Fjobs%2Fview%2F1",
  ])("never requests %s", async (link) => {
    const { deps, requested } = postingTransport(null);
    expect(await fetchJobContent(link, EXPECTED, deps)).toEqual({ kind: "BLOCKED", reason: "LINKEDIN_NOT_REQUESTED" });
    expect(requested).toEqual([]);
  });

  it.each([
    "https://careers.example.test/jobs/1",
    "https://boards.greenhouse.io/exampleanalytics/jobs/101",
    "https://jobs.ashbyhq.com/exampleanalytics/6d2a3c51-0000-4000-8000-000000000001",
    "https://jobs.lever.co/exampleanalytics/6d2a3c51-0000-4000-8000-000000000001",
  ])("does not follow a redirect from %s into LinkedIn", async (link) => {
    for (const target of [INTO_LINKEDIN, "https://lnkd.in/synthetic"]) {
      const { deps, requested } = postingTransport(target);
      expect(await fetchJobContent(link, EXPECTED, deps)).toEqual({ kind: "BLOCKED", reason: "LINKEDIN_NOT_REQUESTED" });
      expect(requested).toHaveLength(1);
      expect(requested.some((url) => isLinkedInUrl(url))).toBe(false);
    }
  });
});

describe("work-mode page read (the gate)", () => {
  it.each(LINKEDIN_LINKS)("never requests %s", async (link) => {
    const { requested } = stubFetch(null);
    expect((await fetchCanonicalWorkMode(link)).status).toBe("SKIPPED");
    expect(requested).toEqual([]);
  });

  it("does not follow a redirect into LinkedIn, and does not call it a failed read", async () => {
    const { requested } = stubFetch(INTO_LINKEDIN);
    const result = await fetchCanonicalWorkMode("https://careers.example.test/jobs/1");
    expect(result).toMatchObject({ status: "SKIPPED", workplace_type: "UNKNOWN", evidence_quote: null });
    expect(requested).toEqual(["https://careers.example.test/jobs/1"]);
  });
});

describe("fetchRefusingLinkedIn", () => {
  it("refuses before the first request and before a redirect hop", async () => {
    const direct = stubFetch(null);
    await expect(fetchRefusingLinkedIn(INTO_LINKEDIN)).rejects.toBeInstanceOf(LinkedInRequestRefusedError);
    expect(direct.requested).toEqual([]);
    const hop = stubFetch("//www.linkedin.com/jobs/view/1");
    await expect(fetchRefusingLinkedIn("https://short.example.test/a")).rejects.toBeInstanceOf(LinkedInRequestRefusedError);
    expect(hop.requested).toEqual(["https://short.example.test/a"]);
    expect(hop.inits[0]!.redirect).toBe("manual");
  });

  it("follows other redirects, dropping credentials across origins and turning a redirected POST into a GET", async () => {
    const { requested, inits } = stubFetch("https://other.example.test/b");
    const response = await fetchRefusingLinkedIn("https://first.example.test/a", {
      method: "POST", body: "x", headers: { authorization: "Bearer synthetic", accept: "application/json" },
    });
    expect(response.status).toBe(200);
    expect(requested).toEqual(["https://first.example.test/a", "https://other.example.test/b"]);
    expect(inits[1]!.method).toBe("GET");
    expect(inits[1]!.body).toBeUndefined();
    expect(new Headers(inits[1]!.headers).get("authorization")).toBeNull();
    expect(new Headers(inits[1]!.headers).get("accept")).toBe("application/json");
  });

  it("fails a redirect where fetch would: redirect error, or a hop that is not HTTP(S)", async () => {
    for (const [target, init] of [["https://b.example.test/", { redirect: "error" }], ["data:text/plain,synthetic", {}]] as const) {
      const { requested } = stubFetch(target);
      await expect(fetchRefusingLinkedIn("https://a.example.test/", init)).rejects.toBeInstanceOf(TypeError);
      expect(requested).toHaveLength(1);
    }
  });

  it("gives a caller that asked for manual redirects the redirect itself, and stops after five hops", async () => {
    stubFetch(INTO_LINKEDIN);
    expect((await fetchRefusingLinkedIn("https://a.example.test/", { redirect: "manual" })).status).toBe(302);
    const loop = vi.fn(async () => new Response(null, { status: 302, headers: { location: "/again" } }));
    vi.stubGlobal("fetch", loop);
    await expect(fetchRefusingLinkedIn("https://a.example.test/")).rejects.toThrow("five-redirect");
    expect(loop).toHaveBeenCalledTimes(6);
  });
});

describe("source adapters and legacy readers", () => {
  it("a board adapter does not follow a redirect into LinkedIn and says so", async () => {
    const { requested } = stubFetch(INTO_LINKEDIN);
    const adapter = new GreenhouseAdapter("exampleanalytics");
    const result = await adapter.fetchJobs();
    expect(result.success).toBe(false);
    expect(adapter.linkedInRequestRefused).toBe(true);
    expect(requested).toHaveLength(1);
  });

  it.each([
    ["Ashby", () => fetchAshbyJobs("Example Analytics", "exampleanalytics")],
    ["Greenhouse", () => fetchGreenhouseJobs("Example Analytics", "exampleanalytics")],
    ["Himalayas", () => fetchHimalayasJobs()],
    ["Lever", () => fetchLeverJobs("Example Analytics", "exampleanalytics")],
  ])("the legacy %s adapter does not follow a redirect into LinkedIn", async (_name, read) => {
    const { requested } = stubFetch(INTO_LINKEDIN);
    await expect(read()).rejects.toBeInstanceOf(LinkedInRequestRefusedError);
    expect(requested).toHaveLength(1);
    expect(requested.some((url) => isLinkedInUrl(url))).toBe(false);
  });

  it("the legacy startup.jobs adapter does not follow a redirect into LinkedIn", async () => {
    const { requested } = stubFetch(INTO_LINKEDIN);
    expect(await fetchStartupJobs()).toEqual([]);
    expect(requested).toHaveLength(1);
    expect(requested.some((url) => isLinkedInUrl(url))).toBe(false);
  });

  // The two ingest scripts connect to a database when run, so their request line is checked as written.
  it.each([
    "src/services/adapters/ashby.ts",
    "src/services/adapters/greenhouse.ts",
    "src/services/adapters/himalayas.ts",
    "src/services/adapters/lever.ts",
    "src/services/adapters/startupjobs.ts",
    "scripts/ingest_65labs.ts",
    "scripts/ingest_ashbyhq.ts",
    "src/services/workModeEnrichment.ts",
    "src/ingestion/adapters/baseAdapter.ts",
    "src/db/db.ts",
  ])("%s reads outside links only through the guarded fetch", (file) => {
    const source = readFileSync(path.resolve(process.cwd(), file), "utf8");
    expect(source).toContain("fetchRefusingLinkedIn(");
    expect(source).not.toMatch(/(?<![\w.])fetch\(/);
  });

  it("the legacy URL check never requests LinkedIn, directly or by redirect", async () => {
    const direct = stubFetch(null);
    expect(await verifyUrlLive(INTO_LINKEDIN)).toBe(true);
    expect(direct.requested).toEqual([]);
    const hop = stubFetch(INTO_LINKEDIN);
    expect(await verifyUrlLive("https://www.efinancialcareers.sg/jobs-synthetic")).toBe(true);
    expect(hop.requested).toEqual(["https://www.efinancialcareers.sg/jobs-synthetic"]);
    expect(hop.inits[0]!.redirect).toBe("manual");
  });

  it.each(["scripts/cleanup_expired_jobs.ts", "scripts/sync_linkedin_saved.ts"])("%s refuses to run", (script) => {
    const source = readFileSync(path.resolve(process.cwd(), script), "utf8");
    expect(source).not.toMatch(/^import /m);
    const run = spawnSync(process.execPath, ["--import", "tsx", script], { encoding: "utf8", timeout: 60_000 });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("Refused: no automated request goes to LinkedIn.");
  }, 90_000);
});
