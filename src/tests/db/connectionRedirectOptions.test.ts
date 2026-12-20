import { beforeEach, describe, expect, it, vi } from "vitest";

// The connect is mocked: a refusal must come before any session is opened.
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

const SEARCH_PATH = "-c search_path=test_schema_1,public";
const WITH_BRANCH = `${SEARCH_PATH} -c neon.branch_id=br-invented-branch-1`;
const WS = "11111111-1111-4111-8111-111111111111";
const REPLAY_BRANCH = "br-replay-copy-123";

function urlWith(value: string, host = "localhost", key = "options"): string {
  const url = new URL(`postgres://u:secretpw@${host}:5432/neondb`);
  url.searchParams.set(key, value);
  return url.toString();
}
const refusal = (url: string): string | null => connectionRedirectRefusal(url, {});

function expectNamesOptionsOnly(text: string): void {
  expect(text).toContain("options");
  expect(text).not.toMatch(/search_path|test_schema_1|statement_timeout|secretpw|br-invented|br-x|1abc|drop/);
}

describe("options: a narrow form on a strictly local host only", () => {
  it("accepts the search path, with and without one branch id, on a local host", () => {
    for (const host of ["localhost", "127.0.0.1", "[::1]", "LOCALHOST"]) {
      expect(refusal(urlWith(SEARCH_PATH, host))).toBeNull();
      expect(refusal(urlWith(WITH_BRANCH, host))).toBeNull();
    }
    expect(refusal("postgres://u:p@localhost/db?options=-c%20search_path%3Dtest_schema_1%2Cpublic%20-c%20neon.branch_id%3Dbr-x-1")).toBeNull();
    expect(refusal("postgres://u:p@localhost/db?options=-c+search_path%3Dtest_schema_1")).toBeNull();
  });

  it("refuses any options on a remote host, including look-alike local names", () => {
    for (const host of ["db.invalid", "ep-x.neon.tech", "localhost.evil.com", "127.0.0.1.nip.io", "10.0.0.5"]) {
      expectNamesOptionsOnly(refusal(urlWith(SEARCH_PATH, host)) ?? "");
    }
  });

  it("refuses every other form on a local host, naming the key only", () => {
    for (const value of [
      `${SEARCH_PATH} -c statement_timeout=1`,
      `${WITH_BRANCH} -c statement_timeout=1`,
      "-c statement_timeout=1",
      "-c search_path=a;drop",
      "-c search_path='a'",
      "-c search_path=a\\b",
      "--search_path=a",
      "-csearch_path=a",
      "-c search_path=1abc",
      "-c search_path=a,",
      "-c neon.branch_id=br-x",
      `-c neon.branch_id=br-x ${SEARCH_PATH}`,
      `${SEARCH_PATH} -c neon.branch_id=br-x_y`,
      ` ${SEARCH_PATH}`,
      `${SEARCH_PATH} `,
      "",
    ]) {
      expectNamesOptionsOnly(refusal(urlWith(value)) ?? `ACCEPTED: ${JSON.stringify(value)}`);
    }
  });

  it("refuses a duplicate options key, and treats a mixed-case or percent-encoded key as options", () => {
    const both = `postgres://u:p@localhost/db?options=${encodeURIComponent(SEARCH_PATH)}&OPTIONS=${encodeURIComponent(SEARCH_PATH)}`;
    expectNamesOptionsOnly(refusal(both) ?? "ACCEPTED");
    expect(refusal(urlWith(WITH_BRANCH, "localhost", "OPTIONS"))).toBeNull();
    expectNamesOptionsOnly(refusal(urlWith(`${SEARCH_PATH} -c statement_timeout=1`, "localhost", "OpTiOnS")) ?? "ACCEPTED");
    expectNamesOptionsOnly(refusal("postgres://u:p@localhost/db?%6fptions=-c%20statement_timeout%3D1") ?? "ACCEPTED");
  });

  it("still refuses the other keys on a local host", () => {
    expect(refusal("postgres://u:p@localhost/db?host=x")).toContain('"host"');
    expect(refusal("postgres://u:p@localhost/db?port=1")).toContain('"port"');
  });
});

describe("options on the three tools", () => {
  beforeEach(() => {
    sessions.withReadOnlySession.mockClear();
  });

  const branchUrl = (host: string, branch: string, search = SEARCH_PATH) => urlWith(`${search} -c neon.branch_id=${branch}`, host);
  const productionArgv = ["--target=production", "--confirm-production", `--confirm-workspace=${WS}`, `--expect-branch=${KNOWN_PRODUCTION_BRANCH_ID}`];
  const replayEnv = (url: string) => ({ REPLAY_DATABASE_URL: url, REPLAY_BRANCH_ID: REPLAY_BRANCH });

  async function deactivate(argv: string[], env: Record<string, string>) {
    sessions.withReadOnlySession.mockClear();
    const result = await runDeactivationCommand(argv, env, { primary: () => ({}) as never });
    return { calls: sessions.withReadOnlySession.mock.calls.length, text: result.lines.join("\n") };
  }

  it("deactivation: local production and replay reach the connect", async () => {
    expect((await deactivate(productionArgv, { DATABASE_URL_UNPOOLED: branchUrl("localhost", KNOWN_PRODUCTION_BRANCH_ID) })).calls).toBe(1);
    expect((await deactivate(["--target=replay"], replayEnv(branchUrl("127.0.0.1", REPLAY_BRANCH)))).calls).toBe(1);
  });

  it("deactivation: remote hosts, look-alikes and extra settings are refused before the connect", async () => {
    const cases: Array<[string[], Record<string, string>]> = [
      [productionArgv, { DATABASE_URL_UNPOOLED: branchUrl("db.invalid", KNOWN_PRODUCTION_BRANCH_ID) }],
      [["--target=replay"], replayEnv(branchUrl("db.invalid", REPLAY_BRANCH))],
      [["--target=replay"], replayEnv(branchUrl("localhost", REPLAY_BRANCH, "-c search_path=a -c statement_timeout=1"))],
      [["--target=replay"], replayEnv(branchUrl("localhost.evil.com", REPLAY_BRANCH))],
      [["--target=replay"], replayEnv(branchUrl("127.0.0.1.nip.io", REPLAY_BRANCH))],
    ];
    for (const [argv, env] of cases) {
      const { calls, text } = await deactivate(argv, env);
      expect(calls).toBe(0);
      expectNamesOptionsOnly(text);
    }
  });

  it("review-lists: the same rule in chooseDatabase", () => {
    const privateArg = `--private-dir=${process.cwd()}/private`;
    const parse = (argv: string[]) => parseReviewListArguments(argv, new Date());
    const replayArgs = parse(["--target=replay", `--expect-branch=${REPLAY_BRANCH}`, privateArg]);
    const productionArgs = parse([...productionArgv, privateArg, "--without-check"]);
    expect(() => chooseDatabase(productionArgs, { DATABASE_URL_UNPOOLED: branchUrl("localhost", KNOWN_PRODUCTION_BRANCH_ID) })).not.toThrow();
    expect(() => chooseDatabase(replayArgs, replayEnv(branchUrl("localhost", REPLAY_BRANCH)))).not.toThrow();
    const message = (run: () => unknown) => {
      try {
        run();
      } catch (error) {
        return (error as Error).message;
      }
      return "ACCEPTED";
    };
    expectNamesOptionsOnly(message(() => chooseDatabase(productionArgs, { DATABASE_URL_UNPOOLED: branchUrl("db.invalid", KNOWN_PRODUCTION_BRANCH_ID) })));
    expectNamesOptionsOnly(message(() => chooseDatabase(replayArgs, replayEnv(branchUrl("db.invalid", REPLAY_BRANCH)))));
    expectNamesOptionsOnly(message(() => chooseDatabase(replayArgs, replayEnv(branchUrl("localhost", REPLAY_BRANCH, "-c search_path=a -c statement_timeout=1")))));
    expectNamesOptionsOnly(message(() => chooseDatabase(replayArgs, replayEnv(branchUrl("localhost.evil.com", REPLAY_BRANCH)))));
  });

  it("replayGuard: local search path accepted, remote and extra settings refused", () => {
    expect(requireReplayDatabaseUrl(urlWith(SEARCH_PATH), {})).toContain("search_path");
    const message = (url: string) => {
      try {
        requireReplayDatabaseUrl(url, {});
      } catch (error) {
        return (error as Error).message;
      }
      return "ACCEPTED";
    };
    expectNamesOptionsOnly(message(urlWith(SEARCH_PATH, "db.invalid")));
    expectNamesOptionsOnly(message(urlWith(`${SEARCH_PATH} -c statement_timeout=1`)));
  });
});
