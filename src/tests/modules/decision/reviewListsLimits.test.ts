import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { chooseDatabase, parseReviewListArguments, requireMigrations, runReviewListsCommand } from "../../../app/reviewLists.js";
import { installNetworkGuard, requireUntrackedOutput } from "../../../app/reviewListsGuards.js";
import { KNOWN_PRODUCTION_BRANCH_ID } from "../../../db/migrationTarget.js";
import { buildReviewLists, parseRankingDesign, renderReviewSheet, type PoolJob } from "../../../modules/decision/index.js";

// What the review-lists command may connect to, read and write. Invented values only.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "jde-review-limits-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const EXAMPLE = fs.readFileSync("fixtures/ranking_design.example.json", "utf8");
const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const privateArg = `--private-dir=${path.join(root, "private")}`;
const parse = (argv: string[]) => parseReviewListArguments(argv, new Date());
const replayArgs = ["--target=replay", "--expect-branch=br-invented-branch", privateArg];
const productionArgs = [
  "--target=production", "--confirm-production", `--confirm-workspace=${WORKSPACE}`,
  `--expect-branch=${KNOWN_PRODUCTION_BRANCH_ID}`, privateArg, "--without-check",
];

describe("the database is always named", () => {
  it("has no default target, branch or private folder, and no check-gated production run", () => {
    expect(() => parse([privateArg])).toThrow(/--target=replay or --target=production is required/);
    expect(() => parse(["--target=staging", privateArg])).toThrow(/is required/);
    expect(() => parse(["--target=replay", privateArg])).toThrow(/--expect-branch/);
    expect(() => parse(["--target=replay", "--expect-branch=br-invented-branch"])).toThrow(/--private-dir/);
    expect(() => parse(productionArgs.filter((a) => a !== "--without-check"))).toThrow(/needs --without-check/);
    // Reveal and score read no database.
    expect(parse(["--score", "--sheet=s", "--key=k"]).target).toBeNull();
  });

  it("takes the replay settings or the production setting, never DATABASE_URL", () => {
    const everyOther = { DATABASE_URL: "postgres://u:p@other.invalid/x" };
    expect(() => chooseDatabase(parse(replayArgs), everyOther)).toThrow(/needs REPLAY_DATABASE_URL/);
    expect(() => chooseDatabase(parse(productionArgs), everyOther)).toThrow(/needs DATABASE_URL_UNPOOLED/);
    const chosen = chooseDatabase(parse(productionArgs), { ...everyOther, DATABASE_URL_UNPOOLED: "postgres://u:p@db.invalid/x" });
    expect(new URL(chosen.url).hostname).toBe("db.invalid");
    expect(chosen.resolved.expectedBranchId).toBe(KNOWN_PRODUCTION_BRANCH_ID);
    expect(chosen.resolved.confirmWorkspaceId).toBe(WORKSPACE);
  });

  it("connects a pooled replay URL to the direct endpoint, so the session setting dies with the session", () => {
    const chosen = chooseDatabase(parse(replayArgs), {
      REPLAY_DATABASE_URL: "postgres://u:p@ep-invented-pooler.example.invalid/x",
      REPLAY_BRANCH_ID: "br-invented-branch",
    });
    expect(new URL(chosen.url).hostname).toBe("ep-invented.example.invalid");
  });

  it("refuses a branch, confirmation or URL that does not fit, and names no host", () => {
    const env = {
      DATABASE_URL_UNPOOLED: "postgres://u:secret@db.invalid/x",
      REPLAY_DATABASE_URL: "postgres://u:secret@db.invalid/x",
      REPLAY_BRANCH_ID: "br-invented-branch",
    };
    const cases: Array<[string[], Record<string, string>, RegExp]> = [
      [replayArgs.map((a) => a.replace("br-invented-branch", "br-another-branch")), env, /--expect-branch is not the branch/],
      [replayArgs, { ...env, REPLAY_BRANCH_ID: KNOWN_PRODUCTION_BRANCH_ID }, /known production branch/],
      [productionArgs.map((a) => a.replace(KNOWN_PRODUCTION_BRANCH_ID, "br-another-branch")), env, /not the known production branch/],
      [productionArgs.filter((a) => a !== "--confirm-production"), env, /--confirm-production/],
      [productionArgs.filter((a) => !a.startsWith("--confirm-workspace")), env, /--confirm-workspace/],
      [productionArgs, { ...env, DATABASE_URL_UNPOOLED: "postgres://u:secret@ep-x-pooler.db.invalid/x" }, /pooled/],
      [productionArgs, { ...env, DATABASE_URL_UNPOOLED: "postgres://u:secret@db.invalid/x?host=db2.invalid" }, /must not set "host" in its query/],
      [productionArgs, { ...env, DATABASE_URL_UNPOOLED: "https://db.invalid/x" }, /not a postgres URL/],
      [productionArgs, { ...env, DATABASE_URL_UNPOOLED: "not a url secret" }, /not a valid URL/],
      [replayArgs, { ...env, REPLAY_DATABASE_URL: "postgres://u:secret@db.invalid/x?host=db2.invalid" }, /must not set "host" in its query/],
    ];
    for (const [argv, settings, expected] of cases) {
      let message = "";
      try {
        chooseDatabase(parse(argv), settings);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toMatch(expected);
      expect(message).not.toMatch(/invalid\b.*secret|db\.invalid|db2\.invalid|secret/);
    }
  });

  it("needs every migration of the checkout", () => {
    const directory = fs.mkdtempSync(path.join(root, "migrations-"));
    for (const file of ["001_a.sql", "002_b.sql", "README.md"]) fs.writeFileSync(path.join(directory, file), "");
    expect(() => requireMigrations(["001_a.sql", "002_b.sql", "003_later.sql"], directory)).not.toThrow();
    expect(() => requireMigrations(["001_a.sql"], directory)).toThrow(/up to 002_b\.sql; the database lacks 002_b\.sql\./);
    expect(() => requireMigrations(null, directory)).toThrow(/cannot be identified/);
    // The checkout's own list is the default.
    expect(() => requireMigrations([])).toThrow(/125_closing_date_is_not_a_closure\.sql, 129_job_recheck_link_view\.sql/);
  });
});

describe("no connection but the database's", () => {
  let server: net.Server;
  let port: number;
  let connections = 0;
  const sockets = new Set<net.Socket>();
  beforeAll(async () => {
    server = net.createServer((socket) => {
      connections += 1;
      sockets.add(socket);
      // A client that hangs up at once resets the connection; that is not a failure of the test.
      socket.on("error", () => undefined);
      socket.end("HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as net.AddressInfo).port;
  });
  afterAll(() => new Promise<void>((resolve) => {
    for (const socket of sockets) socket.destroy();
    server.close(() => resolve());
  }));

  const viaNet = (to: number) => new Promise<void>((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port: to }, () => { socket.destroy(); resolve(); });
    socket.on("error", reject);
  });
  const viaHttp = () => new Promise<void>((resolve, reject) => {
    http.get(`http://127.0.0.1:${port}/`, (response) => { response.resume(); response.on("end", resolve); }).on("error", reject);
  });

  it("refuses net, http and fetch, allows only the endpoint given, and is removed afterwards", async () => {
    const guard = installNetworkGuard();
    try {
      await expect(viaNet(port)).rejects.toThrow(/connects only to its database/);
      await expect(viaHttp()).rejects.toThrow(/connects only to its database/);
      await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow();
      expect(() => new net.Socket().connect(port, "127.0.0.1")).toThrow(/connects only/);
      expect(connections).toBe(0);
      guard.allow({ host: "127.0.0.1", port });
      await viaNet(port);
      new net.Socket().connect(port, "127.0.0.1").destroy();
      await expect(viaNet(port + 1)).rejects.toThrow(/connects only/);
    } finally {
      guard.restore();
    }
    await viaHttp();
  });

  it("is in force while the command builds", async () => {
    const privateDir = path.join(root, "guarded", "private");
    const designFile = path.join(privateDir, "profile", "ranking_design.json");
    fs.mkdirSync(path.dirname(designFile), { recursive: true });
    const design = JSON.parse(EXAMPLE);
    design.employer_override.approved = true;
    fs.writeFileSync(designFile, JSON.stringify(design));
    await expect(runReviewListsCommand(
      ["--target=replay", "--expect-branch=br-invented-branch", `--private-dir=${privateDir}`],
      {},
      { log: () => undefined, read: async () => { await viaNet(port); throw new Error("connected"); } },
    )).rejects.toThrow(/connects only to its database/);
  });
});

describe("output stays out of the tracked tree", () => {
  const repository = path.join(root, "repository");
  beforeAll(() => {
    for (const folder of [".git", "src", "private"]) fs.mkdirSync(path.join(repository, folder), { recursive: true });
  });

  it("allows the repository's own private folder and folders outside a repository", () => {
    expect(() => requireUntrackedOutput(path.join(repository, "private", "review"))).not.toThrow();
    expect(() => requireUntrackedOutput(path.join(repository, "private", "daily", "private", "review"))).not.toThrow();
    expect(() => requireUntrackedOutput(path.join(root, "outside", "private", "review"))).not.toThrow();
  });

  it("refuses any other folder of the repository, also through a link", () => {
    for (const folder of [["src", "private"], ["fixtures", "private", "review"], []]) {
      expect(() => requireUntrackedOutput(path.join(repository, ...folder))).toThrow(/tracked tree/);
    }
    const link = path.join(root, "linked");
    fs.symlinkSync(path.join(repository, "src"), link, "junction");
    expect(() => requireUntrackedOutput(path.join(link, "private"))).toThrow(/tracked tree/);
  });

  it("is checked by the command before anything is written", async () => {
    const privateDir = path.join(repository, "src", "private");
    const designFile = path.join(root, "design.json");
    const design = JSON.parse(EXAMPLE);
    design.employer_override.approved = true;
    fs.writeFileSync(designFile, JSON.stringify(design));
    await expect(runReviewListsCommand(
      ["--target=replay", "--expect-branch=br-invented-branch", `--private-dir=${privateDir}`, `--design=${designFile}`],
      {},
      { log: () => undefined },
    )).rejects.toThrow(/tracked tree/);
    expect(fs.existsSync(privateDir)).toBe(false);
  });
});

describe("the script", () => {
  it("prints no host, address or setting when the database cannot be reached", () => {
    const privateDir = path.join(root, "script", "private");
    const designFile = path.join(root, "script-design.json");
    const design = JSON.parse(EXAMPLE);
    design.employer_override.approved = true;
    fs.writeFileSync(designFile, JSON.stringify(design));
    // Nothing listens on port 1: the driver's own message would carry the address.
    const run = spawnSync(process.execPath, [
      "--import", "tsx", "scripts/build_review_lists.ts",
      ...productionArgs.filter((a) => !a.startsWith("--private-dir")), `--private-dir=${privateDir}`, `--design=${designFile}`,
    ], {
      encoding: "utf8",
      env: { ...process.env, DATABASE_URL_UNPOOLED: "postgres://invented_user:invented_secret@127.0.0.1:1/invented_db" },
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/request failed/);
    expect(`${run.stdout}${run.stderr}`).not.toMatch(/127\.0\.0\.1|invented_(user|secret|db)|postgres:/);
    expect(fs.existsSync(path.join(privateDir, "review", "review_lists_sheet_x.md"))).toBe(false);
  }, 60_000);
});

describe("a sheet written without the availability check", () => {
  const classification = {
    kind: "SOFTWARE" as const, roleType: "ALPHA", status: "TARGET" as const, sector: "NEUTRAL" as const, industry: null,
    sectorSource: "UNKNOWN" as const, handsOn: true, stakeholderHeavy: false, inHouse: false, remoteOrHybrid: false, reasons: [],
  };
  const jobs: PoolJob[] = ["a", "b", "c"].map((id, index) => ({
    id, title: `invented role ${id}`, company: "Example Co", location: "Harbour", link: `https://jobs.example.test/${id}`,
    linkedInOnly: false, availability: index ? "UNKNOWN" : "OPEN", topK: 50, saved: false, classification,
    description: `Look after the quindles of ${id}.`, sourceLinks: [], unconfirmed: [], workMode: null,
  }));
  const lists = buildReviewLists(parseRankingDesign(EXAMPLE), jobs);
  const count = (text: string, part: string) => text.split(part).length - 1;

  it("says so at the top and, in the same words, on every job", () => {
    const sheet = renderReviewSheet(lists, "seed", new Map(), { availabilityNotChecked: true });
    expect(count(sheet, "Availability was not checked for this list")).toBe(1);
    expect(count(sheet, "    Availability: not checked for this list")).toBe(count(sheet, "## Job "));
    expect(count(sheet, "## Job ")).toBe(3);
    expect(renderReviewSheet(lists, "seed")).not.toMatch(/Availability/);
  });
});
