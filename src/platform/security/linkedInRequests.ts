/**
 * No automated request goes to LinkedIn (owner decision). This is the one list of LinkedIn's hosts and the
 * guard every outbound read of a link from outside asks, before the first request and before each redirect hop.
 * The owner's own browser export (scripts/linkedin/export_saved_jobs.console.js) is not an automated request.
 */

/** The site, its country domain, its short links and its media CDN. */
export const LINKEDIN_DOMAINS: readonly string[] = ["linkedin.com", "linkedin.cn", "lnkd.in", "licdn.com"];

/** A stored link on a LinkedIn host, for SQL (`column ~* $n`). The same domains as LINKEDIN_DOMAINS. */
export const LINKEDIN_LINK_SQL_PATTERN =
  "^[[:space:]]*https?://([^/?#]*[.@])?(linkedin[.]com|linkedin[.]cn|lnkd[.]in|licdn[.]com)[.]*(:[0-9]*)?([/?#]|$)";

export function isLinkedInHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  return LINKEDIN_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

/** False for a value that is not an absolute URL: there is nothing to request. */
export function isLinkedInUrl(value: string | URL): boolean {
  try {
    return isLinkedInHostname(new URL(value).hostname);
  } catch {
    return false;
  }
}

export class LinkedInRequestRefusedError extends Error {
  constructor() {
    // No URL in the message: a link can carry the posting's title.
    super("A LinkedIn URL is never requested automatically.");
    this.name = "LinkedInRequestRefusedError";
  }
}

export function refuseLinkedInRequest(url: string | URL): void {
  if (isLinkedInUrl(url)) throw new LinkedInRequestRefusedError();
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

/**
 * `fetch` that follows redirects itself, so that every hop is checked before it is requested. A caller that
 * passes `redirect: "manual"` gets the first response back, as with `fetch`.
 */
export async function fetchRefusingLinkedIn(input: string | URL, init: RequestInit = {}): Promise<Response> {
  let url = String(input);
  let request: RequestInit = init;
  for (let hop = 0; ; hop += 1) {
    refuseLinkedInRequest(url);
    const response = await fetch(url, { ...request, redirect: "manual" });
    if (init.redirect === "manual" || !REDIRECT_STATUSES.has(response.status)) return response;
    const location = response.headers.get("location");
    if (!location) return response;
    if (hop === MAX_REDIRECTS) throw new Error("The request exceeded the five-redirect limit.");
    const next = new URL(location, url);
    request = redirectedRequest(request, response.status, new URL(url).origin !== next.origin);
    url = next.toString();
  }
}

/** The method, body and credentials `fetch` would carry over a redirect. */
function redirectedRequest(init: RequestInit, status: number, crossOrigin: boolean): RequestInit {
  const headers = new Headers(init.headers);
  const method = (init.method ?? "GET").toUpperCase();
  const becomesGet = (status === 303 && method !== "HEAD") || ((status === 301 || status === 302) && method === "POST");
  if (becomesGet) {
    headers.delete("content-type");
    headers.delete("content-length");
  }
  if (crossOrigin) {
    headers.delete("authorization");
    headers.delete("cookie");
  }
  return { ...init, headers, ...(becomesGet ? { method: "GET", body: undefined } : {}) };
}
