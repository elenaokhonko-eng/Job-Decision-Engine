/** What the network guard of the production run lets through (pure; installed by networkGuard.ts). */
import { isLinkedInHostname } from "../../platform/security/index.js";

/** The same value as NETWORK_BLOCKED_EXIT_CODE of the stop rules (a test compares them). */
export const GUARD_EXIT_CODE = 97;
export const PROVIDER_HOST = "generativelanguage.googleapis.com";

export function allowedEmbeddingPaths(model: string): ReadonlySet<string> {
  const name = model.replace(/^models\//, "");
  return new Set(["v1", "v1beta", "v1alpha"].flatMap((version) =>
    [`/${version}/models/${name}:embedContent`, `/${version}/models/${name}:batchEmbedContents`]));
}

export function isAllowedRequest(url: URL, method: string, paths: ReadonlySet<string>): boolean {
  return url.protocol === "https:" && url.hostname === PROVIDER_HOST && url.port === "" && url.username === "" &&
    method.toUpperCase() === "POST" && paths.has(url.pathname);
}

/** Set by the run command only (never read from the caller's environment): the posting-page hosts the owner approved. */
export const PAGE_HOSTS_ENV = "JDE_RUN_GUARD_PAGE_HOSTS";
export const PAGE_REQUEST_CAP_ENV = "JDE_RUN_GUARD_PAGE_REQUEST_CAP";
/** One read, plus up to five redirect hops (the reader's own limit). */
export const PAGE_REQUESTS_PER_READ = 6;
const MAX_PAGE_REQUEST_CAP = 6000;

export class PageHostListError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PageHostListError";
  }
}

/** A plain DNS name with at least two labels; the last label has a letter, so an IPv4 literal is not one. */
const DNS_NAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** Loopback names a TEST may allow; the run command and the guard never do. */
const TEST_ONLY_LOOPBACK = new Set(["localhost", "127.0.0.1"]);

export interface PageHostOptions {
  /** Tests of the pure rules only: also accepts localhost and 127.0.0.1. Nothing the run command reads sets it. */
  readonly allowLoopbackForTest?: boolean;
}

/**
 * Checks a host list and returns it lowercased and without duplicates; throws PageHostListError for an empty list or an
 * entry that is LinkedIn (any subdomain, lnkd.in and the CDN included), an IP literal, localhost, the provider host or
 * anything but a plain DNS name (no scheme, port, path, wildcard or space). The messages never repeat the entry.
 */
export function validatePageHosts(hosts: readonly string[], options: PageHostOptions = {}): string[] {
  if (!hosts.length) throw new PageHostListError("The page host list is empty.");
  const result = new Set<string>();
  hosts.forEach((raw, index) => {
    const host = raw.trim().toLowerCase();
    const at = `Page host ${index + 1}`;
    if (options.allowLoopbackForTest && TEST_ONLY_LOOPBACK.has(host)) {
      result.add(host);
      return;
    }
    if (isLinkedInHostname(host)) throw new PageHostListError(`${at} is a LinkedIn host; LinkedIn is never requested.`);
    if (host === PROVIDER_HOST) throw new PageHostListError(`${at} is the provider host.`);
    if (!DNS_NAME.test(host)) throw new PageHostListError(`${at} is not a plain DNS name (no IP address, localhost, port, path, wildcard or scheme).`);
    result.add(host);
  });
  return [...result];
}

/** The cap value of the guard's environment: a whole number, at least one read's worth, at most a fixed ceiling. */
export function parsePageRequestCap(value: string): number {
  if (!/^[1-9]\d{0,5}$/.test(value) || Number(value) > MAX_PAGE_REQUEST_CAP) {
    throw new PageHostListError(`The page request cap must be a whole number from 1 to ${MAX_PAGE_REQUEST_CAP}.`);
  }
  return Number(value);
}

/**
 * A page read the owner approved: GET over https (so an https to http redirect hop is refused too) on a host that EXACTLY equals a listed one (no suffix or wildcard
 * match), default port, no credentials. A redirect hop is another request and is asked again.
 */
export function isAllowedPageRead(url: URL, method: string, hosts: ReadonlySet<string>): boolean {
  return url.protocol === "https:" && hosts.has(url.hostname) && url.port === "" &&
    url.username === "" && url.password === "" && method.toUpperCase() === "GET";
}

/** What the guard prints after a page request settles: the status, "redirect <status>" for a 3xx, or "error <class name>" (never a message). */
export function pageReadOutcome(result: { readonly status: number } | { readonly error: unknown }): string {
  if ("status" in result) return result.status >= 300 && result.status < 400 ? `redirect ${result.status}` : String(result.status);
  const name = result.error instanceof Error ? result.error.name : "";
  return `error ${/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(name) ? name : "Error"}`;
}

/** The most of a page body the guard reads (2 MiB); more is a failed read, reason "body too large". */
export const PAGE_BODY_MAX_BYTES = 2 * 1024 * 1024;

/** The reader's own limit of redirect hops (src/platform/security/linkedInRequests.ts); a sixth 3xx makes it throw. */
export const PAGE_REDIRECT_HOP_LIMIT = 5;
const PAGE_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export type PageResponseVerdict =
  /** A 2xx: the final response; the guard reads a clone of its body before it goes back to the reader. */
  | { readonly kind: "final" }
  /** A 3xx whose Location is an approved page read: only a hop, the next request is judged on its own. */
  | { readonly kind: "hop"; readonly next: string }
  /** The read failed: the run stops before the reader can store anything for the job. `reason` is the report's class. */
  | { readonly kind: "failed"; readonly reason: string };

/**
 * Judges the response to an allowed page request. The reader follows redirects itself (one request per hop), so a 3xx
 * with a Location that is itself an approved page read is a hop; any other 3xx (no Location, not http(s), a host that
 * is not listed or LinkedIn, a sixth hop) and any non-2xx final status is a failed read.
 */
export function judgePageResponse(
  requestUrl: URL,
  status: number,
  location: string | null,
  hosts: ReadonlySet<string>,
  priorHops: number,
): PageResponseVerdict {
  if (status >= 200 && status < 300) return { kind: "final" };
  if (!PAGE_REDIRECT_STATUSES.has(status) || location === null) return { kind: "failed", reason: `HTTP ${status}` };
  let next: URL;
  try {
    next = new URL(location, requestUrl);
  } catch {
    return { kind: "failed", reason: "redirect blocked" };
  }
  if (!isAllowedPageRead(next, "GET", hosts)) return { kind: "failed", reason: "redirect blocked" };
  if (priorHops >= PAGE_REDIRECT_HOP_LIMIT) return { kind: "failed", reason: "redirect limit exceeded" };
  return { kind: "hop", next: next.href };
}

/** The report's class for a request or a body read that threw: an abort or timeout, or a network or body error. */
export function pageFailureReason(error: unknown, phase: "request" | "body"): string {
  const name = error instanceof Error ? error.name : "";
  if (name === "BodyTooLargeError") return "body too large";
  if (name === "AbortError" || name === "TimeoutError") return "timeout";
  return phase === "body" ? "body error" : "network error";
}

/**
 * Why a stored link cannot be approved with --allow-page-hosts, or null when it can. The guard allows https on a plain DNS
 * name at the default port only, so a job whose link is anything else can never be read in a run with approved hosts.
 */
export function pageLinkIssue(link: string): string | null {
  let url: URL;
  try {
    url = new URL(link.trim());
  } catch {
    return "not a URL";
  }
  if (url.protocol !== "https:") return "http (not https)";
  if (url.port !== "") return "port";
  if (url.username !== "" || url.password !== "") return "credentials";
  if (url.hostname.endsWith(".")) return "trailing dot";
  if (url.hostname.startsWith("[") || /^[\d.]+$/.test(url.hostname)) return "IP address";
  try {
    validatePageHosts([url.hostname]);
  } catch {
    return "not a plain host name";
  }
  return null;
}
