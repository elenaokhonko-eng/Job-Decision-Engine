import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { parseRunArguments, readIdList } from "../../app/productionRun/arguments.js";
import { assertCheckoutAtCommit, assertNoEnvFiles, assertPrivateFolder, CHECKOUT_ROOT } from "../../app/productionRun/checkout.js";
import { runProductionRun, type RunDependencies } from "../../app/productionRun/run.js";
import { KNOWN_PRODUCTION_BRANCH_ID } from "../../db/migrationTarget.js";
import { STAGE1_3_STAGING_IDENTITY_EXPECTATIONS } from "../../db/stagingDatabaseIdentity.js";

// Everything the production run refuses before it opens a connection, and the network guard in a real process.
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "production-run-refusals-"));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

const write = (name: string, content: string) => {
  const file = path.join(temp, `${randomUUID()}-${name}`);
  fs.writeFileSync(file, content);
  return file;
};

const rated = write("rated.json", JSON.stringify({ yes: [] }));
const COMMIT = "a".repeat(40);
const REPLAY = "postgres://someone:secret-value@127.0.0.1:1/none";
const env = { REPLAY_DATABASE_URL: REPLAY, GEMINI_API_KEY: "dummy-not-a-key" };

const base = (over: Record<string, string | null> = {}, extra: string[] = []): string[] => {
  const values: Record<string, string | null> = {
    target: "replay", "expect-branch": "br-test-replay", commit: COMMIT, "stage3-preferences": "1".repeat(12),
    "lane-intent-preferences": "2".repeat(12), "rated-yes-file": rated, ...over,
  };
  return [...Object.entries(values).filter(([, value]) => value !== null).map(([key, value]) => `--${key}=${value}`), ...extra];
};

describe("command line", () => {
  const refusal = (argv: string[], environment: Record<string, string> = env) => {
    try {
      parseRunArguments(argv, environment);
    } catch (error) {
      return (error as Error).message;
    }
    return "accepted";
  };

  it("accepts page hosts and a count with --apply, lowercased", () => {
    expect(parseRunArguments(base({ "log-dir": temp, "allow-page-hosts": "Pages.Example.Test, jobs.example.test", "expect-page-reads": "5" }, ["--apply"]), env))
      .toMatchObject({ apply: true, pageReads: { hosts: ["pages.example.test", "jobs.example.test"], expected: 5 } });
    expect(parseRunArguments(base({ "log-dir": temp }, ["--apply"]), env)).toMatchObject({ pageReads: null });
  });

  it("accepts a complete replay plan", () => {
    expect(parseRunArguments(base(), env)).toMatchObject({ target: "replay", apply: false, includeNormalize: false, maxPasses: 60 });
  });

  it.each([
    ["no target", base({ target: null }), "--target replay|production is required"],
    ["another target", base({ target: "staging" }), "--target replay|production is required"],
    ["no expected branch", base({ "expect-branch": null }), "--expect-branch"],
    ["a branch that is no branch id", base({ "expect-branch": "main" }), "beginning with br-"],
    ["the production branch as a replay", base({ "expect-branch": KNOWN_PRODUCTION_BRANCH_ID }), "production branch"],
    ["no commit", base({ commit: null }), "--commit"],
    ["a short commit", base({ commit: "abc1234" }), "full 40 character"],
    ["no stage3 revision", base({ "stage3-preferences": null }), "--stage3-preferences"],
    ["no lane intent revision", base({ "lane-intent-preferences": null }), "--lane-intent-preferences"],
    ["a revision too short to identify", base({ "stage3-preferences": "abc" }), "at least 12"],
    ["no rated-yes file", base({ "rated-yes-file": null }), "--rated-yes-file"],
    ["apply without a log folder", base({}, ["--apply"]), "--apply needs --log-dir"],
    ["plan and apply", base({ "log-dir": temp }, ["--apply", "--plan"]), "not both"],
    ["an unknown flag", base({}, ["--force"]), "not a known option"],
    ["a flag given twice", base({}, ["--target=production"]), "given twice"],
    ["production flags on a replay", base({}, ["--confirm-production"]), "belong to --target production"],
    ["zero passes", base({ "max-passes": "0" }), "--max-passes"],
    ["page hosts without --apply", base({ "allow-page-hosts": "pages.example.test", "expect-page-reads": "1" }), "only valid with --apply"],
    ["page hosts with --include-normalize", base({ "log-dir": temp, "allow-page-hosts": "pages.example.test", "expect-page-reads": "1" }, ["--apply", "--include-normalize"]), "must not be combined with --allow-page-hosts"],
    ["page hosts without the count", base({ "log-dir": temp, "allow-page-hosts": "pages.example.test" }, ["--apply"]), "together or not at all"],
    ["the count without page hosts", base({ "log-dir": temp, "expect-page-reads": "1" }, ["--apply"]), "together or not at all"],
    ["a zero page-read count", base({ "log-dir": temp, "allow-page-hosts": "pages.example.test", "expect-page-reads": "0" }, ["--apply"]), "--expect-page-reads"],
    ["a count that is no number", base({ "log-dir": temp, "allow-page-hosts": "pages.example.test", "expect-page-reads": "two" }, ["--apply"]), "--expect-page-reads"],
    ["LinkedIn among the page hosts", base({ "log-dir": temp, "allow-page-hosts": "pages.example.test,www.linkedin.com", "expect-page-reads": "1" }, ["--apply"]), "LinkedIn host"],
    ["an IP address among the page hosts", base({ "log-dir": temp, "allow-page-hosts": "127.0.0.1", "expect-page-reads": "1" }, ["--apply"]), "not a plain DNS name"],
  ])("refuses %s", (_label, argv, message) => {
    expect(refusal(argv)).toContain(message);
  });

  it("never falls back to DATABASE_URL for a replay and refuses a differing REPLAY_BRANCH_ID", () => {
    expect(refusal(base(), { DATABASE_URL: REPLAY })).toContain("needs REPLAY_DATABASE_URL");
    expect(refusal(base(), { ...env, REPLAY_BRANCH_ID: "br-another-one" })).toContain("differs from REPLAY_BRANCH_ID");
  });

  it.each([
    ["a known production host", `postgres://a:b@${STAGE1_3_STAGING_IDENTITY_EXPECTATIONS.knownProductionHostnames[0]}/neondb`],
    ["no postgres URL", "https://example.test"],
  ])("refuses a replay URL with %s, without printing it", (_label, url) => {
    const message = refusal(base(), { REPLAY_DATABASE_URL: url });
    expect(message).toContain("not usable for a replay target");
    expect(message).not.toContain("://");
  });

  it.each([
    ["options", "options=-c%20neon.branch_id%3Dbr-test-replay"],
    ["a host override", "host=elsewhere"],
    ["a host address", "hostaddr=10.0.0.1"],
    ["a search path", "search_path=public"],
    ["a mixed-case options", "OPTIONS=-c%20x%3D1"],
  ])("refuses a connection URL with %s, on both targets, without printing its value", (_label, parameter) => {
    const url = `postgres://someone:secret-value@127.0.0.1:1/none?sslmode=require&${parameter}`;
    const message = (argv: string[], environment: Record<string, string>) => {
      try { parseRunArguments(argv, environment); } catch (error) { return (error as Error).message; }
      return "accepted";
    };
    const replay = message(base(), { ...env, REPLAY_DATABASE_URL: url });
    const direct = message(
      base({ target: "production", "expect-branch": KNOWN_PRODUCTION_BRANCH_ID }, ["--confirm-production", `--confirm-workspace=${randomUUID()}`]),
      { DATABASE_URL_UNPOOLED: url },
    );
    expect(replay).toMatch(/^REPLAY_DATABASE_URL carries the parameter /);
    expect(direct).toMatch(/^DATABASE_URL_UNPOOLED carries the parameter /);
    for (const text of [replay, direct]) expect(text).not.toMatch(/neon\.branch_id|elsewhere|10\.0\.0\.1|secret-value/);
  });

  it.each(["PGSERVICE", "PGSERVICEFILE", "PGPASSFILE", "PGHOST", "PGHOSTADDR", "PGPORT", "PGDATABASE", "PGUSER"])(
    "refuses %s in the environment on both targets, naming it and not its value",
    (variable) => {
      const message = (argv: string[], environment: Record<string, string>) => {
        try { parseRunArguments(argv, environment); } catch (error) { return (error as Error).message; }
        return "accepted";
      };
      const production = base({ target: "production", "expect-branch": KNOWN_PRODUCTION_BRANCH_ID }, ["--confirm-production", `--confirm-workspace=${randomUUID()}`]);
      const replay = message(base(), { ...env, [variable]: "secret-value" });
      const direct = message(production, { DATABASE_URL_UNPOOLED: REPLAY, [variable]: "secret-value" });
      for (const text of [replay, direct]) {
        expect(text).toContain(variable);
        expect(text).not.toContain("secret-value");
      }
    },
  );

  it("refuses an empty host on both targets, without the generic replay text", () => {
    const message = (argv: string[], environment: Record<string, string>) => {
      try { parseRunArguments(argv, environment); } catch (error) { return (error as Error).message; }
      return "accepted";
    };
    const production = base({ target: "production", "expect-branch": KNOWN_PRODUCTION_BRANCH_ID }, ["--confirm-production", `--confirm-workspace=${randomUUID()}`]);
    expect(message(base(), { ...env, REPLAY_DATABASE_URL: "postgres:///neondb" })).toMatch(/has no host/);
    expect(message(production, { DATABASE_URL_UNPOOLED: "postgres:///neondb" })).toMatch(/has no host/);
  });

  it("accepts the plain parameters of a Neon URL", () => {
    expect(parseRunArguments(base(), { ...env, REPLAY_DATABASE_URL: `${REPLAY}?sslmode=require&channel_binding=require` })).toMatchObject({ target: "replay" });
  });

  const production = (extra: string[], over: Record<string, string | null> = {}) =>
    base({ target: "production", "expect-branch": KNOWN_PRODUCTION_BRANCH_ID, ...over }, extra);
  const confirmed = ["--confirm-production", `--confirm-workspace=${randomUUID()}`];

  it("asks production for both confirmations, the known branch and the direct URL", () => {
    const direct = { DATABASE_URL_UNPOOLED: REPLAY };
    expect(refusal(production([]), direct)).toContain("--confirm-production");
    expect(refusal(production(["--confirm-production"]), direct)).toContain("--confirm-workspace");
    expect(refusal(production(confirmed, { "expect-branch": "br-test-replay" }), direct)).toContain("not the known production branch");
    expect(refusal(production(confirmed), { DATABASE_URL: REPLAY })).toContain("DATABASE_URL_UNPOOLED");
    expect(refusal(production(confirmed), { DATABASE_URL_UNPOOLED: "postgres://a:b@x-pooler.example.test/d" })).toContain("pooled");
    expect(refusal(production(confirmed), direct)).toBe("accepted");
  });

  it("reads the rating export or one id per line, and refuses anything else without printing it", () => {
    const [a, b] = [randomUUID(), randomUUID()];
    expect(readIdList(write("a.json", JSON.stringify({ yes: [a, b, a] })), "x")).toEqual([a, b]);
    expect(readIdList(write("b.txt", `# approved\r\n${a}\r\n\r\n${b} # why\r\n`), "x")).toEqual([a, b]);
    expect(readIdList(write("c.txt", ""), "x")).toEqual([]);
    for (const content of ["private words", JSON.stringify({ no: [a] }), "[1]", "{"]) {
      expect(() => readIdList(write("d", content), "rated-yes"), content).toThrow(/rated-yes file/);
    }
    expect(() => readIdList(path.join(temp, "absent"), "rated-yes")).toThrow(/cannot be read/);
  });
});

describe("checkout", () => {
  const repository = fs.mkdtempSync(path.join(temp, "repo-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", repository, ...args], { encoding: "utf8" });
  git("init", "-q");
  fs.writeFileSync(path.join(repository, ".gitignore"), "private/\n.env*\n");
  fs.writeFileSync(path.join(repository, "code.txt"), "one\n");
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", "commit", "-qm", "one");
  const head = git("rev-parse", "HEAD").trim();

  it("refuses a checkout with an env file, ignored or not, and a run started elsewhere", () => {
    expect(() => assertNoEnvFiles(repository, repository)).not.toThrow();
    expect(() => assertNoEnvFiles(repository, temp)).toThrow(/root of the checkout/);
    for (const name of [".env", ".env.local"]) {
      fs.writeFileSync(path.join(repository, name), "");
      expect(() => assertNoEnvFiles(repository, repository)).toThrow(`holds ${name};`);
      fs.rmSync(path.join(repository, name));
    }
  });

  it("refuses another commit, a changed file and a new file", () => {
    expect(() => assertCheckoutAtCommit(repository, head)).not.toThrow();
    expect(() => assertCheckoutAtCommit(repository, COMMIT)).toThrow(/not at the commit/);
    fs.writeFileSync(path.join(repository, "code.txt"), "two\n");
    expect(() => assertCheckoutAtCommit(repository, head)).toThrow(/uncommitted changes/);
    git("checkout", "-q", "--", "code.txt");
    fs.writeFileSync(path.join(repository, "new.txt"), "");
    expect(() => assertCheckoutAtCommit(repository, head)).toThrow(/uncommitted changes/);
    fs.rmSync(path.join(repository, "new.txt"));
    expect(() => assertCheckoutAtCommit(temp, head)).toThrow(/could not be read/);
  });

  it("keeps the log folder out of what git would commit", () => {
    expect(() => assertPrivateFolder(repository, path.join(repository, "private", "run"))).not.toThrow();
    expect(() => assertPrivateFolder(repository, path.join(temp, "outside"))).not.toThrow();
    expect(() => assertPrivateFolder(repository, path.join(repository, "logs"))).toThrow(/--log-dir/);
    expect(() => assertPrivateFolder(repository, repository)).toThrow(/--log-dir/);
  });
});

describe("the command before it connects", () => {
  let output: string[] = [];
  beforeEach(() => { output = []; });
  const run = async (argv: string[], environment: Record<string, string>, dependencies: RunDependencies = {}) => {
    const code = await runProductionRun(argv, environment, {
      log: (line) => output.push(line),
      inspectCheckout: () => undefined,
      readIdentity: () => { throw new Error("must not connect"); },
      ...dependencies,
    });
    return { code, text: output.join("\n") };
  };

  it("refuses an apply without the provider key, or with the placeholder", async () => {
    for (const key of ["", "MY_GEMINI_API_KEY"]) {
      output = [];
      const result = await run(base({ "log-dir": temp }, ["--apply"]), { ...env, GEMINI_API_KEY: key });
      expect(result).toMatchObject({ code: 2 });
      expect(result.text).toContain("needs GEMINI_API_KEY");
    }
  });

  it("refuses when the checkout check fails, and asks it for the commit given", async () => {
    let asked = "";
    const result = await run(base(), env, { inspectCheckout: (_root, commit) => { asked = commit; assertCheckoutAtCommit(temp, commit); } });
    expect(asked).toBe(COMMIT);
    expect(result.code).toBe(2);
    expect(result.text).toContain("could not be read with git");
  });

  it("refuses to run from another folder", async () => {
    const result = await run(base(), env, { cwd: temp });
    expect(result).toEqual({ code: 2, text: "REFUSED: Run this command from the root of the checkout." });
  });

  it("refuses a database whose identity cannot be read, printing no URL, host or password", async () => {
    const result = await run(base(), env);
    expect(result.code).toBe(2);
    expect(result.text).toContain("identity cannot be read");
    expect(result.text).not.toMatch(/secret-value|127\.0\.0\.1|postgres:/);
  });

  it("the script itself refuses without a target", () => {
    const done = spawnSync(process.execPath, ["--import", "tsx", "scripts/production_run.ts"], {
      cwd: CHECKOUT_ROOT, encoding: "utf8", env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    });
    expect(done.status).toBe(2);
    expect(`${done.stdout}${done.stderr}`).toContain("--target replay|production is required");
  }, 60_000);
});

describe("network guard in a process", () => {
  // The stub stands where the network is; the guard is loaded after it, as in the worker.
  const stub = write("stub.mjs", `globalThis.fetch = async (input, init) => {
    process.stdout.write("REACHED " + new URL(input).hostname + " redirect=" + init.redirect + "\\n");
    return new Response("{}");
  };`);
  const guard = pathToFileURL(path.join(CHECKOUT_ROOT, "src", "app", "productionRun", "networkGuard.ts")).href;
  const attempt = (code: string) => {
    const script = write("attempt.mjs", code);
    return spawnSync(process.execPath, ["--import", "tsx", "--import", pathToFileURL(stub).href, "--import", guard, script], {
      cwd: CHECKOUT_ROOT, encoding: "utf8", env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    });
  };
  const url = "https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:batchEmbedContents";

  it("lets the embedding request through and forbids it a redirect", () => {
    const done = attempt(`await fetch(${JSON.stringify(url)}, { method: "POST", body: "{}" });`);
    expect(done.status, done.stderr).toBe(0);
    expect(done.stdout).toContain("REACHED generativelanguage.googleapis.com redirect=error");
  }, 60_000);

  it.each([
    ["a posting page", `await fetch("https://jobs.example.test/posting/1");`, "host=jobs.example.test"],
    ["a generative call", `await fetch("https://generativelanguage.googleapis.com/v1beta/models/x:generateContent", { method: "POST" });`, "generateContent"],
    ["node http", `import http from "node:http"; http.get("http://jobs.example.test/");`, "http.get"],
    ["a named https import", `import { request } from "node:https"; request("https://jobs.example.test/");`, "https.request"],
  ])("ends the process with 97 on %s, even inside a catch", (_label, code, message) => {
    const done = attempt(code.replace(/await fetch\(([^;]*)\);/, "try { await fetch($1); } catch {} process.stdout.write('CARRIED ON');"));
    expect(done.status, done.stderr).toBe(97);
    expect(done.stderr).toContain(`NETWORK BLOCKED`);
    expect(done.stderr).toContain(message);
    expect(done.stdout).not.toMatch(/REACHED|CARRIED ON/);
  }, 60_000);
});

describe("network guard with approved page hosts, in a process", () => {
  // The stub stands where the network is. It answers a path "/moved" with a redirect to the host in the query.
  const stub = write("page-stub.mjs", `globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    process.stdout.write("REACHED " + url.hostname + " " + (init?.method ?? "GET") + " redirect=" + init?.redirect + "\\n");
    if (url.pathname === "/boom") { const error = new TypeError("secret message with /private/path"); throw error; }
    if (url.pathname === "/abort") throw Object.assign(new Error("secret message"), { name: "AbortError" });
    if (url.pathname === "/missing") return new Response("no", { status: 404 });
    if (url.pathname === "/server") return new Response("no", { status: 500 });
    if (url.pathname === "/notmodified") return new Response(null, { status: 304 });
    if (url.pathname === "/nolocation") return new Response(null, { status: 302 });
    if (url.pathname === "/badbody") return new Response(new ReadableStream({ pull(c) { c.error(new Error("secret body message")); } }), { status: 200 });
    if (url.pathname === "/hangbody") return new Response(new ReadableStream({ pull() { return new Promise(() => {}); } }), { status: 200 });
    if (url.pathname === "/huge") return new Response(new ReadableStream({ start(c) { for (let i = 0; i < 3; i += 1) c.enqueue(new Uint8Array(1024 * 1024)); c.close(); } }), { status: 200 });
    if (url.pathname === "/exactlimit") return new Response(new ReadableStream({ start(c) { for (let i = 0; i < 2; i += 1) c.enqueue(new Uint8Array(1024 * 1024)); c.close(); } }), { status: 200 });
    if (url.pathname === "/loop") return new Response(null, { status: 302, headers: { location: "/loop?again=" + Math.random() } });
    if (url.pathname === "/moved") return new Response(null, { status: 302, headers: { location: url.searchParams.get("to") } });
    return new Response("<html></html>");
  };`);
  const guard = pathToFileURL(path.join(CHECKOUT_ROOT, "src", "app", "productionRun", "networkGuard.ts")).href;
  const reader = pathToFileURL(path.join(CHECKOUT_ROOT, "src", "platform", "security", "linkedInRequests.ts")).href;
  const attempt = (code: string, settings: Record<string, string> = {}) => {
    const script = write("page-attempt.mjs", code);
    return spawnSync(process.execPath, ["--import", "tsx", "--import", pathToFileURL(stub).href, "--import", guard, script], {
      cwd: CHECKOUT_ROOT, encoding: "utf8", env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...settings },
    });
  };
  const approved = { JDE_RUN_GUARD_PAGE_HOSTS: "pages.example.test,news.example.test", JDE_RUN_GUARD_PAGE_REQUEST_CAP: "12" };
  const carryOn = (code: string) => `try { ${code} } catch {} process.stdout.write("CARRIED ON");`;

  it("lets an approved page read through with redirects kept manual, and prints the host and count only", () => {
    const done = attempt(`await fetch("https://pages.example.test/some/path?token=abc", { redirect: "manual" });
      await fetch("https://news.example.test/other", { redirect: "error" });
      await fetch("https://pages.example.test/third");
      await fetch("https://pages.example.test/fourth", { redirect: "follow" });`, approved);
    expect(done.status, done.stderr).toBe(0);
    expect(done.stdout).toContain("REACHED pages.example.test GET redirect=manual");
    expect(done.stdout).toContain("REACHED news.example.test GET redirect=error");
    // No redirect mode, or "follow", becomes "manual": the guard never lets a request follow a redirect itself.
    expect(done.stdout.match(/redirect=manual/g)).toHaveLength(3);
    expect(done.stdout).not.toContain("redirect=follow");
    expect(done.stdout).not.toContain("redirect=undefined");
    expect(done.stderr.trim().split(/\r?\n/)).toEqual([
      "PAGE READ host=pages.example.test n=1 outcome=200", "PAGE READ host=news.example.test n=2 outcome=200",
      "PAGE READ host=pages.example.test n=3 outcome=200", "PAGE READ host=pages.example.test n=4 outcome=200",
    ]);
    expect(done.stderr).not.toMatch(/some|path|token/);
  }, 60_000);

  it("logs the outcome of each successful request after it settles: status, or the redirect status of a hop", () => {
    const done = attempt(`await fetch("https://pages.example.test/ok?secret-path");
      await fetch("https://pages.example.test/moved?to=" + encodeURIComponent("https://news.example.test/x"), { redirect: "manual" });`, approved);
    expect(done.status, done.stderr).toBe(0);
    expect(done.stderr.trim().split(/\r?\n/)).toEqual([
      "PAGE READ host=pages.example.test n=1 outcome=200",
      "PAGE READ host=pages.example.test n=2 outcome=redirect 302",
    ]);
    expect(done.stderr).not.toMatch(/secret|ok\?/);
  }, 60_000);

  // A failed read ends the process with 97 BEFORE the reader gets a response: nothing after the fetch runs.
  it.each([
    ["an HTTP error", "https://pages.example.test/missing?secret-path", "outcome=404", "HTTP 404"],
    ["a server error", "https://pages.example.test/server", "outcome=500", "HTTP 500"],
    ["a 3xx with no Location", "https://pages.example.test/nolocation", "outcome=redirect 302", "HTTP 302"],
    ["a 304", "https://pages.example.test/notmodified", "outcome=redirect 304", "HTTP 304"],
    ["an abort or timeout of the request", "https://pages.example.test/abort", "outcome=error AbortError", "timeout"],
    ["a network error", "https://news.example.test/boom?secret-path", "outcome=error TypeError", "network error"],
    ["a body that fails to read", "https://pages.example.test/badbody", "outcome=200", "body error"],
    ["a redirect to an unlisted host", "https://pages.example.test/moved?to=" + encodeURIComponent("https://other.example.test/x"), "outcome=redirect 302", "redirect blocked"],
    ["a redirect to a suffix lookalike", "https://pages.example.test/moved?to=" + encodeURIComponent("https://news.example.test.example.org/x"), "outcome=redirect 302", "redirect blocked"],
    ["a redirect to LinkedIn", "https://pages.example.test/moved?to=" + encodeURIComponent("https://www.linkedin.com/jobs/view/1"), "outcome=redirect 302", "redirect blocked"],
    ["a redirect to a non-http scheme", "https://pages.example.test/moved?to=" + encodeURIComponent("ftp://pages.example.test/x"), "outcome=redirect 302", "redirect blocked"],
    ["a redirect to a port of a listed host", "https://pages.example.test/moved?to=" + encodeURIComponent("https://pages.example.test:8443/x"), "outcome=redirect 302", "redirect blocked"],
    ["a host that is not listed", "https://other.example.test/x", null, "host not listed"],
    ["a redirect from https to http on a listed host", "https://pages.example.test/moved?to=" + encodeURIComponent("http://pages.example.test/x"), "outcome=redirect 302", "redirect blocked"],
    ["a direct http request to a listed host", "http://pages.example.test/x", null, "host not listed"],
    ["a body above the 2 MiB limit", "https://pages.example.test/huge", "outcome=200", "body too large"],
  ])("stops the run with 97 before the reader sees it: %s", (_label, target, outcome, reason) => {
    const done = attempt(`try { await fetch(${JSON.stringify(target)}); } catch { process.stdout.write("REACHED THE READER'S CATCH"); }
      process.stdout.write("RETURNED TO THE READER");`, approved);
    expect(done.status, done.stderr).toBe(97);
    expect(done.stderr).toContain(`page read failed: ${reason}`);
    if (outcome) expect(done.stderr).toContain(outcome);
    expect(done.stdout).not.toMatch(/RETURNED TO THE READER|REACHED THE READER/);
    // Host and reason only: no path, query or message.
    expect(done.stderr).not.toMatch(/secret|private|boom|missing|badbody|abort/);
  }, 60_000);

  it("reads a body of exactly the 2 MiB limit", () => {
    const done = attempt(`const response = await fetch("https://pages.example.test/exactlimit"); process.stdout.write("STATUS " + response.status + " BYTES " + (await response.arrayBuffer()).byteLength);`, approved);
    expect(done.status, done.stderr).toBe(0);
    expect(done.stdout).toContain(`STATUS 200 BYTES ${2 * 1024 * 1024}`);
  }, 60_000);

  it("stops with 97 when a 2xx body stalls, after the guard's own body timeout", () => {
    const done = attempt(`await fetch("https://pages.example.test/hangbody"); process.stdout.write("RETURNED TO THE READER");`, approved);
    expect(done.status, done.stderr).toBe(97);
    expect(done.stderr).toContain("page read failed: timeout");
    expect(done.stdout).not.toContain("RETURNED TO THE READER");
  }, 60_000);

  it("catches a redirect loop at the sixth hop, where the reader would throw and store a failed read", () => {
    const done = attempt(`import { fetchRefusingLinkedIn } from ${JSON.stringify(reader)};
      try { await fetchRefusingLinkedIn("https://pages.example.test/loop"); } catch { process.stdout.write("READER THREW"); }`, approved);
    expect(done.status, done.stderr).toBe(97);
    expect(done.stderr).toContain("page read failed: redirect limit exceeded");
    expect(done.stdout).not.toContain("READER THREW");
    // Six requests were made: the original and five hops; the sixth 3xx is the one that stops.
    expect(done.stderr.match(/PAGE READ host=pages\.example\.test n=\d outcome=redirect 302/g)).toHaveLength(6);
  }, 60_000);

  it("a chain of five hops that ends in a 2xx is not stopped, and the hop count is per chain", () => {
    const done = attempt(`import { fetchRefusingLinkedIn } from ${JSON.stringify(reader)};
      for (let round = 0; round < 2; round += 1) {
        // Five hops each, then a page: the second chain starts again from zero.
        let url = "https://pages.example.test/moved?to=" + encodeURIComponent("https://pages.example.test/moved?to=" + encodeURIComponent("https://pages.example.test/moved?to=" + encodeURIComponent("https://pages.example.test/moved?to=" + encodeURIComponent("https://pages.example.test/moved?to=" + encodeURIComponent("https://pages.example.test/page" + round)))));
        const response = await fetchRefusingLinkedIn(url);
        process.stdout.write("STATUS " + response.status + "\\n");
      }`, { ...approved, JDE_RUN_GUARD_PAGE_REQUEST_CAP: "40" });
    expect(done.status, done.stderr).toBe(0);
    expect(done.stdout.match(/STATUS 200/g)).toHaveLength(2);
  }, 60_000);

  it("follows a redirect to another listed host through the reader, each hop passing the guard", () => {
    const done = attempt(`import { fetchRefusingLinkedIn } from ${JSON.stringify(reader)};
      const response = await fetchRefusingLinkedIn("https://pages.example.test/moved?to=" + encodeURIComponent("https://news.example.test/final"));
      process.stdout.write("STATUS " + response.status + "\\n");`, approved);
    expect(done.status, done.stderr).toBe(0);
    expect(done.stdout).toContain("STATUS 200");
    expect(done.stderr).toContain("PAGE READ host=news.example.test n=2 outcome=200");
    expect(done.stderr).toContain("PAGE READ host=pages.example.test n=1 outcome=redirect 302");
  }, 60_000);

  it("blocks with 97 on the request beyond the cap", () => {
    const done = attempt(carryOn(`for (let i = 0; i < 4; i += 1) await fetch("https://pages.example.test/" + i);`),
      { ...approved, JDE_RUN_GUARD_PAGE_REQUEST_CAP: "3" });
    expect(done.status, done.stderr).toBe(97);
    expect(done.stdout.match(/REACHED/g)).toHaveLength(3);
    expect(done.stderr).toContain("host=pages.example.test page read failed: request cap exceeded");
    expect(done.stdout).not.toContain("CARRIED ON");
  }, 60_000);

  it.each([
    ["POST to an approved host", `await fetch("https://pages.example.test/", { method: "POST", body: "{}" });`],
    ["a request with credentials", `await fetch("https://user:pass@pages.example.test/");`],
    ["a request with a port", `await fetch("https://pages.example.test:8443/");`],
    ["an unlisted host", `await fetch("https://other.example.test/");`],
    ["a suffix lookalike", `await fetch("https://pages.example.test.example.org/");`],
    ["node http to an approved host", `import http from "node:http"; http.get("http://pages.example.test/");`],
    ["a generative call", `await fetch("https://generativelanguage.googleapis.com/v1beta/models/x:generateContent", { method: "POST" });`],
  ])("still blocks %s with 97", (_label, code) => {
    const done = attempt(code.startsWith("await") ? carryOn(code) : code, approved);
    expect(done.status, done.stderr).toBe(97);
    expect(done.stderr).toContain("NETWORK BLOCKED");
    expect(done.stdout).not.toMatch(/REACHED|CARRIED ON/);
  }, 60_000);

  it("keeps the embedding rule with page hosts set", () => {
    const done = attempt(`await fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent", { method: "POST", body: "{}" });`, approved);
    expect(done.status, done.stderr).toBe(0);
    expect(done.stdout).toContain("REACHED generativelanguage.googleapis.com POST redirect=error");
    expect(done.stderr).not.toContain("PAGE READ");
  }, 60_000);

  it.each([
    ["LinkedIn in the list", { JDE_RUN_GUARD_PAGE_HOSTS: "pages.example.test,www.linkedin.com", JDE_RUN_GUARD_PAGE_REQUEST_CAP: "6" }],
    ["lnkd.in in the list", { JDE_RUN_GUARD_PAGE_HOSTS: "lnkd.in", JDE_RUN_GUARD_PAGE_REQUEST_CAP: "6" }],
    ["an IP address in the list", { JDE_RUN_GUARD_PAGE_HOSTS: "127.0.0.1", JDE_RUN_GUARD_PAGE_REQUEST_CAP: "6" }],
    ["localhost in the list", { JDE_RUN_GUARD_PAGE_HOSTS: "localhost", JDE_RUN_GUARD_PAGE_REQUEST_CAP: "6" }],
    ["the provider host in the list", { JDE_RUN_GUARD_PAGE_HOSTS: "generativelanguage.googleapis.com", JDE_RUN_GUARD_PAGE_REQUEST_CAP: "6" }],
    ["an empty list", { JDE_RUN_GUARD_PAGE_HOSTS: "", JDE_RUN_GUARD_PAGE_REQUEST_CAP: "6" }],
    ["hosts without a cap", { JDE_RUN_GUARD_PAGE_HOSTS: "pages.example.test" }],
    ["a cap without hosts", { JDE_RUN_GUARD_PAGE_REQUEST_CAP: "6" }],
    ["a cap that is no number", { JDE_RUN_GUARD_PAGE_HOSTS: "pages.example.test", JDE_RUN_GUARD_PAGE_REQUEST_CAP: "many" }],
    ["a zero cap", { JDE_RUN_GUARD_PAGE_HOSTS: "pages.example.test", JDE_RUN_GUARD_PAGE_REQUEST_CAP: "0" }],
  ])("blocks at install with 97 on %s, before any request", (_label, settings) => {
    const done = attempt(`process.stdout.write("SCRIPT RAN");`, settings);
    expect(done.status, done.stderr).toBe(97);
    expect(done.stderr).toContain("NETWORK BLOCKED page-read settings invalid");
    expect(done.stdout).not.toContain("SCRIPT RAN");
  }, 60_000);

  it("blocks any page read as before when neither variable is set", () => {
    const done = attempt(carryOn(`await fetch("https://pages.example.test/");`));
    expect(done.status, done.stderr).toBe(97);
    expect(done.stderr).toContain("NETWORK BLOCKED host=pages.example.test");
    expect(done.stdout).not.toMatch(/REACHED|CARRIED ON/);
  }, 60_000);
});
