/**
 * Preloaded into the worker process of the production run (`--import`), as in the rehearsal of 29 November 2026.
 * The ONLY request allowed is a POST to the provider's embedding endpoint for the configured primary embedding model.
 * Anything else (a generative call, a job page, another host, node http or https) ends the process with exit code 97
 * before it is sent, and the run stops. An allowed request may not follow a redirect.
 * Importing this file installs the guard. It imports only node builtins and its own rules, so nothing loads before it.
 */
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";

import { allowedEmbeddingPaths, GUARD_EXIT_CODE, isAllowedRequest, PROVIDER_HOST } from "./networkGuardRules.js";

function block(what: string): never {
  process.stderr.write(`NETWORK BLOCKED ${what}\n`);
  process.exit(GUARD_EXIT_CODE);
}

function install(): void {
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
