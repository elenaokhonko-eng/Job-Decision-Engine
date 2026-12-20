import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The connect is mocked: a refusal must come before any session is opened, and a normal URL must reach it.
const sessions = vi.hoisted(() => ({
  withReadOnlySession: vi.fn(async () => {
    throw new Error("CONNECT_REACHED");
  }),
  withTransactionSession: vi.fn(async () => {
    throw new Error("CONNECT_REACHED");
  }),
}));
vi.mock("../../platform/persistence/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../platform/persistence/index.js")>()),
  withReadOnlySession: sessions.withReadOnlySession,
  withTransactionSession: sessions.withTransactionSession,
}));

import { runDeactivationCommand } from "../../app/embeddingSpaceDeactivation/run.js";
import { chooseDatabase, parseReviewListArguments } from "../../app/reviewLists.js";
import { connectionRedirectRefusal } from "../../db/connectionRedirect.js";
import { KNOWN_PRODUCTION_BRANCH_ID } from "../../db/migrationTarget.js";
import { requireReplayDatabaseUrl } from "../../reporting/replayGuard.js";

const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const PLAIN = "postgres://user:secretpw@db.invalid:5432/neondb";
const REPLAY_BRANCH = "br-replay-copy-123";

const URL_CASES: ReadonlyArray<readonly [string, string]> = [
  ["service", "service=x"],
  ["service", "SERVICE=x"],
  ["service", "%73ervice=x"],
  ["passfile", "passfile=/tmp/secretfile"],
  ["sslpassfile", "sslpassfile=/tmp/secretfile"],
  ["host", "host=other.invalid"],
  ["hostaddr", "hostaddr=10.9.8.7"],
  ["port", "port=6543"],
  ["PORT".toLowerCase(), "PORT=6543"],
  ["user", "user=secretfile"],
  ["password", "password=secretfile"],
  ["options", "options=-c%20secretfile%3D1"],
  ["options", "%6fptions=-c%20secretfile%3D1"],
];
const EMPTY_HOST = "postgres:///neondb";
const ENV_CASES = ["PGSERVICE", "PGSERVICEFILE", "PGPASSFILE", "PGHOST", "PGHOSTADDR", "PGPORT", "PGDATABASE", "PGUSER"] as const;

function withQuery(query: string): string {
  return `${PLAIN}?${query}`;
}

function expectNamed(text: string, name: string): void {
  expect(text).toContain(name);
  expect(text).not.toMatch(/secretpw|secretfile|db\.invalid|other\.invalid|postgres:/);
}

describe("connectionRedirectRefusal (shared helper)", () => {
  it.each(URL_CASES)("names %s from the URL query without its value", (name, query) => {
    expectNamed(connectionRedirectRefusal(withQuery(query), {}) ?? "", name);
  });
  it.each(ENV_CASES)("names %s from the environment without its value", (name) => {
    expectNamed(connectionRedirectRefusal(PLAIN, { [name]: "/tmp/secretfile" }) ?? "", name);
  });
  it("refuses an empty host and says why, without a value", () => {
    const text = connectionRedirectRefusal(EMPTY_HOST, {}) ?? "";
    expect(text).toMatch(/has no host/);
    expect(text).not.toContain("neondb");
  });
  it("accepts a normal URL and an empty variable", () => {
    expect(connectionRedirectRefusal(`${PLAIN}?sslmode=require`, { PGSERVICE: "  " })).toBeNull();
  });
});

describe("the deactivation command refuses a redirect before it connects", () => {
  const replayEnv = { REPLAY_DATABASE_URL: PLAIN, REPLAY_BRANCH_ID: REPLAY_BRANCH };
  const productionEnv = { DATABASE_URL_UNPOOLED: PLAIN };
  const productionArgv = ["--target=production", "--confirm-production", `--confirm-workspace=${WORKSPACE}`, `--expect-branch=${KNOWN_PRODUCTION_BRANCH_ID}`];

  beforeEach(() => {
    sessions.withReadOnlySession.mockClear();
    sessions.withTransactionSession.mockClear();
  });

  async function refused(argv: string[], env: Record<string, string>, name: string): Promise<void> {
    const result = await runDeactivationCommand(argv, env, { primary: () => { throw new Error("primary read"); } });
    expect(result.exitCode).toBe(1);
    expectNamed(result.lines.join("\n"), name);
    expect(sessions.withReadOnlySession).not.toHaveBeenCalled();
    expect(sessions.withTransactionSession).not.toHaveBeenCalled();
  }

  it.each(URL_CASES)("replay and production refuse %s in the URL", async (name, query) => {
    await refused(["--target=replay"], { ...replayEnv, REPLAY_DATABASE_URL: withQuery(query) }, name);
    await refused(productionArgv, { DATABASE_URL_UNPOOLED: withQuery(query) }, name);
  });
  it.each(ENV_CASES)("replay and production refuse %s in the environment", async (name) => {
    await refused(["--target=replay"], { ...replayEnv, [name]: "/tmp/secretfile" }, name);
    await refused(productionArgv, { ...productionEnv, [name]: "/tmp/secretfile" }, name);
  });
  it("replay and production refuse an empty host", async () => {
    await refused(["--target=replay"], { ...replayEnv, REPLAY_DATABASE_URL: EMPTY_HOST }, "no host");
    await refused(productionArgv, { DATABASE_URL_UNPOOLED: EMPTY_HOST }, "no host");
  });
  it("a normal URL proceeds as far as the connection", async () => {
    const result = await runDeactivationCommand(["--target=replay"], replayEnv, { primary: () => ({}) as never });
    expect(sessions.withReadOnlySession).toHaveBeenCalledTimes(1);
    expect(result.lines.join("\n")).not.toMatch(/service|passfile/i);
  });
});

describe("the review-lists tool refuses a redirect before it connects", () => {
  const privateArg = `--private-dir=${path.join(path.resolve("."), "private")}`;
  const replayArgs = ["--target=replay", `--expect-branch=${REPLAY_BRANCH}`, privateArg];
  const productionArgs = [
    "--target=production", "--confirm-production", `--confirm-workspace=${WORKSPACE}`,
    `--expect-branch=${KNOWN_PRODUCTION_BRANCH_ID}`, privateArg, "--without-check",
  ];
  const parse = (argv: string[]) => parseReviewListArguments(argv, new Date());
  const replayEnv = { REPLAY_DATABASE_URL: PLAIN, REPLAY_BRANCH_ID: REPLAY_BRANCH };

  beforeEach(() => {
    sessions.withReadOnlySession.mockClear();
  });

  function message(run: () => unknown): string {
    try {
      run();
    } catch (error) {
      return (error as Error).message;
    }
    return "";
  }

  it.each(URL_CASES)("refuses %s in the URL", (name, query) => {
    expectNamed(message(() => chooseDatabase(parse(replayArgs), { ...replayEnv, REPLAY_DATABASE_URL: withQuery(query) })), name);
    expectNamed(message(() => chooseDatabase(parse(productionArgs), { DATABASE_URL_UNPOOLED: withQuery(query) })), name);
    expect(sessions.withReadOnlySession).not.toHaveBeenCalled();
  });
  it.each(ENV_CASES)("refuses %s in the environment", (name) => {
    expectNamed(message(() => chooseDatabase(parse(replayArgs), { ...replayEnv, [name]: "/tmp/secretfile" })), name);
    expectNamed(message(() => chooseDatabase(parse(productionArgs), { DATABASE_URL_UNPOOLED: PLAIN, [name]: "/tmp/secretfile" })), name);
    expect(sessions.withReadOnlySession).not.toHaveBeenCalled();
  });
  it("refuses an empty host", () => {
    expectNamed(message(() => chooseDatabase(parse(replayArgs), { ...replayEnv, REPLAY_DATABASE_URL: EMPTY_HOST })), "no host");
    expectNamed(message(() => chooseDatabase(parse(productionArgs), { DATABASE_URL_UNPOOLED: EMPTY_HOST })), "no host");
  });
  it("a normal URL is chosen", () => {
    expect(new URL(chooseDatabase(parse(productionArgs), { DATABASE_URL_UNPOOLED: PLAIN }).url).hostname).toBe("db.invalid");
    expect(new URL(chooseDatabase(parse(replayArgs), replayEnv).url).hostname).toBe("db.invalid");
  });
});

describe("requireReplayDatabaseUrl refuses a redirect", () => {
  it.each(URL_CASES)("refuses %s in the URL", (name, query) => {
    expectNamed(message(() => requireReplayDatabaseUrl(withQuery(query), {})), name);
  });
  it.each(ENV_CASES)("refuses %s in the environment", (name) => {
    expectNamed(message(() => requireReplayDatabaseUrl(PLAIN, { [name]: "/tmp/secretfile" })), name);
  });
  it("refuses an empty host", () => {
    expectNamed(message(() => requireReplayDatabaseUrl(EMPTY_HOST, {})), "no host");
  });
  it("accepts a normal URL", () => {
    expect(requireReplayDatabaseUrl(PLAIN, {})).toBe(PLAIN);
  });
  function message(run: () => unknown): string {
    try {
      run();
    } catch (error) {
      return (error as Error).message;
    }
    return "";
  }
});
