import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { isIP } from "node:net";
import { request as httpsRequest } from "node:https";
import { htmlToPlainText } from "./emailAlertExtractor.js";
import { isUnknownEmployerName } from "./postingIdentity.js";
import { classifyDescriptionQuality } from "../pipeline/descriptionQuality.js";
import { stripHtmlToText } from "../security/sanitize.js";
import { neutralizeWorkplacePerkPhrases } from "../pipeline/workplacePerkPhrases.js";
import {
  findExplicitOnsiteStatement,
  hasOnsiteWorkModeValue,
  isSingaporeLocatedJob,
  withoutNonOfferedWorkModes,
} from "../pipeline/onsiteStatements.js";
import { parseAbsoluteSourceDate, parseRelativePostedText, type PostingDateDerivation } from "./postingFacts.js";
import {
  linkedInJobIdFromUrl,
  linkedInJobUrl,
  type LinkedInJobDetail,
  type SearchApiCallResult,
} from "./searchApi/searchApiClient.js";
import { isEmailTrackingUrl, isLinkedInUrl } from "../platform/security/index.js";
import { aggregatorHostOf } from "./aggregatorHosts.js";

const MAX_REDIRECTS = 5;
const MAX_RESPONSE_BYTES = 3 * 1024 * 1024;
const MAX_TOTAL_TIME_MS = 20_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const PRODUCTION_HOST_REQUEST_INTERVAL_MS = 1_000;
/**
 * MyCareersFuture posting pages (owner decision, 10 Dec): at least 3 seconds between two requests to the site,
 * subdomains included. Only a job already in the database is read: a posting fetch task names the stored
 * observation's own link, and nothing here searches or lists the site.
 */
const MYCAREERSFUTURE_REQUEST_INTERVAL_MS = 3_000;
const MYCAREERSFUTURE_HOST = "mycareersfuture.gov.sg";
const hostNextRequestAt = new Map<string, number>();

export type PostingProviderKey = "ASHBY" | "GREENHOUSE" | "LEVER" | "EMPLOYER_WEBSITE" | "LINKEDIN";
export type ContentBlockReason =
  | "AUTH_REQUIRED"
  | "BOT_BLOCKED"
  | "UNSUPPORTED_SOURCE"
  | "MISSING_POSTING_URL"
  | "UNSAFE_REDIRECT"
  // The link, or a redirect of it, leads to LinkedIn, which is never requested. Nothing was learned about
  // the posting: it is not a content outcome and never counts towards expiry or archiving.
  | "LINKEDIN_NOT_REQUESTED"
  // The link, or a redirect of it, is an email click-tracking link (platform/security emailTrackingRequests),
  // which is never requested. Like LINKEDIN_NOT_REQUESTED: nothing was learned, the job waits for content.
  | "TRACKING_LINK_NOT_REQUESTED"
  // The LinkedIn posting could not be read and the employer's public ATS board lookup did not
  // produce exactly one posting (see employerBoardLookup.ts). The job stays recoverable.
  | "EMPLOYER_BOARD_NOT_FOUND"
  | "EMPLOYER_BOARD_NO_MATCH"
  | "EMPLOYER_BOARD_AMBIGUOUS";

export interface ExpectedPostingIdentity {
  readonly title: string;
  readonly companyName: string;
  readonly requisitionId?: string | null;
  /** Discovery-card location, used only to disambiguate employer-board lookups. */
  readonly location?: string | null;
}

export interface VerifiedPosting {
  readonly title: string;
  readonly companyName: string;
  readonly description: string;
  readonly requisitionId: string | null;
  readonly canonicalUrl: string;
  readonly applyUrl: string | null;
  readonly location: string | null;
  readonly workplaceType: "REMOTE" | "HYBRID" | "ONSITE" | "UNKNOWN";
  readonly employmentType: string | null;
  readonly compensationRaw: string | null;
  readonly publishedAt: string | null;
  readonly updatedAt: string | null;
  readonly expiresAt: string | null;
  readonly availability: "OPEN" | "CLOSED" | "UNKNOWN";
  readonly rawPayload: unknown;
  /**
   * How a date was obtained when it is not an absolute source value, keyed by the
   * posting field (e.g. publishedAt converted from "2 weeks ago"). The key is the
   * payload field name the source-evidence builder reads (jobSourceEvidence.ts).
   */
  readonly date_derivations?: Readonly<Record<string, PostingDateDerivation>>;
}

export interface PostingSourceEvidence {
  readonly requestedUrl: string;
  readonly resolvedUrl: string;
  readonly redirectHistory: readonly string[];
  readonly retrievedAt: string;
  readonly httpStatus: number;
  readonly contentType: string | null;
  readonly responseHash: string;
}

export interface ResolvedPostingSource {
  readonly key: PostingProviderKey;
  readonly sourceUrl: string;
  readonly canonicalUrl: string;
  readonly requisitionId: string | null;
  readonly providerKey: string | null;
}

export type JobContentResult =
  | {
      readonly kind: "COMPLETE";
      readonly posting: VerifiedPosting;
      readonly provider: ResolvedPostingSource;
      readonly evidence: PostingSourceEvidence;
      readonly contentHash: string;
      /** Present when the content came from the employer's ATS board instead of the LinkedIn page. */
      readonly employerBoardLookup?: EmployerBoardLookupProvenance;
    }
  | {
      readonly kind: "RETRYABLE_FAILURE";
      readonly reason: string;
      readonly retryAfter?: string;
      /**
       * Set when the host refused or limited the read, or was already stopped for this run (see FetchHostBreaker):
       * a capacity outcome, not a read of the posting. The task is rescheduled without using an attempt.
       */
      readonly hostPause?: { readonly host: string; readonly retryAfterMs: number | null };
    }
  | { readonly kind: "BLOCKED"; readonly reason: ContentBlockReason; readonly detail?: string }
  | { readonly kind: "IDENTITY_CONFLICT"; readonly reason: string }
  | {
      readonly kind: "UNAVAILABLE";
      readonly reason: string;
      readonly evidence: PostingSourceEvidence;
    };

export interface EmployerBoardLookupProvenance {
  readonly linkedInJobId: string;
  readonly provider: "GREENHOUSE" | "LEVER" | "ASHBY";
  readonly boardToken: string;
  readonly employerKey: string;
  readonly resolutionMethod: "CONFIG" | "DERIVED_SLUG";
  readonly resolutionCached: boolean;
}

export interface EmployerBoardFallbackInput {
  readonly requestedUrl: string;
  readonly linkedInJobId: string;
  readonly expected: ExpectedPostingIdentity;
  readonly now: Date;
}

/**
 * Looks up a LinkedIn-discovered job on the employer's own public ATS board. Receives the
 * fetcher's dependencies so injected transports (tests) apply to the lookup requests too.
 */
export type EmployerBoardFallback = (
  input: EmployerBoardFallbackInput,
  dependencies: PostingFetcherDependencies,
) => Promise<JobContentResult>;

export interface SafeHttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Buffer;
  readonly url: string;
}

export interface PublicAddress {
  readonly address: string;
  readonly family: number;
}

export interface PostingFetcherDependencies {
  /** Asked before every request, redirect hops included; true means the URL is never requested. */
  readonly refuseRequest?: (url: URL) => boolean;
  /** Awaited before every request, redirect hops included (pacing); the time spent does not count against the read's limit. */
  readonly beforeRequest?: (url: URL) => Promise<void>;
  /** Told of every response, redirects included. */
  readonly onResponse?: (url: URL, response: SafeHttpResponse) => void;
  readonly fetchOnce?: (
    url: URL,
    timeoutMs: number,
    addresses: PublicAddress[],
    signal: AbortSignal,
    maxBytes?: number,
  ) => Promise<SafeHttpResponse>;
  readonly resolveAddresses?: (hostname: string, signal: AbortSignal) => Promise<PublicAddress[]>;
  readonly now?: () => Date;
  /** Hosts stopped for the run. Defaults to the process-wide breaker; tests pass their own. Cannot be switched off. */
  readonly hostBreaker?: FetchHostBreaker;
  /** Test-only shortening hook. Callers cannot extend the production ceiling. */
  readonly totalTimeoutMs?: number;
  /**
   * LinkedIn job details through SearchAPI. LinkedIn pages require sign-in, so without this
   * dependency LinkedIn URLs keep the generic fetch path and its blocked outcome.
   */
  readonly linkedInJobDetails?: (jobId: string) => Promise<SearchApiCallResult<LinkedInJobDetail>>;
  /**
   * Free fallback for LinkedIn URLs when SearchAPI is not configured: when the LinkedIn page is
   * blocked or temporarily unavailable, find the same job on the employer's public ATS board.
   */
  readonly employerBoardFallback?: EmployerBoardFallback;
}

export class UnsafePostingUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafePostingUrlError";
  }
}

/** The read stopped before a LinkedIn request. An UnsafePostingUrlError, so every read stops on it. */
export class LinkedInPostingUrlError extends UnsafePostingUrlError {
  constructor() {
    super("The posting URL or a redirect leads to LinkedIn, which is never requested.");
    this.name = "LinkedInPostingUrlError";
  }
}

/** The read stopped before an email click-tracking request. An UnsafePostingUrlError, so every read stops on it. */
export class EmailTrackingPostingUrlError extends UnsafePostingUrlError {
  constructor() {
    super("The posting URL or a redirect is an email click-tracking link, which is never requested.");
    this.name = "EmailTrackingPostingUrlError";
  }
}

/**
 * The read stopped before a request to a host that refused or rate limited an earlier request in this process.
 * Not an UnsafePostingUrlError: the link is fine, the host is only not asked again until the process ends.
 */
export class PostingHostStoppedError extends Error {
  constructor(readonly host: string, readonly retryAfterMs: number | null) {
    super(`Host ${host} is stopped for the rest of this run after it refused or rate limited a request; it was not requested.`);
    this.name = "PostingHostStoppedError";
  }
}

export interface StoppedPostingHost {
  readonly host: string;
  /** The answer that stopped the host: "HTTP 429", "HTTP 403" or "Retry-After". */
  readonly cause: string;
  /** Requests not made to the host since it was stopped. */
  readonly requestsNotMade: number;
}

/**
 * Stops asking a host for the rest of the process once it answers 429 or 403 or sends Retry-After (owner
 * decision, 10 Dec). No retry with other headers, no user-agent change, no proxy: the host is simply not asked
 * again. One per process by default (the stage worker's lanes share it); tests pass their own.
 */
export class FetchHostBreaker {
  private readonly stopped = new Map<string, { cause: string; requestsNotMade: number; retryAfterMs: number | null }>();

  private static key(hostname: string): string {
    return hostname.toLowerCase().replace(/\.+$/, "");
  }

  stop(hostname: string, cause: string, retryAfterMs: number | null): void {
    const key = FetchHostBreaker.key(hostname);
    if (this.stopped.has(key)) return;
    this.stopped.set(key, { cause, requestsNotMade: 0, retryAfterMs });
    // Host name and cause only: no URL, no posting text.
    console.warn(`[posting-fetch] host stopped for the rest of this run: ${key} (${cause})`);
  }

  /** Throws PostingHostStoppedError, and counts the request not made, when the host is stopped. */
  assertNotStopped(hostname: string): void {
    const key = FetchHostBreaker.key(hostname);
    const entry = this.stopped.get(key);
    if (!entry) return;
    entry.requestsNotMade += 1;
    throw new PostingHostStoppedError(key, entry.retryAfterMs);
  }

  isStopped(hostname: string): boolean {
    return this.stopped.has(FetchHostBreaker.key(hostname));
  }

  snapshot(): StoppedPostingHost[] {
    return [...this.stopped].map(([host, entry]) => ({ host, cause: entry.cause, requestsNotMade: entry.requestsNotMade }));
  }

  reset(): void {
    this.stopped.clear();
  }
}

const processHostBreaker = new FetchHostBreaker();

/** Hosts stopped in this process and the requests not made to each; for the run summary. */
export function stoppedPostingHosts(): StoppedPostingHost[] {
  return processHostBreaker.snapshot();
}

/** Test-only: forgets the hosts the process-wide breaker stopped. */
export function resetProcessHostBreakerForTests(): void {
  processHostBreaker.reset();
}

export function normalizeIdentity(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
}

export function companyMatches(expected: string, actual: string, hostname: string): boolean {
  const expectedKey = normalizeIdentity(expected);
  const actualKey = normalizeIdentity(actual);
  // An unknown card employer ("", a legacy placeholder, or a stored logo URL / markup
  // fragment) leaves the title as the identity; the posting must still name an employer.
  if (isUnknownEmployerName(expected)) return Boolean(actualKey);
  if (actualKey && (expectedKey === actualKey || expectedKey.includes(actualKey) || actualKey.includes(expectedKey))) return true;
  const expectedTokens = expectedKey.split(" ").filter((token) => token.length >= 3);
  const actualHaystack = normalizeIdentity(actualKey + " " + hostname.replace(/\./g, " "));
  return expectedTokens.length > 0 && expectedTokens.every((token) => actualHaystack.includes(token));
}

export function titleMatches(expected: string, actual: string): boolean {
  return normalizeIdentity(expected) !== "" && normalizeIdentity(expected) === normalizeIdentity(actual);
}

function isPublicIPv4(address: string): boolean {
  const octets = address.split(".").map(Number);
  if (octets.length !== 4 || octets.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) return false;
  const [a, b, c, d] = octets;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 168 && b === 63 && c === 129 && d === 16) return false;
  if (a === 192 && (b === 168 || (b === 0) || (b === 88 && c === 99))) return false;
  if (a === 198 && (b === 18 || b === 19 || b === 51 && c === 100)) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a === 255) return false;
  return true;
}

function ipv6Bytes(address: string): number[] | null {
  const normalized = address.toLowerCase().split("%", 1)[0];
  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const parseWords = (words: string[]): number[] | null => {
    const bytes: number[] = [];
    for (const word of words) {
      if (word.includes(".")) {
        if (!isPublicIPv4(word)) return null;
        const octets = word.split(".").map(Number);
        bytes.push((octets[0] ?? 0), (octets[1] ?? 0), (octets[2] ?? 0), (octets[3] ?? 0));
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(word)) return null;
        const number = parseInt(word, 16);
        bytes.push((number >> 8) & 255, number & 255);
      }
    }
    return bytes;
  };
  const leftBytes = parseWords(left);
  const rightBytes = parseWords(right);
  if (!leftBytes || !rightBytes) return null;
  const missing = 16 - leftBytes.length - rightBytes.length;
  if ((halves.length === 1 && missing !== 0) || missing < 0) return null;
  return halves.length === 1
    ? leftBytes
    : [...leftBytes, ...new Array(missing).fill(0), ...rightBytes];
}

function isPublicIPv6(address: string): boolean {
  const bytes = ipv6Bytes(address);
  if (!bytes || bytes.length !== 16) return false;
  if (bytes.every((byte) => byte === 0)) return false;
  if (bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1) return false;
  if ((bytes[0] ?? 0) === 0xfc || (bytes[0] ?? 0) === 0xfd) return false;
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && (bytes[2] ?? 0) <= 0x1f) return false;
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return false;
  if ((bytes[0] ?? 0) === 0xfe && ((bytes[1] ?? 0) & 0xc0) === 0x80) return false;
  if ((bytes[0] ?? 0) === 0xff) return false;
  if (bytes[0] === 0x3f && bytes[1] === 0xff && ((bytes[2] ?? 0) & 0xf0) === 0) return false;
  const ipv4Mapped = bytes.slice(0, 10).every((byte) => byte === 0)
    && bytes[10] === 0xff && bytes[11] === 0xff;
  if (ipv4Mapped) {
    const mapped = bytes.slice(12).join(".");
    return isPublicIPv4(mapped);
  }
  // Only globally routed unicast space is accepted. This excludes transition,
  // documentation, unique-local, link-local, multicast, and metadata ranges.
  return (bytes[0] ?? 0) >= 0x20 && (bytes[0] ?? 0) <= 0x3f
    && !((bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8));
}

function isPublicAddress(address: string, family: number): boolean {
  return family === 4 ? isPublicIPv4(address) : family === 6 && isPublicIPv6(address);
}

async function resolvePublicAddresses(hostname: string, signal: AbortSignal): Promise<PublicAddress[]> {
  const host = hostname.replace(/^\[|\]$/g, "");
  const literalFamily = isIP(host);
  if (literalFamily) return [{ address: host, family: literalFamily }];
  // The operating system's resolver, as browsers use. Node's own Resolver queries the configured DNS
  // servers directly, and on machines whose list points at a local proxy that is not listening
  // (127.0.0.1 on some VPN and security setups) it failed for every host while browsing worked.
  let addresses: PublicAddress[];
  try {
    addresses = (await awaitWithAbort(lookup(host, { all: true, verbatim: true }), signal))
      .map(({ address, family }) => ({ address, family }));
  } catch (error) {
    if (signal.aborted) throw new Error("Posting fetch exceeded its total request time limit.");
    throw new Error(`Posting host DNS resolution failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (addresses.length === 0 || addresses.some((item) => !isPublicAddress(item.address, item.family))) {
    throw new UnsafePostingUrlError("Posting URL resolves to a private, reserved, or non-routable address.");
  }
  return addresses;
}

function awaitWithAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error("Posting fetch exceeded its total request time limit."));
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const onAbort = () => {
      cleanup();
      reject(new Error("Posting fetch exceeded its total request time limit."));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}

/** The pacing slot key and the minimum gap between two requests for a host. */
function hostPacing(hostname: string): { key: string; intervalMs: number } {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  // MyCareersFuture and its subdomains share one slot, so the 3 seconds hold for the site and not per subdomain.
  if (aggregatorHostOf(host) === MYCAREERSFUTURE_HOST) {
    return { key: MYCAREERSFUTURE_HOST, intervalMs: MYCAREERSFUTURE_REQUEST_INTERVAL_MS };
  }
  return { key: host, intervalMs: PRODUCTION_HOST_REQUEST_INTERVAL_MS };
}

/**
 * Reserves the next request slot for a host and returns how long to wait for it. Synchronous, so the worker's
 * lanes, which share this module's slot map, never get the same slot. `slots` is a test seam.
 */
export function reserveHostRequestSlot(
  hostname: string,
  now: number = Date.now(),
  slots: Map<string, number> = hostNextRequestAt,
): number {
  for (const [host, nextAt] of slots) {
    if (nextAt <= now) slots.delete(host);
  }
  const { key, intervalMs } = hostPacing(hostname);
  const availableAt = Math.max(now, slots.get(key) ?? now);
  slots.set(key, availableAt + intervalMs);
  return availableAt - now;
}

async function waitForProductionHostSlot(hostname: string, signal: AbortSignal): Promise<void> {
  const waitMs = reserveHostRequestSlot(hostname);
  if (waitMs <= 0) return;
  await new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(new Error("Posting fetch exceeded its total request time limit."));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      return;
    }
    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, waitMs);
  });
}

function parseHttpUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new UnsafePostingUrlError("Posting URL is not an absolute HTTP(S) URL.");
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
    throw new UnsafePostingUrlError("Posting URL must use HTTP(S) without embedded credentials.");
  }
  const expectedPort = url.protocol === "https:" ? "443" : "80";
  if (url.port && url.port !== expectedPort) {
    throw new UnsafePostingUrlError("Posting URL must use the default HTTP or HTTPS port.");
  }
  url.hash = "";
  return url;
}

function decodeTrackingWrapper(input: string): string {
  const url = parseHttpUrl(input);
  const hostname = url.hostname.toLowerCase();
  if ((hostname === "google.com" || hostname.endsWith(".google.com") || hostname === "google.co.uk") && url.pathname === "/url") {
    const target = url.searchParams.get("q") ?? url.searchParams.get("url");
    if (target) return target;
  }
  if (hostname === "outlook.office.com" || hostname === "safelinks.protection.outlook.com") {
    const target = url.searchParams.get("url");
    if (target) return target;
  }
  return input;
}

function header(headers: Readonly<Record<string, string>>, key: string): string | null {
  const lowered = key.toLowerCase();
  for (const [name, value] of Object.entries(headers)) if (name.toLowerCase() === lowered) return value;
  return null;
}

function retryAfter(headers: Readonly<Record<string, string>>, now: Date): string | undefined {
  const value = header(headers, "retry-after");
  if (!value) return undefined;
  if (/^\d+$/.test(value.trim())) return new Date(now.getTime() + Number(value) * 1000).toISOString();
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
}

function bodyLimitMessage(maxBytes: number): string {
  return maxBytes === MAX_RESPONSE_BYTES
    ? "Posting response exceeds the 3 MiB decoded-body limit."
    : `Posting response exceeds the ${maxBytes}-byte decoded-body limit.`;
}

async function requestOnce(
  url: URL,
  timeoutMs: number,
  resolved: PublicAddress[],
  signal: AbortSignal,
  maxBytes: number = MAX_RESPONSE_BYTES,
): Promise<SafeHttpResponse> {
  if (resolved.length === 0 || resolved.some((item) => !isPublicAddress(item.address, item.family))) {
    throw new UnsafePostingUrlError("Posting host did not resolve exclusively to public addresses.");
  }
  const pinned = resolved[0];
  if (!pinned) throw new UnsafePostingUrlError("Posting host has no public address.");
  const secure = url.protocol === "https:";
  const requestImpl = secure ? httpsRequest : httpRequest;
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const defaultPort = secure ? 443 : 80;
  const requestPath = url.pathname + url.search;

  return await new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("Posting fetch exceeded its total request time limit."));
      return;
    }
    const request = requestImpl({
      protocol: url.protocol,
      hostname,
      port: url.port ? Number(url.port) : defaultPort,
      path: requestPath,
      method: "GET",
      agent: false,
      ...(secure && isIP(hostname) === 0 ? { servername: hostname } : {}),
      lookup: (_host, options, callback) => {
        if (options?.all) callback(null, resolved);
        else callback(null, pinned.address, pinned.family);
      },
      signal,
      headers: {
        Accept: "text/html,application/json,application/ld+json;q=0.9,*/*;q=0.1",
        "Accept-Encoding": "identity",
        "User-Agent": "JobDecisionEngine/1.0 (public job posting retrieval)",
        Connection: "close",
        Host: url.host,
      },
    }, (response) => {
      const status = response.statusCode ?? 0;
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(response.headers)) {
        if (typeof value === "string") headers[key] = value;
        else if (Array.isArray(value)) headers[key] = value.join(", ");
      }
      const lengthValue = header(headers, "content-length");
      if (lengthValue && Number(lengthValue) > maxBytes) {
        response.destroy();
        reject(new Error(bodyLimitMessage(maxBytes)));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      response.on("data", (chunk: Buffer | string) => {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += bytes.byteLength;
        if (total > maxBytes) {
          response.destroy(new Error(bodyLimitMessage(maxBytes)));
          return;
        }
        chunks.push(bytes);
      });
      response.on("end", () => {
        resolve({ status, headers, body: Buffer.concat(chunks, total), url: url.toString() });
      });
      response.on("error", reject);
    });
    request.setTimeout(Math.max(1, timeoutMs), () => request.destroy(new Error("Posting fetch timed out.")));
    request.on("error", reject);
    request.end();
  });
}

/** Stops the host for the rest of the run on a 429, a 403 or a Retry-After header. Nothing else stops a host. */
function stopHostOnRefusal(breaker: FetchHostBreaker, hostname: string, response: SafeHttpResponse, now: Date): void {
  const retryAt = retryAfter(response.headers, now);
  const retryAfterMs = retryAt ? Math.max(0, new Date(retryAt).getTime() - now.getTime()) : null;
  if (response.status === 429) breaker.stop(hostname, "HTTP 429", retryAfterMs);
  else if (response.status === 403) breaker.stop(hostname, "HTTP 403", retryAfterMs);
  else if (header(response.headers, "retry-after") !== null) breaker.stop(hostname, "Retry-After", retryAfterMs);
}

/**
 * Fetches a public HTTP(S) URL with the posting fetcher's SSRF, redirect, timeout and size
 * protections. `maxBytes` is raised only for known public ATS JSON APIs whose board listings
 * exceed the default 3 MiB posting limit.
 */
export async function fetchSafe(
  input: string,
  dependencies: PostingFetcherDependencies,
  now: Date,
  maxBytes: number = MAX_RESPONSE_BYTES,
): Promise<{ response: SafeHttpResponse; redirects: string[] }> {
  const resolver = dependencies.resolveAddresses ?? resolvePublicAddresses;
  const fetchOnce = dependencies.fetchOnce ?? requestOnce;
  const breaker = dependencies.hostBreaker ?? processHostBreaker;
  let current = parseHttpUrl(decodeTrackingWrapper(input));
  const redirects: string[] = [];
  const totalTimeoutMs = Math.min(MAX_TOTAL_TIME_MS, Math.max(1, dependencies.totalTimeoutMs ?? MAX_TOTAL_TIME_MS));
  let deadline = Date.now() + totalTimeoutMs;
  const controller = new AbortController();
  let deadlineTimer = setTimeout(() => controller.abort(), totalTimeoutMs);

  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (dependencies.refuseRequest?.(current)) {
        throw new UnsafePostingUrlError("Posting URL or redirect is on a site this read must not request.");
      }
      // Not a dependency: no caller can switch it off.
      if (isLinkedInUrl(current)) throw new LinkedInPostingUrlError();
      // Nor is an email click-tracking link, on the first hop or on any redirect hop.
      if (isEmailTrackingUrl(current)) throw new EmailTrackingPostingUrlError();
      // A host that refused or rate limited an earlier request in this run is not asked again.
      breaker.assertNotStopped(current.hostname);
      if (dependencies.beforeRequest) {
        clearTimeout(deadlineTimer);
        const pausedAt = Date.now();
        await dependencies.beforeRequest(current);
        deadline += Date.now() - pausedAt;
        deadlineTimer = setTimeout(() => controller.abort(), Math.max(0, deadline - Date.now()));
      }
      const remainingMs = Math.min(DEFAULT_REQUEST_TIMEOUT_MS, deadline - Date.now());
      if (remainingMs <= 0) throw new Error("Posting fetch exceeded its total request time limit.");
      if (!dependencies.fetchOnce) {
        await waitForProductionHostSlot(current.hostname, controller.signal);
      }
      if (controller.signal.aborted || Date.now() >= deadline) {
        throw new Error("Posting fetch exceeded its total request time limit.");
      }
      // Asked again after the waits (pacing hook, host slot): another lane may have been refused meanwhile, and a
      // lane that was already waiting must not send after that.
      breaker.assertNotStopped(current.hostname);
      const addresses = await awaitWithAbort(resolver(current.hostname, controller.signal), controller.signal);
      if (addresses.length === 0 || addresses.some((item) => !isPublicAddress(item.address, item.family))) {
        throw new UnsafePostingUrlError("Posting URL or redirect resolves to a private, reserved, or non-routable address.");
      }
      const requestRemainingMs = Math.min(DEFAULT_REQUEST_TIMEOUT_MS, deadline - Date.now());
      if (requestRemainingMs <= 0) throw new Error("Posting fetch exceeded its total request time limit.");
      const response = await awaitWithAbort(
        fetchOnce(current, requestRemainingMs, addresses, controller.signal, maxBytes),
        controller.signal,
      );
      dependencies.onResponse?.(current, response);
      stopHostOnRefusal(breaker, current.hostname, response, now);
      if (response.body.byteLength > maxBytes) throw new Error(bodyLimitMessage(maxBytes));
      if (![301, 302, 303, 307, 308].includes(response.status)) {
        return { response, redirects };
      }
      const location = header(response.headers, "location");
      if (!location) return { response, redirects };
      if (hop === MAX_REDIRECTS) {
        throw new UnsafePostingUrlError("Posting URL exceeded the five-redirect limit.");
      }
      const next = parseHttpUrl(new URL(location, current).toString());
      redirects.push(next.toString());
      current = next;
    }
    throw new UnsafePostingUrlError("Posting URL exceeded the five-redirect limit.");
  } finally {
    clearTimeout(deadlineTimer);
  }
}

function record(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function parseBoundedJson(value: string): unknown {
  const parsed: unknown = JSON.parse(value);
  const pending: Array<{ value: unknown; depth: number }> = [{ value: parsed, depth: 0 }];
  let visited = 0;
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current) continue;
    visited += 1;
    if (visited > 50_000 || current.depth > 64) {
      throw new Error("Posting JSON exceeds the 50,000-node or 64-level container limit.");
    }
    if (Array.isArray(current.value)) {
      for (const child of current.value) pending.push({ value: child, depth: current.depth + 1 });
    } else if (current.value !== null && typeof current.value === "object") {
      for (const child of Object.values(current.value as Record<string, unknown>)) {
        pending.push({ value: child, depth: current.depth + 1 });
      }
    }
  }
  return parsed;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function nestedRecord(value: unknown, key: string): Record<string, unknown> | null {
  return record(record(value)?.[key]);
}

function walkJobPosting(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.flatMap(walkJobPosting);
  const current = record(value);
  if (!current) return [];
  const type = current["@type"];
  const types = Array.isArray(type) ? type : [type];
  const found = types.some((item) => typeof item === "string" && item.toLowerCase() === "jobposting");
  const nested = ["@graph", "mainEntity", "itemListElement"].flatMap((key) => walkJobPosting(current[key]));
  return found ? [current, ...nested] : nested;
}

function jsonLdJobPostings(html: string): Record<string, unknown>[] {
  const postings: Record<string, unknown>[] = [];
  for (const match of html.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    try {
      postings.push(...walkJobPosting(parseBoundedJson(match[1] ?? "")));
    } catch {
      continue;
    }
  }
  return postings;
}

function htmlAttribute(attributes: string, name: string): string | null {
  const regex = new RegExp("(?:^|\\s)" + name + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s>]+))", "i");
  const match = attributes.match(regex);
  return match ? (match[1] ?? match[2] ?? match[3] ?? "").trim() : null;
}

function findH1(html: string): string | null {
  const match = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/i);
  return match ? htmlToPlainText(match[1] ?? "") : null;
}

function cleanJobRegion(html: string): string {
  const main = html.match(/<main\b[^>]*>([\s\S]*?)<\/main\s*>/i)?.[1]
    ?? html.match(/<body\b[^>]*>([\s\S]*?)<\/body\s*>/i)?.[1]
    ?? html;
  return main
    .replace(/<(script|style|nav|header|footer|aside|form)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<(?:button|input|select|textarea)\b[^>]*>[\s\S]*?<\/(?:button|select|textarea)\s*>/gi, " ")
    .replace(/<div\b[^>]*(?:cookie|search|alert|navigation)[^>]*>[\s\S]*?<\/div\s*>/gi, " ");
}

function isoDate(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
  }
  if (typeof value !== "string" || !value.trim()) return null;
  const trimmed = value.trim();
  const parsed = /^\d{10,13}$/.test(trimmed) ? new Date(Number(trimmed)) : new Date(Date.parse(trimmed));
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

function normalizeWorkplaceType(value: unknown): VerifiedPosting["workplaceType"] {
  if (typeof value !== "string") return "UNKNOWN";
  const normalized = value.trim().toLowerCase().replace(/[ _]+/g, "-");
  if (normalized === "remote" || normalized === "fully-remote") return "REMOTE";
  if (normalized === "hybrid") return "HYBRID";
  if (["on-site", "onsite", "in-person", "office"].includes(normalized)) return "ONSITE";
  return "UNKNOWN";
}

function leverSalaryRange(value: unknown, description: unknown): string | null {
  const range = record(value);
  const descriptionText = stringValue(description) ? htmlToPlainText(stringValue(description) ?? "") : null;
  if (!range) return stringValue(value) ?? descriptionText;
  const currency = stringValue(range.currency)?.toUpperCase() ?? null;
  const minimum = typeof range.min === "number" || typeof range.min === "string" ? String(range.min) : null;
  const maximum = typeof range.max === "number" || typeof range.max === "string" ? String(range.max) : null;
  const interval = stringValue(range.interval)?.toLowerCase() ?? null;
  const bounds = minimum && maximum && minimum !== maximum
    ? `${minimum}-${maximum}`
    : minimum ?? maximum;
  if (!bounds) return descriptionText;
  const period = interval
    ? ({
      hour: "hour", hourly: "hour", "per-hour-wage": "hour",
      "1 hour": "hour", "per-hour": "hour",
      day: "day", daily: "day", "per-day": "day", "1 day": "day",
      month: "month", monthly: "month", "per-month": "month", "1 month": "month",
      year: "year", yearly: "year", annual: "year", annually: "year", "per-year-salary": "year", "1 year": "year",
      week: "week", weekly: "week", "per-week": "week",
    } as Record<string, string>)[interval] ?? interval
    : null;
  const frequency = interval === "one-time" || interval === "one_time" ? "one-time" : period ? `per ${period}` : null;
  return [currency, bounds, frequency].filter(Boolean).join(" ");
}

function ashbyCompensation(value: unknown): string | null {
  const compensation = record(value);
  if (!compensation) return stringValue(value);
  const summary = stringValue(compensation.compensationTierSummary)
    ?? stringValue(compensation.scrapeableCompensationSalarySummary);
  if (summary) return summary;
  const tiers = Array.isArray(compensation.compensationTiers)
    ? compensation.compensationTiers.map(record).filter(Boolean)
    : [];
  const components = [
    ...(Array.isArray(compensation.summaryComponents) ? compensation.summaryComponents.map(record).filter(Boolean) : []),
    ...tiers.flatMap((tier) => Array.isArray(tier?.components) ? tier.components.map(record).filter(Boolean) : []),
  ];
  const formatted = components.map((component) => {
    const existingSummary = stringValue(component?.summary);
    if (existingSummary) return existingSummary;
    const kind = stringValue(component?.compensationType);
    const amount = leverSalaryRange({
      currency: component?.currencyCode,
      interval: component?.interval,
      min: component?.minValue,
      max: component?.maxValue,
    }, null);
    return [kind, amount].filter(Boolean).join(": ");
  }).filter(Boolean);
  return formatted.length > 0 ? [...new Set(formatted)].join("; ") : null;
}

function ashbyLocation(item: Record<string, unknown>): string | null {
  const locations = [
    stringValue(item.location),
    ...(
      Array.isArray(item.secondaryLocations)
        ? item.secondaryLocations.map((value) => stringValue(record(value)?.location))
        : []
    ),
  ].filter((value): value is string => Boolean(value));
  if (locations.length === 0) {
    const address = record(item.address);
    const postal = record(address?.postalAddress);
    locations.push(...[postal?.addressLocality, postal?.addressRegion, postal?.addressCountry]
      .map((value) => stringValue(value)).filter((value): value is string => Boolean(value)));
  }
  return locations.length ? [...new Set(locations)].join("; ") : null;
}

function jsonLdSalary(value: unknown): string | null {
  const baseSalary = record(value);
  if (!baseSalary) return stringValue(value);
  const amount = record(baseSalary.value);
  const interval = stringValue(amount?.unitText) ?? stringValue(baseSalary.unitText);
  const range = amount ?? baseSalary;
  return leverSalaryRange({
    currency: baseSalary.currency ?? range.currency,
    interval,
    min: range.minValue ?? range.min,
    max: range.maxValue ?? range.max,
  }, null) ?? stringValue(amount?.value);
}

function explicitAvailability(...values: unknown[]): VerifiedPosting["availability"] {
  for (const value of values) {
    if (typeof value === "boolean") return value ? "OPEN" : "CLOSED";
    if (typeof value !== "string") continue;
    const normalized = value.trim().toLowerCase();
    if (["open", "active", "published", "listed"].includes(normalized)) return "OPEN";
    if (["closed", "inactive", "archived", "expired", "unlisted"].includes(normalized)) return "CLOSED";
  }
  return "UNKNOWN";
}

function stringOrNestedName(value: unknown): string | null {
  if (typeof value === "string") return value.trim() || null;
  const nested = record(value);
  return stringValue(nested?.name);
}

function jsonLocation(value: unknown): string | null {
  const locations = Array.isArray(value) ? value : [value];
  const formatted = locations.map((location) => {
    const address = nestedRecord(location, "address");
    if (!address) return null;
    const parts = [address.addressLocality, address.addressRegion, address.addressCountry]
      .map((item) => typeof item === "string" ? item.trim() : "")
      .filter(Boolean);
    return parts.length ? parts.join(", ") : null;
  }).filter((item): item is string => Boolean(item));
  return formatted.length ? [...new Set(formatted)].join("; ") : null;
}

function extractApplyUrl(html: string, base: URL): string | null {
  for (const match of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi)) {
    const text = htmlToPlainText(match[2] ?? "");
    if (!/\bapply(?: now)?\b/i.test(text)) continue;
    const href = htmlAttribute(match[1] ?? "", "href");
    if (!href) continue;
    try {
      const url = new URL(href, base);
      if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) return url.toString();
    } catch {
      continue;
    }
  }
  return null;
}

function words(value: string): number {
  return value.split(/\s+/).filter(Boolean).length;
}

function isCompletePostingText(value: string): boolean {
  return classifyDescriptionQuality(value).status === "COMPLETE";
}

function requisitionFromUrl(url: URL): string | null {
  const segments = url.pathname.split("/").filter(Boolean);
  const last = segments[segments.length - 1];
  return last && /^[a-z0-9-]{4,}$/i.test(last) ? last : null;
}

function contentHash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function postingEvidence(
  requestedUrl: string,
  response: SafeHttpResponse,
  redirects: string[],
  retrievedAt: Date,
): PostingSourceEvidence {
  return {
    requestedUrl,
    resolvedUrl: response.url,
    redirectHistory: redirects,
    retrievedAt: retrievedAt.toISOString(),
    httpStatus: response.status,
    contentType: header(response.headers, "content-type"),
    responseHash: contentHash(response.body.toString("utf8")),
  };
}

export function makeCompleteResult(
  posting: VerifiedPosting,
  provider: ResolvedPostingSource,
  evidence: PostingSourceEvidence,
): JobContentResult {
  return {
    kind: "COMPLETE",
    posting,
    provider,
    evidence,
    contentHash: contentHash(JSON.stringify({
      title: posting.title,
      company: posting.companyName,
      description: posting.description,
      requisitionId: posting.requisitionId,
      canonicalUrl: posting.canonicalUrl,
      applyUrl: posting.applyUrl,
      location: posting.location,
      workplace: posting.workplaceType,
      employmentType: posting.employmentType,
      compensation: posting.compensationRaw,
      publishedAt: posting.publishedAt,
      updatedAt: posting.updatedAt,
      expiresAt: posting.expiresAt,
      availability: posting.availability,
    })),
  };
}

export function parseLeverPosting(
  payload: Record<string, unknown>,
  sourceUrl: URL,
  expected: ExpectedPostingIdentity,
  evidence: PostingSourceEvidence,
): JobContentResult {
  const apiId = stringValue(payload.id);
  const siteToken = sourceUrl.pathname.split("/").filter(Boolean)[0] ?? "";
  const title = stringValue(payload.text);
  const categories = record(payload.categories);
  const companyName = stringValue(payload.companyName) ?? siteToken;
  const lists = Array.isArray(payload.lists) ? payload.lists.map((item) => record(item)).filter(Boolean) : [];
  const sections = lists.map((item) => {
    const heading = stringValue(item?.text);
    const content = stringValue(item?.content);
    return [heading, content ? htmlToPlainText(content) : null].filter(Boolean).join("\n");
  }).filter(Boolean);
  const description = [
    stringValue(payload.descriptionPlain) ?? (stringValue(payload.description) ? htmlToPlainText(stringValue(payload.description) ?? "") : null),
    ...sections,
    stringValue(payload.additionalPlain),
    stringValue(payload.additional) ? htmlToPlainText(stringValue(payload.additional) ?? "") : null,
  ].filter(Boolean).join("\n\n").replace(/\n{3,}/g, "\n\n").trim();

  if (!title || !titleMatches(expected.title, title) || !companyMatches(expected.companyName, companyName, sourceUrl.hostname)) {
    return { kind: "IDENTITY_CONFLICT", reason: "Lever response title or employer did not match the discovered posting identity." };
  }
  if (expected.requisitionId && apiId && expected.requisitionId !== apiId) {
    return { kind: "IDENTITY_CONFLICT", reason: "Lever requisition ID did not match the discovered posting identity." };
  }
  if (!isCompletePostingText(description)) {
    return { kind: "BLOCKED", reason: "UNSUPPORTED_SOURCE" };
  }

  const hostedUrl = stringValue(payload.hostedUrl);
  const applyUrl = stringValue(payload.applyUrl);
  const canonicalUrl = hostedUrl ?? sourceUrl.toString();
  const posting: VerifiedPosting = {
    title,
    companyName,
    description,
    requisitionId: apiId,
    canonicalUrl,
    applyUrl,
    location: stringValue(categories?.location),
    workplaceType: normalizeWorkplaceType(payload.workplaceType ?? categories?.workplaceType),
    employmentType: stringValue(categories?.commitment),
    compensationRaw: leverSalaryRange(payload.salaryRange, payload.salaryDescriptionPlain ?? payload.salaryDescription),
    publishedAt: isoDate(payload.createdAt),
    updatedAt: isoDate(payload.updatedAt),
    expiresAt: null,
    availability: explicitAvailability(payload.state, payload.status),
    rawPayload: payload,
  };
  const provider: ResolvedPostingSource = {
    key: "LEVER",
    sourceUrl: sourceUrl.toString(),
    canonicalUrl,
    requisitionId: apiId,
    providerKey: siteToken,
  };
  return makeCompleteResult(posting, provider, evidence);
}

export interface AtsPostingAddress {
  readonly key: "ASHBY" | "GREENHOUSE";
  readonly boardToken: string;
  readonly requisitionId: string;
  readonly apiUrl: string;
}

function atsPostingAddress(url: URL): AtsPostingAddress | null {
  const parts = url.pathname.split("/").filter(Boolean).map((part) => decodeURIComponent(part));
  const hostname = url.hostname.toLowerCase();
  if (hostname === "jobs.ashbyhq.com" && parts.length >= 2) {
    const boardToken = parts[0] ?? "";
    const requisitionId = parts[1] ?? "";
    if (!/^[a-z0-9_-]{1,80}$/i.test(boardToken) || !/^[a-z0-9-]{6,100}$/i.test(requisitionId)) return null;
    return {
      key: "ASHBY",
      boardToken,
      requisitionId,
      apiUrl: `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(boardToken)}?includeCompensation=true`,
    };
  }
  if ((hostname === "boards.greenhouse.io" || hostname === "job-boards.greenhouse.io") && parts.length >= 3) {
    const boardToken = parts[0] ?? "";
    const jobSegment = parts.findIndex((part) => part.toLowerCase() === "jobs");
    const requisitionId = jobSegment >= 0 ? parts[jobSegment + 1] : "";
    if (!/^[a-z0-9_-]{1,80}$/i.test(boardToken) || !/^\d{1,20}$/.test(requisitionId)) return null;
    return {
      key: "GREENHOUSE",
      boardToken,
      requisitionId,
      apiUrl: `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(boardToken)}/jobs/${encodeURIComponent(requisitionId)}?content=true`,
    };
  }
  return null;
}

/** The URL the reader requests first for a posting link (an ATS link is read from the board's public API). */
export function postingRequestUrl(link: string): URL {
  const source = parseHttpUrl(decodeTrackingWrapper(link));
  if (/(?:^|\.)jobs\.lever\.co$/i.test(source.hostname)) {
    return new URL("https://api.lever.co/v0/postings/" + source.pathname.split("/").filter(Boolean).slice(0, 2).join("/"));
  }
  const address = atsPostingAddress(source);
  return address ? new URL(address.apiUrl) : source;
}

const fetchIdentityIds = new WeakMap<Function, number>();
let nextFetchIdentityId = 1;
const ashbyBoardCache = new Map<string, { expiresAt: number; value: { response: SafeHttpResponse; redirects: string[] } }>();

function cacheIdentity(dependencies: PostingFetcherDependencies): string {
  const functionIdentity = dependencies.fetchOnce ?? dependencies.resolveAddresses;
  if (!functionIdentity) return "default";
  let id = fetchIdentityIds.get(functionIdentity);
  if (!id) {
    id = nextFetchIdentityId++;
    fetchIdentityIds.set(functionIdentity, id);
  }
  return String(id);
}

async function fetchAshbyBoard(
  address: AtsPostingAddress,
  requestedUrl: string,
  dependencies: PostingFetcherDependencies,
  now: Date,
): Promise<{ response: SafeHttpResponse; redirects: string[] }> {
  const cacheKey = cacheIdentity(dependencies) + ":" + address.boardToken.toLowerCase();
  const cached = ashbyBoardCache.get(cacheKey);
  if (cached && cached.expiresAt > now.getTime()) return cached.value;
  if (cached) ashbyBoardCache.delete(cacheKey);

  const fetched = await fetchSafe(address.apiUrl, dependencies, now);
  if (fetched.response.status < 200 || fetched.response.status >= 300) return fetched;
  const cacheEntry = { expiresAt: now.getTime() + 60_000, value: fetched };
  ashbyBoardCache.set(cacheKey, cacheEntry);
  while (ashbyBoardCache.size > 12) {
    const oldestKey = ashbyBoardCache.keys().next().value;
    if (oldestKey === undefined) break;
    ashbyBoardCache.delete(oldestKey);
  }
  return fetched;
}

function htmlOrText(value: unknown): string {
  if (typeof value !== "string") return "";
  return /<\/?[a-z][\s\S]*>/i.test(value) ? htmlToPlainText(value) : value.trim();
}

export function parseAshbyPosting(
  payload: unknown,
  address: AtsPostingAddress,
  sourceUrl: URL,
  expected: ExpectedPostingIdentity,
  evidence: PostingSourceEvidence,
): JobContentResult {
  const root = record(payload);
  const jobs = Array.isArray(root?.jobs) ? root.jobs.map(record).filter(Boolean) : [];
  const item = jobs.find((job) => String(job?.id ?? "") === address.requisitionId)
    ?? jobs.find((job) => {
      const jobUrl = stringValue(job?.jobUrl);
      return jobUrl ? new URL(jobUrl).pathname.split("/").filter(Boolean).includes(address.requisitionId) : false;
    });
  if (!item) {
    return { kind: "IDENTITY_CONFLICT", reason: "Ashby board did not return the exact requisition referenced by the posting URL." };
  }
  const id = stringValue(item.id);
  const title = stringValue(item.title) ?? "";
  const companyName = stringValue(item.organizationName) ?? stringValue(item.companyName) ?? address.boardToken;
  if (!id || id !== address.requisitionId || !titleMatches(expected.title, title)
      || !companyMatches(expected.companyName, companyName, address.boardToken)) {
    return { kind: "IDENTITY_CONFLICT", reason: "Ashby requisition ID, title, or employer did not match the discovered posting." };
  }
  if (expected.requisitionId && expected.requisitionId !== id) {
    return { kind: "IDENTITY_CONFLICT", reason: "Ashby requisition ID did not match the expected posting identity." };
  }
  const description = htmlOrText(item.descriptionText ?? item.descriptionHtml ?? item.description);
  if (!isCompletePostingText(description)) return { kind: "BLOCKED", reason: "UNSUPPORTED_SOURCE" };
  const compensation = item.compensation ?? root?.compensation;
  const canonicalUrl = stringValue(item.jobUrl) ?? sourceUrl.toString();
  const posting: VerifiedPosting = {
    title,
    companyName,
    description,
    requisitionId: id,
    canonicalUrl,
    applyUrl: stringValue(item.applyUrl) ?? canonicalUrl,
    location: ashbyLocation(item),
    workplaceType: normalizeWorkplaceType(item.workplaceType),
    employmentType: stringValue(item.employmentType),
    compensationRaw: ashbyCompensation(compensation),
    publishedAt: isoDate(item.publishedAt),
    updatedAt: isoDate(item.updatedAt),
    expiresAt: isoDate(item.expiresAt),
    availability: explicitAvailability(item.status),
    rawPayload: item,
  };
  return makeCompleteResult(posting, {
    key: "ASHBY",
    sourceUrl: sourceUrl.toString(),
    canonicalUrl,
    requisitionId: id,
    providerKey: address.boardToken,
  }, evidence);
}

export function parseGreenhousePosting(
  payload: unknown,
  address: AtsPostingAddress,
  sourceUrl: URL,
  expected: ExpectedPostingIdentity,
  evidence: PostingSourceEvidence,
): JobContentResult {
  const item = record(payload);
  const id = item?.id === null || item?.id === undefined ? null : String(item.id);
  const title = stringValue(item?.title) ?? "";
  const companyName = stringValue(item?.company) ?? stringValue(item?.company_name) ?? address.boardToken;
  if (!item || !id || id !== address.requisitionId || !titleMatches(expected.title, title)
      || !companyMatches(expected.companyName, companyName, address.boardToken)) {
    return { kind: "IDENTITY_CONFLICT", reason: "Greenhouse requisition ID, title, or employer did not match the discovered posting." };
  }
  if (expected.requisitionId && expected.requisitionId !== id) {
    return { kind: "IDENTITY_CONFLICT", reason: "Greenhouse requisition ID did not match the expected posting identity." };
  }
  const description = htmlOrText(item.content);
  if (!isCompletePostingText(description)) return { kind: "BLOCKED", reason: "UNSUPPORTED_SOURCE" };
  const location = record(item.location);
  const canonicalUrl = stringValue(item.absolute_url) ?? sourceUrl.toString();
  const metadata = Array.isArray(item.metadata) ? item.metadata.map(record).filter(Boolean) : [];
  const metadataValue = (...names: string[]): unknown => {
    const normalizedNames = names.map((name) => normalizeIdentity(name));
    return metadata.find((entry) => {
      const name = normalizeIdentity(stringValue(entry?.name) ?? stringValue(entry?.key) ?? "");
      return normalizedNames.includes(name);
    })?.value;
  };
  const posting: VerifiedPosting = {
    title,
    companyName,
    description,
    requisitionId: id,
    canonicalUrl,
    applyUrl: canonicalUrl,
    location: stringValue(location?.name),
    workplaceType: normalizeWorkplaceType(metadataValue("workplace type", "workplace", "work arrangement")),
    employmentType: stringValue(metadataValue("employment type", "commitment")),
    compensationRaw: leverSalaryRange(metadataValue("salary range", "salary", "compensation"), null),
    publishedAt: isoDate(item.first_published),
    updatedAt: isoDate(item.updated_at),
    expiresAt: null,
    availability: explicitAvailability(item.status, item.active, item.is_open),
    rawPayload: item,
  };
  return makeCompleteResult(posting, {
    key: "GREENHOUSE",
    sourceUrl: sourceUrl.toString(),
    canonicalUrl,
    requisitionId: id,
    providerKey: address.boardToken,
  }, evidence);
}

/** A discovery card without an employer ("", a legacy placeholder, or a stored logo URL / markup fragment). */
function expectedEmployerUnknown(companyName: string): boolean {
  return isUnknownEmployerName(companyName);
}

/**
 * A trailing " - <place>" suffix on an alert title is a location only when it
 * has the "<City>, <CC>" / "<City>, <CC> (<CC>)" shape, or when its first part
 * is named by the page's own location.
 */
function isLocationSuffix(suffix: string, pageLocation: string | null): boolean {
  const trimmed = suffix.trim();
  if (/^[A-Za-z][A-Za-z .'-]{1,60},\s*[A-Z]{2}(?:\s*\([A-Z]{2}\))?$/.test(trimmed)) return true;
  const place = normalizeIdentity(trimmed.split(",")[0] ?? "");
  const location = normalizeIdentity(pageLocation ?? "");
  return place !== "" && location !== "" && (" " + location + " ").includes(" " + place + " ");
}

/**
 * Employer career-site title identity. Alert emails append the location
 * ("Role - City", "Role - City, CC (CC)") or a requisition id ("Role (REQ-123)")
 * to the posting title. Up to two such trailing suffixes are removed from the
 * expected title; nothing else is relaxed, so a different role still conflicts.
 */
export function employerTitleMatches(expected: string, actual: string, pageLocation: string | null): boolean {
  if (titleMatches(expected, actual)) return true;
  if (!normalizeIdentity(actual)) return false;
  let remaining = expected.trim();
  for (let step = 0; step < 2; step += 1) {
    const requisition = remaining.match(/^(.*\S)\s*\(\s*([A-Za-z0-9][A-Za-z0-9_./-]{2,39})\s*\)$/);
    const location = remaining.match(/^(.*\S)\s+[-\u2013\u2014|]\s+([^-\u2013\u2014|]{2,80})$/);
    if (requisition && /\d/.test(requisition[2] ?? "")) {
      remaining = requisition[1] ?? "";
    } else if (location && isLocationSuffix(location[2] ?? "", pageLocation)) {
      remaining = location[1] ?? "";
    } else {
      return false;
    }
    if (titleMatches(remaining, actual)) return true;
  }
  return false;
}

const VOID_ELEMENTS = new Set(["meta", "link", "img", "br", "hr", "input", "source", "area", "base", "col", "embed", "wbr"]);

/** The element opening at `start`: its attributes, inner HTML and end offset, with nested same-name tags balanced. */
function elementAt(html: string, start: number): { tag: string; attributes: string; inner: string; end: number } | null {
  const open = /^<([a-zA-Z][a-zA-Z0-9-]*)\b([^>]*)>/.exec(html.slice(start, start + 8_192));
  if (!open) return null;
  const tag = (open[1] ?? "").toLowerCase();
  const attributes = open[2] ?? "";
  const innerStart = start + open[0].length;
  if (VOID_ELEMENTS.has(tag) || attributes.trim().endsWith("/")) return { tag, attributes, inner: "", end: innerStart };
  const pattern = new RegExp("<(/?)" + tag + "\\b[^>]*>", "gi");
  pattern.lastIndex = innerStart;
  let depth = 1;
  for (let match = pattern.exec(html); match; match = pattern.exec(html)) {
    depth += match[1] ? -1 : 1;
    if (depth === 0) return { tag, attributes, inner: html.slice(innerStart, match.index), end: match.index + match[0].length };
  }
  return { tag, attributes, inner: html.slice(innerStart), end: html.length };
}

/** First element in `region` whose `attribute` lists `name` (itemprop="a b" lists a and b). */
function elementWithAttribute(region: string, attribute: string, name: string) {
  const pattern = new RegExp(
    "<[a-zA-Z][a-zA-Z0-9-]*\\b[^>]*\\b" + attribute + "\\s*=\\s*[\"'](?:[^\"']*\\s)?" + name + "(?:\\s[^\"']*)?[\"'][^>]*>",
    "i",
  );
  const match = pattern.exec(region);
  return match ? elementAt(region, match.index) : null;
}

function microdataValue(region: string, name: string): { text: string | null; html: string | null; scope: string | null } {
  const element = elementWithAttribute(region, "itemprop", name)
    ?? elementWithAttribute(region, "data-careersite-propertyid", name);
  if (!element) return { text: null, html: null, scope: null };
  const explicit = htmlAttribute(element.attributes, "content") ?? htmlAttribute(element.attributes, "datetime");
  if (explicit !== null) return { text: explicit.trim() || null, html: null, scope: null };
  const isScope = /\bitemscope\b/i.test(element.attributes);
  const text = htmlToPlainText(element.inner).replace(/\s+/g, " ").trim();
  return { text: text || null, html: element.inner, scope: isScope ? element.inner : null };
}

/**
 * schema.org JobPosting microdata (itemscope itemtype=".../JobPosting" with
 * itemprop title, description, hiringOrganization, datePosted, jobLocation),
 * as SAP SuccessFactors career sites publish it, converted to the JSON-LD
 * shape so one matching and completeness path serves both. A
 * `data-careersite-propertyid` field stands in for a missing itemprop.
 */
function microdataJobPostings(html: string): Record<string, unknown>[] {
  const regions: string[] = [];
  const scopePattern = /<[a-zA-Z][a-zA-Z0-9-]*\b[^>]*\bitemtype\s*=\s*["']https?:\/\/schema\.org\/JobPosting\/?["'][^>]*>/gi;
  for (const match of html.matchAll(scopePattern)) {
    const element = elementAt(html, match.index ?? 0);
    if (element) regions.push(element.inner);
  }
  return regions.map((region) => {
    const title = microdataValue(region, "title").text;
    const descriptionValue = microdataValue(region, "description");
    const description = descriptionValue.html ?? descriptionValue.text;
    const organization = microdataValue(region, "hiringOrganization");
    const employer = organization.scope ? microdataValue(organization.scope, "name").text ?? organization.text : organization.text;
    const place = microdataValue(region, "jobLocation").scope;
    const address = place ? microdataValue(place, "address").scope ?? place : null;
    const addressParts = address
      ? ["addressLocality", "addressRegion", "addressCountry"].map((key) => microdataValue(address, key).text)
      : [];
    // Career sites often publish the whole location as streetAddress ("City, CC").
    const locality = addressParts.some(Boolean)
      ? addressParts[0]
      : (address ? microdataValue(address, "streetAddress").text : null)
        ?? microdataValue(region, "location").text;
    const identifier = microdataValue(region, "identifier").text;
    return {
      "@type": "JobPosting",
      title,
      description,
      hiringOrganization: employer ? { name: employer } : null,
      datePosted: microdataValue(region, "datePosted").text,
      validThrough: microdataValue(region, "validThrough").text,
      employmentType: microdataValue(region, "employmentType").text,
      jobLocation: { address: { addressLocality: locality, addressRegion: addressParts[1] ?? null, addressCountry: addressParts[2] ?? null } },
      identifier: identifier ? { value: identifier } : null,
    };
  }).filter((posting) => Boolean(posting.title));
}

/** The employer named after the last " | " of the page `<title>` ("Role Job Details | Example Bank"). */
function documentTitleEmployer(html: string): string | null {
  const title = html.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i)?.[1];
  if (!title) return null;
  const parts = htmlToPlainText(title).split(/\s+\|\s+/);
  if (parts.length < 2) return null;
  const employer = (parts[parts.length - 1] ?? "").trim();
  if (employer.length < 2 || employer.length > 120 || /^(?:careers?|jobs?|home|job details)$/i.test(employer)) return null;
  return employer;
}

/** Page copy stating that the posting is closed or no longer available. */
const POSTING_UNAVAILABLE_TEXT = /\b(?:not available at this time|no longer (?:available|accepting applications|open)|(?:job|position|posting|vacancy) (?:has been filled|has expired|has closed|is closed|is no longer)|this (?:job|position|posting) (?:has )?(?:expired|closed))\b/i;

function findMatchingJsonLd(
  html: string,
  expected: ExpectedPostingIdentity,
  hostname: string,
): { posting: Record<string, unknown>; employer: string; title: string; description: string; structuredSource: "JSON_LD" | "MICRODATA" } | JobContentResult | null {
  const jsonLd = jsonLdJobPostings(html);
  const structuredSource = jsonLd.length ? "JSON_LD" : "MICRODATA";
  const postings = jsonLd.length ? jsonLd : microdataJobPostings(html);
  if (!postings.length) return null;
  const unknownEmployer = expectedEmployerUnknown(expected.companyName);
  const matching = postings.filter((posting) => {
    const title = stringValue(posting.title) ?? "";
    const employer = stringOrNestedName(posting.hiringOrganization) ?? "";
    return employerTitleMatches(expected.title, title, jsonLocation(posting.jobLocation))
      && (unknownEmployer || companyMatches(expected.companyName, employer, hostname));
  });
  const label = structuredSource === "JSON_LD" ? "JobPosting JSON-LD" : "JobPosting microdata";
  if (matching.length !== 1) {
    return { kind: "IDENTITY_CONFLICT", reason: matching.length === 0
      ? `No ${label} record matched ${unknownEmployer ? "the title" : "both title and employer"}.`
      : `More than one ${label} record matched the expected title and employer.` };
  }
  const posting = matching[0];
  if (!posting) return null;
  const employer = stringOrNestedName(posting.hiringOrganization) ?? "";
  const title = stringValue(posting.title) ?? "";
  const description = stringValue(posting.description) ? htmlToPlainText(stringValue(posting.description) ?? "") : "";
  const structuredId = record(posting.identifier);
  const providerId = stringValue(structuredId?.value);
  if (expected.requisitionId && providerId && expected.requisitionId !== providerId) {
    return { kind: "IDENTITY_CONFLICT", reason: "Structured requisition ID did not match the discovered posting identity." };
  }
  return { posting, employer, title, description, structuredSource };
}

function parseEmployerHtml(
  html: string,
  sourceUrl: URL,
  expected: ExpectedPostingIdentity,
  evidence: PostingSourceEvidence,
): JobContentResult {
  const matchedJsonLd = findMatchingJsonLd(html, expected, sourceUrl.hostname);
  if (matchedJsonLd && "kind" in matchedJsonLd) return matchedJsonLd;

  const h1 = findH1(html) ?? "";
  const main = cleanJobRegion(html);
  const pageText = htmlToPlainText(main);
  const title = matchedJsonLd?.title ?? h1;
  if (!matchedJsonLd && !normalizeIdentity(title)) {
    // No posting markup and no heading: a closed posting or a page this fetcher cannot read.
    if (POSTING_UNAVAILABLE_TEXT.test(htmlToPlainText(html))) {
      return { kind: "UNAVAILABLE", reason: "Employer page shows no posting and states the job is not available.", evidence };
    }
    return { kind: "BLOCKED", reason: "UNSUPPORTED_SOURCE" };
  }
  const pageLocation = matchedJsonLd
    ? jsonLocation(matchedJsonLd.posting.jobLocation)
    : pageText.match(/\bLocation\s*:\s*([^\n]{2,100})/i)?.[1]?.trim() ?? null;
  if (!employerTitleMatches(expected.title, title, pageLocation)) {
    return { kind: "IDENTITY_CONFLICT", reason: "Employer page title or employer identity did not match the discovered posting." };
  }
  // The alert card may not name the employer. The link came from the employer's
  // own alert email, so the title alone identifies the posting and the employer
  // is taken from the page (structured hiringOrganization, then the <title>
  // "| Employer" suffix); when the page names none either, identity stays unverified.
  const unknownEmployer = expectedEmployerUnknown(expected.companyName);
  const structuredEmployer = matchedJsonLd?.employer ?? "";
  const titleEmployer = unknownEmployer && !structuredEmployer ? documentTitleEmployer(html) : null;
  const companySource = structuredEmployer
    ? "EMPLOYER_PAGE_STRUCTURED_DATA"
    : titleEmployer ? "EMPLOYER_PAGE_TITLE" : unknownEmployer ? null : "DISCOVERY_CARD";
  const employer = structuredEmployer || titleEmployer || (unknownEmployer ? "" : expected.companyName);
  if (unknownEmployer) {
    if (!employer) {
      return {
        kind: "IDENTITY_CONFLICT",
        reason: "Employer page does not name its employer and the alert card named none.",
      };
    }
  } else {
    const employerVerified = companyMatches(expected.companyName, structuredEmployer, sourceUrl.hostname)
      || companyMatches(expected.companyName, pageText, sourceUrl.hostname);
    if (!employerVerified) {
      return { kind: "IDENTITY_CONFLICT", reason: "Employer page title or employer identity did not match the discovered posting." };
    }
  }

  const description = matchedJsonLd?.description || pageText;
  if (!isCompletePostingText(description)) {
    if (/\b(captcha|robot check|access denied|verify you are human)\b/i.test(pageText)) {
      return { kind: "BLOCKED", reason: "BOT_BLOCKED" };
    }
    if (/\b(sign in|log in|create an account)\b/i.test(pageText) && words(pageText) < 100) {
      return { kind: "BLOCKED", reason: "AUTH_REQUIRED" };
    }
    return { kind: "BLOCKED", reason: "UNSUPPORTED_SOURCE" };
  }

  const location = pageLocation;
  const sourceUrlId = requisitionFromUrl(sourceUrl);
  const structuredId = matchedJsonLd ? record(matchedJsonLd.posting.identifier) : null;
  const requisitionId = stringValue(structuredId?.value) ?? sourceUrlId;
  if (expected.requisitionId && requisitionId && expected.requisitionId !== requisitionId) {
    return { kind: "IDENTITY_CONFLICT", reason: "Employer page requisition ID did not match the discovered posting identity." };
  }

  // Workplace perks ("Perks: on-site gym") are neutral, never work-mode evidence.
  const workText = neutralizeWorkplacePerkPhrases(description.toLowerCase());
  // Negated modes, equal-opportunity lines and company history do not offer hybrid/remote work.
  const offeredText = withoutNonOfferedWorkModes(workText);
  const structuredWorkplace = stringValue(matchedJsonLd?.posting.jobLocationType);
  const workplaceType = structuredWorkplace?.toUpperCase() === "TELECOMMUTE"
    ? "REMOTE"
    : structuredWorkplace
      ? normalizeWorkplaceType(structuredWorkplace)
      : /\bfully remote|remote-first|work from anywhere\b/.test(offeredText)
        ? "REMOTE"
        : /\bhybrid\b/.test(offeredText) ? "HYBRID"
          // Only an explicit on-site statement, never a noun modifier ("on-site training").
          : findExplicitOnsiteStatement(workText, workText, { singapore: isSingaporeLocatedJob(location, workText), location }) !== null
            || hasOnsiteWorkModeValue(workText)
            ? "ONSITE"
            : "UNKNOWN";
  const jsonLdEmploymentType = matchedJsonLd?.posting.employmentType;
  const employmentType = Array.isArray(jsonLdEmploymentType)
    ? jsonLdEmploymentType.map(stringValue).filter((item): item is string => Boolean(item)).join(", ") || null
    : stringValue(jsonLdEmploymentType);
  const posting: VerifiedPosting = {
    title,
    companyName: employer,
    description,
    requisitionId,
    canonicalUrl: stringValue(matchedJsonLd?.posting.url) ?? sourceUrl.toString(),
    applyUrl: extractApplyUrl(html, sourceUrl) ?? stringValue(matchedJsonLd?.posting.url),
    location,
    workplaceType,
    employmentType,
    compensationRaw: matchedJsonLd ? jsonLdSalary(matchedJsonLd.posting.baseSalary) : null,
    publishedAt: matchedJsonLd ? isoDate(matchedJsonLd.posting.datePosted) : null,
    updatedAt: matchedJsonLd ? isoDate(matchedJsonLd.posting.dateModified) : null,
    expiresAt: matchedJsonLd ? isoDate(matchedJsonLd.posting.validThrough) : null,
    availability: "UNKNOWN",
    rawPayload: {
      title,
      companyName: employer,
      // Where companyName came from, and whether it was checked against the alert card.
      companySource,
      employerIdentityCheck: unknownEmployer ? "TITLE_ONLY_EXPECTED_EMPLOYER_UNKNOWN" : "VERIFIED_AGAINST_DISCOVERY_CARD",
      requisitionId,
      sourceUrl: sourceUrl.toString(),
      responseHash: evidence.responseHash,
      description,
      structuredJobPosting: matchedJsonLd?.posting ?? null,
      structuredJobPostingSource: matchedJsonLd?.structuredSource ?? null,
    },
  };
  return makeCompleteResult(posting, {
    key: "EMPLOYER_WEBSITE",
    sourceUrl: sourceUrl.toString(),
    canonicalUrl: posting.canonicalUrl,
    requisitionId,
    providerKey: sourceUrl.hostname,
  }, evidence);
}

/** The outcome of a read that stopped on an error before or while requesting. Never a rejection of the posting. */
function failureForFetchError(error: unknown): JobContentResult {
  if (error instanceof LinkedInPostingUrlError) return { kind: "BLOCKED", reason: "LINKEDIN_NOT_REQUESTED" };
  if (error instanceof EmailTrackingPostingUrlError) return { kind: "BLOCKED", reason: "TRACKING_LINK_NOT_REQUESTED" };
  if (error instanceof UnsafePostingUrlError) return { kind: "BLOCKED", reason: "UNSAFE_REDIRECT" };
  if (error instanceof PostingHostStoppedError) {
    return {
      kind: "RETRYABLE_FAILURE",
      reason: error.message,
      hostPause: { host: error.host, retryAfterMs: error.retryAfterMs },
    };
  }
  return { kind: "RETRYABLE_FAILURE", reason: error instanceof Error ? error.message : String(error) };
}

export function failureForStatus(response: SafeHttpResponse, evidence: PostingSourceEvidence, now: Date): JobContentResult | null {
  if (response.status === 401) return { kind: "BLOCKED", reason: "AUTH_REQUIRED" };
  if (response.status === 403) {
    const body = response.body.toString("utf8");
    return { kind: "BLOCKED", reason: /\b(captcha|robot|bot detection|verify you are human)\b/i.test(body) ? "BOT_BLOCKED" : "AUTH_REQUIRED" };
  }
  if (response.status === 404 || response.status === 410) {
    return { kind: "UNAVAILABLE", reason: "The exact posting URL returned HTTP " + response.status + ".", evidence };
  }
  if (response.status === 429) {
    const retryAt = retryAfter(response.headers, now);
    return {
      kind: "RETRYABLE_FAILURE",
      reason: "Posting provider rate limited the request.",
      retryAfter: retryAt,
      // fetchSafe has stopped the host for the rest of the run; the task waits without using an attempt.
      hostPause: {
        host: new URL(response.url).hostname.toLowerCase(),
        retryAfterMs: retryAt ? Math.max(0, new Date(retryAt).getTime() - now.getTime()) : null,
      },
    };
  }
  if (response.status >= 500 || response.status === 408) {
    return { kind: "RETRYABLE_FAILURE", reason: "Posting provider returned HTTP " + response.status + "." };
  }
  if (response.status < 200 || response.status >= 300) {
    return { kind: "BLOCKED", reason: "UNSUPPORTED_SOURCE" };
  }
  return null;
}

function nextUtcMidnight(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();
}

function linkedInWorkplaceType(location: string | undefined): VerifiedPosting["workplaceType"] {
  const match = location?.match(/\((remote|hybrid|on-?site)\)/i)?.[1]?.toLowerCase();
  if (match === "remote") return "REMOTE";
  if (match === "hybrid") return "HYBRID";
  if (match === "onsite" || match === "on-site") return "ONSITE";
  return "UNKNOWN";
}

/**
 * Publication date from a SearchAPI LinkedIn detail's posted_at: an absolute date
 * as given, or relative text ("2 weeks ago") converted against the response time
 * with its precision recorded. Reposted ages and unreadable text give null.
 */
export function linkedInDetailPublishedAt(
  postedAt: string | undefined,
  retrievedAt: string,
): { iso: string; derivation: PostingDateDerivation } | null {
  if (!postedAt) return null;
  const absolute = parseAbsoluteSourceDate(postedAt);
  if (absolute) {
    if (new Date(absolute.iso).getTime() > new Date(retrievedAt).getTime()) return null;
    return { iso: absolute.iso, derivation: { basis: "ABSOLUTE_SOURCE_DATE", precision: absolute.precision, source_text: absolute.sourceText, anchor_at: null } };
  }
  const relative = parseRelativePostedText(postedAt, retrievedAt);
  if (!relative || relative.kind !== "POSTED") return null;
  return { iso: relative.iso, derivation: relative.derivation };
}

async function fetchLinkedInPosting(
  requestedUrl: string,
  jobId: string,
  expected: ExpectedPostingIdentity,
  linkedInJobDetails: NonNullable<PostingFetcherDependencies["linkedInJobDetails"]>,
  now: Date,
): Promise<JobContentResult> {
  const canonicalUrl = linkedInJobUrl(jobId);
  const result = await linkedInJobDetails(jobId);
  if (result.kind === "BUDGET_EXHAUSTED") {
    return { kind: "RETRYABLE_FAILURE", reason: result.reason, retryAfter: nextUtcMidnight(now) };
  }
  if (result.kind === "FAILED") {
    if (result.retryable) return { kind: "RETRYABLE_FAILURE", reason: result.reason };
    return {
      kind: "UNAVAILABLE",
      reason: result.reason,
      evidence: {
        requestedUrl,
        resolvedUrl: canonicalUrl,
        redirectHistory: [],
        retrievedAt: now.toISOString(),
        httpStatus: result.httpStatus ?? 404,
        contentType: "application/json",
        responseHash: contentHash(result.reason),
      },
    };
  }
  const detail = result.data;
  if (!titleMatches(expected.title, detail.title) || !companyMatches(expected.companyName, detail.company_name, "linkedin.com")) {
    return { kind: "IDENTITY_CONFLICT", reason: "LinkedIn job title or employer did not match the discovered posting." };
  }
  if (expected.requisitionId && expected.requisitionId !== jobId) {
    return { kind: "IDENTITY_CONFLICT", reason: "LinkedIn job id did not match the expected posting identity." };
  }
  const description = stripHtmlToText(detail.description);
  if (!isCompletePostingText(description)) return { kind: "BLOCKED", reason: "UNSUPPORTED_SOURCE" };
  const published = linkedInDetailPublishedAt(detail.posted_at, result.evidence.retrievedAt);
  const posting: VerifiedPosting = {
    title: detail.title,
    companyName: detail.company_name,
    description,
    requisitionId: jobId,
    canonicalUrl,
    applyUrl: canonicalUrl,
    location: detail.location ?? null,
    workplaceType: linkedInWorkplaceType(detail.location),
    employmentType: detail.employment_type ?? null,
    compensationRaw: detail.salary ?? null,
    // LinkedIn reports relative ages ("2 weeks ago"); they are converted against the
    // response time and recorded as approximate. A "Reposted" age is not a publication date.
    publishedAt: published?.iso ?? null,
    updatedAt: null,
    expiresAt: null,
    availability: "UNKNOWN",
    rawPayload: result.raw,
    ...(published ? { date_derivations: { publishedAt: published.derivation } } : {}),
  };
  return makeCompleteResult(posting, {
    key: "LINKEDIN",
    sourceUrl: requestedUrl,
    canonicalUrl,
    requisitionId: jobId,
    providerKey: "searchapi",
  }, {
    requestedUrl,
    resolvedUrl: result.evidence.requestUrl,
    redirectHistory: [],
    retrievedAt: result.evidence.retrievedAt,
    httpStatus: result.evidence.httpStatus,
    contentType: "application/json",
    responseHash: result.evidence.responseHash,
  });
}

export async function fetchJobContent(
  requestedUrl: string | null | undefined,
  expected: ExpectedPostingIdentity,
  dependencies: PostingFetcherDependencies = {},
): Promise<JobContentResult> {
  const direct = await fetchJobContentDirect(requestedUrl, expected, dependencies);
  return withEmployerBoardFallback(direct, requestedUrl, expected, dependencies);
}

/**
 * LinkedIn shows job pages only to signed-in browsers, so from CI the direct fetch ends
 * BLOCKED (or a transient failure). Without SearchAPI, the employer's public ATS board is
 * tried for the same job. A lookup that finds nothing reports its own specific BLOCKED
 * reason; a lookup that fails operationally stays retryable. Identity conflicts and removed
 * postings from the direct fetch are kept as they are.
 */
async function withEmployerBoardFallback(
  direct: JobContentResult,
  requestedUrl: string | null | undefined,
  expected: ExpectedPostingIdentity,
  dependencies: PostingFetcherDependencies,
): Promise<JobContentResult> {
  if (!dependencies.employerBoardFallback || dependencies.linkedInJobDetails || !requestedUrl) return direct;
  if (direct.kind !== "BLOCKED" && direct.kind !== "RETRYABLE_FAILURE") return direct;
  let decodedUrl: string | null;
  try {
    decodedUrl = parseHttpUrl(decodeTrackingWrapper(requestedUrl)).toString();
  } catch {
    decodedUrl = null;
  }
  const linkedInJobId = linkedInJobIdFromUrl(decodedUrl);
  if (!linkedInJobId) return direct;
  const fallback = await dependencies.employerBoardFallback({
    requestedUrl,
    linkedInJobId,
    expected,
    now: dependencies.now?.() ?? new Date(),
  }, dependencies);
  if (fallback.kind !== "BLOCKED") return fallback;
  const linkedInOutcome = direct.kind === "BLOCKED" ? direct.reason : `retryable (${direct.reason})`;
  return {
    kind: "BLOCKED",
    reason: fallback.reason,
    detail: [fallback.detail, `LinkedIn page: ${linkedInOutcome}`].filter(Boolean).join("; "),
  };
}

async function fetchJobContentDirect(
  requestedUrl: string | null | undefined,
  expected: ExpectedPostingIdentity,
  dependencies: PostingFetcherDependencies,
): Promise<JobContentResult> {
  if (!requestedUrl || !requestedUrl.trim()) return { kind: "BLOCKED", reason: "MISSING_POSTING_URL" };

  const now = dependencies.now?.() ?? new Date();
  if (dependencies.linkedInJobDetails) {
    let decodedUrl: string | null = null;
    try {
      decodedUrl = parseHttpUrl(decodeTrackingWrapper(requestedUrl)).toString();
    } catch {
      decodedUrl = null;
    }
    const linkedInJobId = linkedInJobIdFromUrl(decodedUrl);
    if (linkedInJobId) {
      return fetchLinkedInPosting(requestedUrl, linkedInJobId, expected, dependencies.linkedInJobDetails, now);
    }
  }
  let sourceUrl: URL;
  let atsAddress: AtsPostingAddress | null;
  let fetched: { response: SafeHttpResponse; redirects: string[] };
  try {
    sourceUrl = parseHttpUrl(decodeTrackingWrapper(requestedUrl));
    atsAddress = atsPostingAddress(sourceUrl);
    const directLever = /(?:^|\.)jobs\.lever\.co$/i.test(sourceUrl.hostname);
    if (directLever) {
      fetched = { response: { status: 200, headers: {}, body: Buffer.alloc(0), url: sourceUrl.toString() }, redirects: [] };
    } else if (atsAddress?.key === "ASHBY") {
      fetched = await fetchAshbyBoard(atsAddress, requestedUrl, dependencies, now);
    } else {
      fetched = await fetchSafe(atsAddress?.apiUrl ?? requestedUrl, dependencies, now);
    }
  } catch (error) {
    return failureForFetchError(error);
  }

  const { response, redirects } = fetched;
  const evidence = postingEvidence(requestedUrl, response, redirects, now);
  const contentType = (header(response.headers, "content-type") ?? "").toLowerCase();
  const isLever = /(?:^|\.)jobs\.lever\.co$/i.test(sourceUrl.hostname);
  if (!isLever) {
    const statusFailure = failureForStatus(response, evidence, now);
    if (statusFailure) return statusFailure;
  }
  const bodyText = response.body.toString("utf8");
  if (atsAddress) {
    const apiFailure = failureForStatus(response, evidence, now);
    if (apiFailure) return apiFailure;
    try {
      const payload = parseBoundedJson(bodyText);
      return atsAddress.key === "ASHBY"
        ? parseAshbyPosting(payload, atsAddress, sourceUrl, expected, evidence)
        : parseGreenhousePosting(payload, atsAddress, sourceUrl, expected, evidence);
    } catch {
      return { kind: "BLOCKED", reason: "UNSUPPORTED_SOURCE" };
    }
  }
  if (isLever) {
    const path = sourceUrl.pathname.split("/").filter(Boolean);
    if (path.length < 2) return { kind: "BLOCKED", reason: "UNSUPPORTED_SOURCE" };
    const apiUrl = new URL(
      "https://api.lever.co/v0/postings/" + encodeURIComponent(path[0] ?? "") + "/" + encodeURIComponent(path[1] ?? ""),
    );
    apiUrl.searchParams.set("mode", "json");
    let apiFetched: { response: SafeHttpResponse; redirects: string[] };
    try {
      apiFetched = await fetchSafe(apiUrl.toString(), dependencies, now);
    } catch (error) {
      return failureForFetchError(error);
    }
    const apiEvidence = postingEvidence(requestedUrl, apiFetched.response, [...redirects, ...apiFetched.redirects], now);
    const apiFailure = failureForStatus(apiFetched.response, apiEvidence, now);
    if (apiFailure) return apiFailure;
    try {
      const payload = record(parseBoundedJson(apiFetched.response.body.toString("utf8")));
      if (!payload) return { kind: "BLOCKED", reason: "UNSUPPORTED_SOURCE" };
      return parseLeverPosting(payload, sourceUrl, expected, apiEvidence);
    } catch {
      return { kind: "BLOCKED", reason: "UNSUPPORTED_SOURCE" };
    }
  }

  if (!contentType.includes("text/html") && !contentType.includes("application/ld+json")) {
    return { kind: "BLOCKED", reason: "UNSUPPORTED_SOURCE" };
  }
  return parseEmployerHtml(bodyText, new URL(response.url), expected, evidence);
}
