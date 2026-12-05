/**
 * Preloaded into the worker process of the production run (`--import`), as in the rehearsal of 29 November 2026.
 * The ONLY request allowed is a POST to the provider's embedding endpoint for the configured primary embedding model.
 * Anything else (a generative call, a job page, another host, node http or https) ends the process with exit code 97
 * before it is sent, and the run stops. An allowed request may not follow a redirect.
 * Only when the run command was given --allow-page-hosts and --expect-page-reads, it also sets two variables of this
 * process (hosts, request cap); then a GET to exactly one of those hosts is let through, counted, and printed as
 * "PAGE READ host=<host> n=<i> outcome=<status | redirect <status> | error <class>>" once the request settles (never the path). Redirects stay manual, so each hop comes back here and is checked again.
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

function install(): void {
  const pageReads = pageReadSettings();
  let pageRequests = 0;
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
      if (pageRequests > pageReads.cap) return block(`page request cap of ${pageReads.cap} exceeded host=${url.hostname}`);
      const host = url.hostname;
      const n = pageRequests;
      const settled = (outcome: string) => process.stderr.write(`PAGE READ host=${host} n=${n} outcome=${outcome}\n`);
      // The reader follows redirects itself, one request per hop, so every hop is asked here again. Never "follow".
      const redirect = init?.redirect === "error" ? "error" : "manual";
      return realFetch.call(globalThis, input, { ...init, redirect }).then(
        (response) => { settled(pageReadOutcome({ status: response.status })); return response; },
        (error: unknown) => { settled(pageReadOutcome({ error })); throw error; },
      );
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
