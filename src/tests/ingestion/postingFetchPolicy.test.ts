import { beforeEach, describe, expect, it } from "vitest";

import {
  FetchHostBreaker,
  PostingHostStoppedError,
  fetchJobContent,
  fetchSafe,
  reserveHostRequestSlot,
  resetProcessHostBreakerForTests,
  stoppedPostingHosts,
  type ExpectedPostingIdentity,
  type PostingFetcherDependencies,
  type SafeHttpResponse,
} from "../../ingestion/jobContentFetcher.js";
import { createEmployerBoardFallback, InMemoryEmployerBoardResolutionCache } from "../../ingestion/employerBoardLookup.js";
import { blockedLinkReason } from "../../ingestion/availabilityCheckLinks.js";
import {
  EMAIL_TRACKING_DOMAINS,
  EMAIL_TRACKING_LINK_SQL_PATTERN,
  isEmailTrackingHostname,
  isEmailTrackingUrl,
  refuseEmailTrackingRequest,
} from "../../platform/security/index.js";

// Deterministic, no network: every transport is a stub that records what it was asked for. Hosts and postings are invented.
const NOW = new Date("2026-12-10T06:00:00.000Z");
const EXPECTED: ExpectedPostingIdentity = { title: "Synthetic Data Architect", companyName: "Example Analytics" };
const EMPLOYER_URL = "https://careers.example.test/jobs/1001";
const OTHER_URL = "https://jobs.other-example.test/jobs/2002";

type Reply = { status: number; headers?: Record<string, string>; body?: string };

function transport(route: (url: URL) => Reply, extra: Partial<PostingFetcherDependencies> = {}) {
  const requested: string[] = [];
  const deps: PostingFetcherDependencies = {
    resolveAddresses: async () => [{ address: "93.184.216.34", family: 4 }],
    now: () => NOW,
    hostBreaker: new FetchHostBreaker(),
    fetchOnce: async (url): Promise<SafeHttpResponse> => {
      requested.push(url.toString());
      const reply = route(url);
      return {
        url: url.toString(),
        status: reply.status,
        headers: reply.headers ?? { "content-type": "text/html" },
        body: Buffer.from(reply.body ?? "", "utf8"),
      };
    },
    ...extra,
  };
  return { deps, requested };
}

beforeEach(() => resetProcessHostBreakerForTests());

const hostnameOf = (url: string): string => new URL(url).hostname;

describe("email click-tracking links are never requested", () => {
  const TRACKING_URLS = [
    "https://0123abcd.r.ap-southeast-1.awstrack.me/L0/https:%2F%2Fcareers.example.test%2Fjobs%2F1001/1/abc/def",
    "https://awstrack.me/L0/synthetic",
    "https://ct.sendgrid.net/ls/click?upn=synthetic",
    "https://u123.ct.sendgrid.net/ls/click?upn=synthetic",
    "https://click.synthetic.list-manage.com/track/click?u=1&id=2",
    "https://mandrillapp.com/track/click/1/careers.example.test?p=synthetic",
    "https://click.sparkpostmail.com/f/a/synthetic",
    "https://links.mailgun.org/c/synthetic",
    "https://synthetic.hubspotlinks.com/Ctc/synthetic",
    "https://abc.mjt.lu/lnk/synthetic",
    "https://AWSTRACK.ME./L0/synthetic",
  ];

  it.each(TRACKING_URLS)("refuses %s on the first hop without a request", async (url) => {
    const { deps, requested } = transport(() => ({ status: 200 }));
    const result = await fetchJobContent(url, EXPECTED, deps);
    expect(result).toEqual({ kind: "BLOCKED", reason: "TRACKING_LINK_NOT_REQUESTED" });
    expect(requested).toEqual([]);
  });

  it.each(TRACKING_URLS)("refuses %s as a redirect hop, after the employer page only", async (target) => {
    const { deps, requested } = transport((url) => (url.hostname === "careers.example.test"
      ? { status: 302, headers: { location: target } }
      : { status: 200 }));
    const result = await fetchJobContent(EMPLOYER_URL, EXPECTED, deps);
    expect(result).toEqual({ kind: "BLOCKED", reason: "TRACKING_LINK_NOT_REQUESTED" });
    expect(requested).toEqual([EMPLOYER_URL]);
  });

  it("is not an UNSAFE_REDIRECT, a retryable failure or a rejection: it names its own reason", async () => {
    const { deps } = transport(() => ({ status: 200 }));
    const result = await fetchJobContent(TRACKING_URLS[0] ?? "", EXPECTED, deps);
    expect(result.kind).toBe("BLOCKED");
    expect(result).not.toMatchObject({ reason: "UNSAFE_REDIRECT" });
  });

  it("does not unwrap a tracking link by decoding its query string", async () => {
    const wrapped = "https://abc.r.ap-southeast-1.awstrack.me/L0/" + encodeURIComponent(EMPLOYER_URL) + "?url=" + encodeURIComponent(EMPLOYER_URL);
    const { deps, requested } = transport(() => ({ status: 200 }));
    expect(await fetchJobContent(wrapped, EXPECTED, deps)).toMatchObject({ reason: "TRACKING_LINK_NOT_REQUESTED" });
    expect(requested).toEqual([]);
  });

  it("does not refuse look-alike or ordinary employer hosts", () => {
    for (const url of [
      "https://notawstrack.me/jobs/1",
      "https://awstrack.me.example.test/jobs/1",
      "https://example.test/awstrack.me/jobs/1",
      "https://careers.example.test/jobs/1",
      "https://job-boards.greenhouse.io/exampleanalytics/jobs/1",
      "https://www.mycareersfuture.gov.sg/job/synthetic",
      "https://list-manage.com.example.test/x",
    ]) {
      expect(isEmailTrackingUrl(url), url).toBe(false);
    }
    expect(isEmailTrackingHostname("a.b.awstrack.me")).toBe(true);
    expect(isEmailTrackingUrl("not a url")).toBe(false);
    expect(() => refuseEmailTrackingRequest("https://x.awstrack.me/")).toThrow(/never requested/);
    expect(EMAIL_TRACKING_DOMAINS).toContain("awstrack.me");
  });

  it("keeps refusing LinkedIn, on the first hop and as a redirect", async () => {
    const first = transport(() => ({ status: 200 }));
    expect(await fetchJobContent("https://www.linkedin.com/jobs/view/4900000001", EXPECTED, first.deps))
      .toEqual({ kind: "BLOCKED", reason: "LINKEDIN_NOT_REQUESTED" });
    expect(first.requested).toEqual([]);
    const hop = transport((url) => (url.hostname === "careers.example.test"
      ? { status: 302, headers: { location: "https://www.linkedin.com/jobs/view/4900000002" } }
      : { status: 200 }));
    expect(await fetchJobContent(EMPLOYER_URL, EXPECTED, hop.deps)).toEqual({ kind: "BLOCKED", reason: "LINKEDIN_NOT_REQUESTED" });
    expect(hop.requested).toEqual([EMPLOYER_URL]);
  });

  it("still decodes google.com/url and Outlook safelinks locally, never requesting the wrapper", async () => {
    for (const wrapper of [
      "https://www.google.com/url?q=" + encodeURIComponent(EMPLOYER_URL) + "&sa=D",
      "https://safelinks.protection.outlook.com/?url=" + encodeURIComponent(EMPLOYER_URL) + "&data=synthetic",
    ]) {
      const { deps, requested } = transport(() => ({ status: 404 }));
      await fetchJobContent(wrapper, EXPECTED, deps);
      expect(requested).toEqual([EMPLOYER_URL]);
    }
  });

  it("checks a decoded target like any URL: a wrapper around a tracking or LinkedIn link is refused", async () => {
    const around = (target: string) => "https://www.google.com/url?q=" + encodeURIComponent(target);
    const tracked = transport(() => ({ status: 200 }));
    expect(await fetchJobContent(around("https://x.r.ap-southeast-1.awstrack.me/L0/synthetic"), EXPECTED, tracked.deps))
      .toEqual({ kind: "BLOCKED", reason: "TRACKING_LINK_NOT_REQUESTED" });
    const linked = transport(() => ({ status: 200 }));
    expect(await fetchJobContent(around("https://www.linkedin.com/jobs/view/4900000003"), EXPECTED, linked.deps))
      .toEqual({ kind: "BLOCKED", reason: "LINKEDIN_NOT_REQUESTED" });
    expect([...tracked.requested, ...linked.requested]).toEqual([]);
  });
});

describe("link rule for availability reads", () => {
  it("names tracking links, bare, wrapped or carried, as never read", () => {
    for (const link of [
      "https://0123abcd.r.ap-southeast-1.awstrack.me/L0/synthetic",
      "https://www.google.com/url?q=" + encodeURIComponent("https://click.synthetic.list-manage.com/track/click?u=1"),
      "https://careers.example.test/redirect?u=" + encodeURIComponent("https://awstrack.me/L0/x"),
    ]) {
      expect(blockedLinkReason(link, []), link).toBe("TRACKING_LINK");
    }
    expect(blockedLinkReason(EMPLOYER_URL, [])).toBeNull();
    expect(blockedLinkReason("https://www.linkedin.com/jobs/view/1", [])).toBe("LINKEDIN_LINK");
  });

  it("refuses the added ESP hosts on label boundaries only", () => {
    for (const host of ["a.klclick.com", "klclick3.com", "x.pstmrk.it", "cmail7.com", "a.cmail20.com", "email.amazonses.com", "x.activehosted.com"]) {
      expect(isEmailTrackingHostname(host), host).toBe(true);
    }
    for (const host of ["notklclick.com", "cmail21.com", "pstmrk.it.example.test", "amazonses.com.example.test"]) {
      expect(isEmailTrackingHostname(host), host).toBe(false);
    }
  });

  it("builds a SQL pattern that names each listed host and no look-alike", () => {
    const pattern = new RegExp(EMAIL_TRACKING_LINK_SQL_PATTERN.replaceAll("[[:space:]]", String.raw`\s`).replaceAll("[.]", String.raw`\.`), "i");
    expect(pattern.test("https://0123abcd.r.ap-southeast-1.awstrack.me/L0/x")).toBe(true);
    expect(pattern.test("https://awstrack.me")).toBe(true);
    expect(pattern.test("https://cmail7.com/x")).toBe(true);
    expect(pattern.test("https://notawstrack.me/x")).toBe(false);
    expect(pattern.test("https://careers.example.test/awstrack.me/x")).toBe(true); // a carried path segment is a carried link
    expect(pattern.test("https://www.google.com/url?q=https%3A%2F%2Fx.awstrack.me%2FL0%2Fy")).toBe(true);
    expect(pattern.test("https://careers.example.test/jobs/awstrack.mex/1")).toBe(false);
    expect(EMAIL_TRACKING_LINK_SQL_PATTERN).not.toContain("'");
  });
});

describe("a lane waiting for a host slot does not send after another lane was refused", () => {
  it("re-checks the breaker after the wait", async () => {
    const { deps, requested } = transport(() => ({ status: 429 }));
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const waiting = fetchSafe("https://careers.example.test/jobs/2", { ...deps, beforeRequest: async () => gate }, NOW);
    const outcome = waiting.then(() => "sent", (error: unknown) => error);
    // Another lane reads the same host first and is rate limited.
    await fetchSafe("https://careers.example.test/jobs/1", deps, NOW);
    release();
    expect(await outcome).toBeInstanceOf(PostingHostStoppedError);
    expect(requested).toEqual(["https://careers.example.test/jobs/1"]);
  });
});

describe("per-host pacing", () => {
  it("keeps MyCareersFuture and its subdomains at least 3 seconds apart, and other hosts 1 second", () => {
    const slots = new Map<string, number>();
    expect([0, 0, 0].map(() => reserveHostRequestSlot("www.mycareersfuture.gov.sg", 1_000, slots))).toEqual([0, 3_000, 6_000]);
    // A subdomain shares the site's slot.
    expect(reserveHostRequestSlot("api.mycareersfuture.gov.sg", 1_000, slots)).toBe(9_000);
    expect(reserveHostRequestSlot("MYCAREERSFUTURE.GOV.SG.", 1_000, slots)).toBe(12_000);
    // Later in time the wait shrinks by the time passed.
    expect(reserveHostRequestSlot("www.mycareersfuture.gov.sg", 14_000, slots)).toBe(2_000);
    // Other hosts keep 1 second and do not share the site's slot.
    expect([0, 0, 0].map(() => reserveHostRequestSlot("careers.example.test", 1_000, slots))).toEqual([0, 1_000, 2_000]);
    expect(reserveHostRequestSlot("jobs.other-example.test", 1_000, slots)).toBe(0);
  });

  it("shares the slots between all callers in a process (the worker's lanes)", () => {
    const now = 4_000_000_000_000;
    const lanes = [0, 1, 2].map(() => reserveHostRequestSlot("www.mycareersfuture.gov.sg", now));
    expect(lanes).toEqual([0, 3_000, 6_000]);
  });
});

describe("a host that refuses or rate limits is not asked again in the run", () => {
  function twoHosts(replyForA: Reply) {
    return transport((url) => (url.hostname === "careers.example.test" ? replyForA : { status: 200, body: "ok" }));
  }

  it.each([
    ["HTTP 429", { status: 429, headers: { "retry-after": "120", "content-type": "text/html" } }],
    ["HTTP 403", { status: 403, body: "<html>Please verify you are human (captcha)</html>" }],
    ["HTTP 403", { status: 403, body: "<html>Forbidden</html>" }],
    ["Retry-After", { status: 503, headers: { "retry-after": "30", "content-type": "text/html" } }],
  ] as Array<[string, Reply]>)("stops the host after %s while another host continues", async (cause, reply) => {
    const { deps, requested } = twoHosts(reply);
    const breaker = deps.hostBreaker as FetchHostBreaker;

    const first = await fetchSafe(EMPLOYER_URL, deps, NOW);
    expect(first.response.status).toBe(reply.status);
    expect(breaker.isStopped("careers.example.test")).toBe(true);

    await expect(fetchSafe("https://careers.example.test/jobs/1002", deps, NOW)).rejects.toBeInstanceOf(PostingHostStoppedError);
    await expect(fetchSafe("https://careers.example.test/jobs/1003", deps, NOW)).rejects.toBeInstanceOf(PostingHostStoppedError);
    const other = await fetchSafe(OTHER_URL, deps, NOW);
    expect(other.response.status).toBe(200);

    expect(requested).toEqual([EMPLOYER_URL, OTHER_URL]);
    expect(breaker.snapshot()).toEqual([{ host: "careers.example.test", cause, requestsNotMade: 2 }]);
  });

  it("does not stop a host for a 404, a 500 without Retry-After or a 200", async () => {
    for (const status of [200, 404, 500]) {
      const { deps, requested } = transport(() => ({ status }));
      await fetchSafe(EMPLOYER_URL, deps, NOW);
      await fetchSafe(EMPLOYER_URL, deps, NOW);
      expect(requested).toHaveLength(2);
      expect((deps.hostBreaker as FetchHostBreaker).snapshot()).toEqual([]);
    }
  });

  it("refuses a redirect hop to a stopped host", async () => {
    const { deps, requested } = transport((url) => {
      if (url.hostname === "careers.example.test") return { status: 429 };
      if (url.hostname === "jobs.other-example.test") return { status: 302, headers: { location: "https://careers.example.test/jobs/9" } };
      return { status: 200 };
    });
    await fetchSafe(EMPLOYER_URL, deps, NOW);
    await expect(fetchSafe(OTHER_URL, deps, NOW)).rejects.toBeInstanceOf(PostingHostStoppedError);
    expect(requested).toEqual([EMPLOYER_URL, OTHER_URL]);
  });

  it("reports a 429 as a retryable host pause, then the stopped host the same way, with no second request", async () => {
    const { deps, requested } = transport(() => ({ status: 429, headers: { "retry-after": "120" } }));
    const first = await fetchJobContent(EMPLOYER_URL, EXPECTED, deps);
    expect(first).toMatchObject({ kind: "RETRYABLE_FAILURE", hostPause: { host: "careers.example.test", retryAfterMs: 120_000 } });
    const second = await fetchJobContent("https://careers.example.test/jobs/1002", EXPECTED, deps);
    expect(second).toMatchObject({ kind: "RETRYABLE_FAILURE", hostPause: { host: "careers.example.test" } });
    expect(requested).toEqual([EMPLOYER_URL]);
  });

  it("reports a 403 bot page as before, and holds the host for the rest of the run", async () => {
    const { deps, requested } = transport(() => ({ status: 403, body: "<html>captcha: verify you are human</html>" }));
    expect(await fetchJobContent(EMPLOYER_URL, EXPECTED, deps)).toEqual({ kind: "BLOCKED", reason: "BOT_BLOCKED" });
    expect(await fetchJobContent("https://careers.example.test/jobs/1002", EXPECTED, deps)).toMatchObject({
      kind: "RETRYABLE_FAILURE",
      hostPause: { host: "careers.example.test" },
    });
    expect(requested).toEqual([EMPLOYER_URL]);
  });

  it("uses the process-wide breaker by default and lists the stopped host for the run summary", async () => {
    const { deps, requested } = transport(() => ({ status: 429 }), { hostBreaker: undefined });
    await fetchJobContent(EMPLOYER_URL, EXPECTED, deps);
    await fetchJobContent(EMPLOYER_URL, EXPECTED, deps);
    expect(requested).toHaveLength(1);
    expect(stoppedPostingHosts()).toEqual([{ host: "careers.example.test", cause: "HTTP 429", requestsNotMade: 1 }]);
    resetProcessHostBreakerForTests();
    expect(stoppedPostingHosts()).toEqual([]);
  });

  it("applies to the employer-board fallback: a board API that answered 429 is not asked again", async () => {
    const linkedIn = (id: number) => `https://www.linkedin.com/comm/jobs/view/${id}/?trk=alert`;
    const { deps, requested } = transport((url) => (url.hostname === "boards-api.greenhouse.io" ? { status: 429 } : { status: 404 }));
    const fallback = createEmployerBoardFallback({ cache: new InMemoryEmployerBoardResolutionCache(), knownBoards: [] });
    const withFallback: PostingFetcherDependencies = { ...deps, employerBoardFallback: fallback };
    const expected: ExpectedPostingIdentity = { ...EXPECTED, location: "Singapore" };

    const first = await fetchJobContent(linkedIn(4000000101), expected, withFallback);
    expect(first).toMatchObject({ kind: "RETRYABLE_FAILURE", hostPause: { host: "boards-api.greenhouse.io" } });
    const requestsAfterFirst = requested.length;
    expect(requested.map(hostnameOf).some((host) => host === "linkedin.com" || host.endsWith(".linkedin.com"))).toBe(false);

    const second = await fetchJobContent(linkedIn(4000000102), expected, withFallback);
    expect(second).toMatchObject({ kind: "RETRYABLE_FAILURE", hostPause: { host: "boards-api.greenhouse.io" } });
    const boardRequests = (urls: string[]) => urls.filter((url) => hostnameOf(url) === "boards-api.greenhouse.io");
    expect(boardRequests(requested)).toHaveLength(boardRequests(requested.slice(0, requestsAfterFirst)).length);
  });
});
