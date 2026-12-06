/**
 * Preloaded into the worker process of the production run (`--import`), as in the rehearsal of 29 November 2026.
 * The ONLY request allowed is a POST to the provider's embedding endpoint for the configured primary embedding model.
 * Anything else (a generative call, a job page, another host, node http or https) ends the process with exit code 97
 * before it is sent, and the run stops. An allowed request may not follow a redirect.
 * Only when the run command was given --allow-page-hosts and --expect-page-reads, it also sets two variables of this
 * process (hosts, request cap); then a GET to exactly one of those hosts is let through, counted, and printed as
 * "PAGE READ host=<host> n=<i> outcome=<status | redirect <status> | error <class>>" once the request settles (never the path). Redirects stay manual, so each hop comes back here and is checked again.
 * A page read that FAILS ends the process with 97 here, before the response goes back to the reader, so the work-mode
 * reader (which would store a failed read as a cached unknown) never gets to store anything: a fetch that throws, a final
 * non-2xx, a 2xx whose body (a clone is read here, at most 2 MiB) fails, stalls or is too large, a 3xx that is not a hop to a listed host (no Location,
 * not http(s), unlisted, LinkedIn, a sixth hop), a GET to any host not listed, and the request beyond the cap. The line
 * "NETWORK BLOCKED host=<host> page read failed: <reason>" names the class; the run reports it as STOPPED: page read failed.
 * Importing this file installs the guard. It imports only node builtins and its own rules, so nothing loads before it.
 */
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";

import {
  allowedEmbeddingPaths,
  GUARD_EXIT_CODE,
  isAllowedPageRead,
  isAllowedRequest,
  judgePageResponse,
  PAGE_BODY_MAX_BYTES,
  pageFailureReason,
  PAGE_HOSTS_ENV,
  PAGE_REQUEST_CAP_ENV,
  pageReadOutcome,
  parsePageRequestCap,
  PROVIDER_HOST,
  validatePageHosts,
} from "./networkGuardRules.js";

function block(what: string): never {
  process.stderr.write(`NETWORK BLOCKED ${what}\n`);
  process.exit(GUARD_EXIT_CODE);
}

/** The approved page hosts and the request cap, or null when the run command set neither. Invalid settings block. */
function pageReadSettings(): { hosts: ReadonlySet<string>; cap: number } | null {
  const hosts = process.env[PAGE_HOSTS_ENV];
  const cap = process.env[PAGE_REQUEST_CAP_ENV];
  if (hosts === undefined && cap === undefined) return null;
  try {
    if (hosts === undefined || cap === undefined) throw new Error("both settings are needed");
    return { hosts: new Set(validatePageHosts(hosts.split(","))), cap: parsePageRequestCap(cap) };
  } catch {
    return block("page-read settings invalid");
  }
}

/** A page read failed: the process ends here, before the reader gets a response, so nothing is stored for the job. */
function pageReadFailed(host: string, reason: string): never {
  return block(`host=${host} page read failed: ${reason}`);
}

const PAGE_BODY_TIMEOUT_MS = 20_000;

/** Reads a clone of a 2xx body to the end (at most PAGE_BODY_MAX_BYTES), so that an error, a stall or an oversize body ends the run instead of reaching the reader. */
async function readBodyClone(response: Response): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("body read timed out"), { name: "TimeoutError" })), PAGE_BODY_TIMEOUT_MS);
  });
  const reader = response.clone().body?.getReader();
  if (!reader) return;
  const drain = async (): Promise<void> => {
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      bytes += value.byteLength;
      if (bytes > PAGE_BODY_MAX_BYTES) {
        void reader.cancel().catch(() => undefined);
        throw Object.assign(new Error("body too large"), { name: "BodyTooLargeError" });
      }
    }
  };
  try {
    await Promise.race([drain(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function install(): void {
  const pageReads = pageReadSettings();
  let pageRequests = 0;
  // The hops of a redirect chain, by the URL the reader will ask next: how many 3xx came before it.
  const hopsBefore = new Map<string, number>();
  const paths = allowedEmbeddingPaths(process.env.EMBEDDING_PRIMARY_MODEL || "gemini-embedding-001");
  const realFetch = globalThis.fetch;
  globalThis.fetch = function guardedFetch(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) {
    let url: URL;
    try {
      url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    } catch {
      return block("host=unreadable");
    }
    const method = String(init?.method ?? (typeof input === "object" && "method" in input ? input.method : "GET"));
    // The path is printed only for the provider host; for any other host only the host name is.
    if (pageReads && isAllowedPageRead(url, method, pageReads.hosts)) {
      pageRequests += 1;
      if (pageRequests > pageReads.cap) return pageReadFailed(url.hostname, "request cap exceeded");
      const host = url.hostname;
      const n = pageRequests;
      const priorHops = hopsBefore.get(url.href) ?? 0;
      hopsBefore.delete(url.href);
      const settled = (outcome: string) => process.stderr.write(`PAGE READ host=${host} n=${n} outcome=${outcome}
`);
      // The reader follows redirects itself, one request per hop, so every hop is asked here again. Never "follow".
      const redirect = init?.redirect === "error" ? "error" : "manual";
      return (async () => {
        let response: Response;
        try {
          response = await realFetch.call(globalThis, input, { ...init, redirect });
        } catch (error) {
          settled(pageReadOutcome({ error }));
          return pageReadFailed(host, pageFailureReason(error, "request"));
        }
        settled(pageReadOutcome({ status: response.status }));
        const verdict = judgePageResponse(url, response.status, response.headers.get("location"), pageReads.hosts, priorHops);
        if (verdict.kind === "failed") return pageReadFailed(host, verdict.reason);
        if (verdict.kind === "hop") {
          hopsBefore.set(verdict.next, priorHops + 1);
          return response;
        }
        try {
          await readBodyClone(response);
        } catch (error) {
          return pageReadFailed(host, pageFailureReason(error, "body"));
        }
        return response;
      })();
    }
    // With page reads approved, a GET to any other web host (a redirect hop that was not listed) is a failed page read.
    if (pageReads && method.toUpperCase() === "GET" && url.hostname !== PROVIDER_HOST && (url.protocol === "https:" || url.protocol === "http:")) {
      return pageReadFailed(url.hostname, "host not listed");
    }
    if (!isAllowedRequest(url, method, paths)) {
      return block(`host=${url.hostname} method=${method.toUpperCase()}${url.hostname === PROVIDER_HOST ? ` path=${url.pathname}` : ""}`);
    }
    return realFetch.call(globalThis, input, { ...init, redirect: "error" });
  } as typeof fetch;
  for (const [name, module] of [["http", http], ["https", https]] as const) {
    (module as { request: unknown }).request = () => block(`${name}.request`);
    (module as { get: unknown }).get = () => block(`${name}.get`);
  }
  syncBuiltinESMExports();
}

install();
