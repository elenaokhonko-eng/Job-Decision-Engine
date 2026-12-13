import { describe, expect, it, vi } from "vitest";

import {
  buildStreamlitArgs,
  buildWorkspaceLaunchPlan,
  describeLaunchPlan,
} from "../../../scripts/start_local_workspace.js";
import {
  FORBIDDEN_CHILD_ENV_PATTERNS,
  assertNoForbiddenChildEnvironment,
} from "../../app/localWorkspace/environment.js";
import {
  WorkspacePreflightError,
  assertNoStreamlitSecretsFile,
  findStreamlitSecretsFiles,
  parseWorkspaceArguments,
  verifyWorkspaceDatabase,
} from "../../app/localWorkspace/preflight.js";

const FAKE_BRANCH = "br-test-branch-0001";
const OTHER_BRANCH = "br-other-branch-0002";
const REMOTE_URL = "postgresql://user:pw-not-printed@ep-example-pooler.c-3.example.neon.tech/db?sslmode=require";

const HOSTILE_ENV: NodeJS.ProcessEnv = {
  PATH: "/bin",
  HOME: "/home/x",
  DATABASE_URL: REMOTE_URL,
  DATABASE_URL_UNPOOLED: "postgresql://unpooled",
  GEMINI_API_KEY: "gemini-key",
  OPENAI_API_KEY: "openai-key",
  DOCUMENT_PRIMARY_MODEL: "doc-model",
  EVALUATION_PRIMARY_MODEL: "eval-model",
  MANUAL_COVER_LETTER_AI: "true",
  AI_EVALUATION_ENABLED: "true",
  AI_EVALUATION_MAX_JOBS: "5",
  GMAIL_CLIENT_SECRET: "g",
  GMAIL_REFRESH_TOKEN: "g",
  SEARCHAPI_KEY: "s",
  LINKEDIN_LI_AT: "l",
  JOB_ARCHIVING_ENABLED: "true",
  GITHUB_TOKEN: "gh",
  GH_TOKEN: "gh",
  REPLAY_DATABASE_URL: "postgresql://replay",
  REPLAY_BRANCH_ID: FAKE_BRANCH,
  HTTP_PROXY: "http://proxy", HTTPS_PROXY: "http://proxy", http_proxy: "http://proxy", https_proxy: "http://proxy",
  ALL_PROXY: "http://proxy",
  JDEC_WORKSPACE_EXPECT_BRANCH: FAKE_BRANCH,
};

function plan(overrides: Partial<Parameters<typeof buildWorkspaceLaunchPlan>[0]> = {}) {
  return buildWorkspaceLaunchPlan({
    env: HOSTILE_ENV, envFile: {}, platform: "linux", generateToken: () => "tk-9f3a1c", ...overrides,
  });
}

describe("allow-listed child environments", () => {
  it("never passes a forbidden variable to either child, and drops proxy variables", () => {
    const launch = plan();
    for (const env of [launch.apiEnv, launch.streamlitEnv]) {
      const names = Object.entries(env).filter(([, value]) => value !== "").map(([name]) => name);
      for (const name of names) {
        expect(FORBIDDEN_CHILD_ENV_PATTERNS.some((pattern) => pattern.test(name)), name).toBe(false);
      }
      expect(env.HTTP_PROXY).toBeUndefined();
      expect(env.HTTPS_PROXY).toBeUndefined();
      expect(env.http_proxy).toBeUndefined();
      expect(env.https_proxy).toBeUndefined();
      expect(env.ALL_PROXY).toBeUndefined();
      expect(env.JDEC_WORKSPACE_EXPECT_BRANCH).toBeUndefined();
      expect(env.DATABASE_URL_UNPOOLED).toBeUndefined();
    }
  });

  it("gives the API the database, token, address, model settings and document-writer settings only", () => {
    const { apiEnv } = plan();
    expect(apiEnv.DATABASE_URL).toBe(REMOTE_URL);
    expect(apiEnv.JDEC_API_TOKEN).toBe("tk-9f3a1c");
    expect(apiEnv.API_HOST).toBe("127.0.0.1");
    expect(apiEnv.PORT).toBe("3000");
    expect(apiEnv.PATH).toBe("/bin");
    expect(apiEnv.GEMINI_API_KEY).toBe("gemini-key");
    expect(apiEnv.OPENAI_API_KEY).toBe("openai-key");
    expect(apiEnv.DOCUMENT_PRIMARY_MODEL).toBe("doc-model");
    expect(apiEnv.MANUAL_COVER_LETTER_AI).toBe("true");
    expect(apiEnv.AI_EVALUATION_ENABLED).toBeUndefined();
    expect(apiEnv.GMAIL_CLIENT_SECRET).toBeUndefined();
  });

  it("gives Streamlit the database, API address and token, loopback NO_PROXY and no provider key", () => {
    const { streamlitEnv } = plan();
    expect(streamlitEnv.DATABASE_URL).toBe(REMOTE_URL);
    expect(streamlitEnv.JDEC_API_BASE_URL).toBe("http://127.0.0.1:3000");
    expect(streamlitEnv.JDEC_API_TOKEN).toBe("tk-9f3a1c");
    expect(streamlitEnv.NO_PROXY).toBe("127.0.0.1,localhost");
    expect(streamlitEnv.no_proxy).toBe("127.0.0.1,localhost");
    expect(streamlitEnv.GEMINI_API_KEY).toBeUndefined();
    expect(streamlitEnv.OPENAI_API_KEY).toBeUndefined();
    expect(streamlitEnv.GITHUB_TOKEN).toBeUndefined();
    expect(streamlitEnv.GH_TOKEN).toBeUndefined();
    expect(streamlitEnv.MANUAL_COVER_LETTER_AI).toBeUndefined();
    // Names of models it displays are passed; keys are not.
    expect(streamlitEnv.EVALUATION_PRIMARY_MODEL).toBe("eval-model");
  });

  it("blanks names that .env files hold, because the children load those files without overriding", () => {
    const launch = plan({
      env: { PATH: "/bin" },
      envFile: { GITHUB_TOKEN: "from-local", GEMINI_API_KEY: "local-gemini" },
      dotEnvFile: { GMAIL_REFRESH_TOKEN: "from-dotenv", DATABASE_URL: "postgresql://localhost/db" },
    });
    expect(launch.apiEnv.GITHUB_TOKEN).toBe("");
    expect(launch.apiEnv.GMAIL_REFRESH_TOKEN).toBe("");
    expect(launch.streamlitEnv.GITHUB_TOKEN).toBe("");
    expect(launch.streamlitEnv.GEMINI_API_KEY).toBe("");
    // An allowed name that only a file holds is passed explicitly.
    expect(launch.apiEnv.GEMINI_API_KEY).toBe("local-gemini");
    expect(launch.apiEnv.DATABASE_URL).toBe("postgresql://localhost/db");
    expect(Object.values(launch.streamlitEnv)).not.toContain("from-dotenv");
  });

  it("the guard refuses a forbidden name that carries a value", () => {
    expect(() => assertNoForbiddenChildEnvironment("API", { GMAIL_X: "v" })).toThrow(/GMAIL_X/);
    expect(() => assertNoForbiddenChildEnvironment("API", { GMAIL_X: "" })).not.toThrow();
  });

  it("describes the configuration by names only", () => {
    const text = describeLaunchPlan(plan()).join("\n");
    expect(text).toContain("DOCUMENT_PRIMARY_MODEL");
    expect(text).toContain("GEMINI_API_KEY");
    for (const value of ["doc-model", "gemini-key", "openai-key", "pw-not-printed", "tk-9f3a1c"]) expect(text).not.toContain(value);
  });
});

describe("Streamlit arguments", () => {
  it("turns browser checks on and binds to loopback", () => {
    const args = buildStreamlitArgs(8501);
    const value = (flag: string) => args[args.indexOf(flag) + 1];
    expect(value("--server.enableCORS")).toBe("true");
    expect(value("--server.enableXsrfProtection")).toBe("true");
    expect(value("--server.address")).toBe("127.0.0.1");
    expect(value("--server.headless")).toBe("true");
    expect(value("--browser.gatherUsageStats")).toBe("false");
    expect(value("--server.port")).toBe("8501");
  });
});

describe("expected branch argument", () => {
  it("reads --expect-branch, both spellings, then the environment", () => {
    expect(parseWorkspaceArguments([`--expect-branch=${FAKE_BRANCH}`], {}).expectBranch).toBe(FAKE_BRANCH);
    expect(parseWorkspaceArguments(["--expect-branch", FAKE_BRANCH], {}).expectBranch).toBe(FAKE_BRANCH);
    expect(parseWorkspaceArguments([], { JDEC_WORKSPACE_EXPECT_BRANCH: FAKE_BRANCH }).expectBranch).toBe(FAKE_BRANCH);
    expect(parseWorkspaceArguments([], {}).expectBranch).toBeNull();
  });

  it("refuses a malformed branch, an empty value and an unknown argument", () => {
    expect(() => parseWorkspaceArguments(["--expect-branch=main"], {})).toThrow(/br-/);
    expect(() => parseWorkspaceArguments(["--expect-branch="], {})).toThrow(/needs a branch id/);
    expect(() => parseWorkspaceArguments(["--apply"], {})).toThrow(/Unknown argument/);
  });
});

describe("production-branch check", () => {
  const base = { workspaceKey: "default", userKey: "local_user" };

  function session(identity: { databaseName: string | null; branchId: string | null }, membership: boolean) {
    const queries: string[] = [];
    const readOnlySession = vi.fn(async (_connection: unknown, approve: (i: typeof identity) => void, work: (db: any) => Promise<unknown>) => {
      approve(identity);
      return work({
        query: async (sql: string) => {
          queries.push(sql);
          return { rows: membership ? [{ workspace_id: "w", user_id: "u", role: "OWNER" }] : [] };
        },
      });
    });
    return { readOnlySession: readOnlySession as any, queries, spy: readOnlySession };
  }

  it("does not connect to a local database", async () => {
    const { readOnlySession, spy } = session({ databaseName: "d", branchId: null }, true);
    const lines = await verifyWorkspaceDatabase(
      { ...base, databaseUrl: "postgresql://postgres:pw@localhost:5432/jde", expectBranch: null },
      { readOnlySession },
    );
    expect(spy).not.toHaveBeenCalled();
    expect(lines.join(" ")).toContain("local PostgreSQL");
  });

  it("refuses a remote database when no expected branch is given, without connecting", async () => {
    const { readOnlySession, spy } = session({ databaseName: "d", branchId: FAKE_BRANCH }, true);
    await expect(verifyWorkspaceDatabase({ ...base, databaseUrl: REMOTE_URL, expectBranch: null }, { readOnlySession }))
      .rejects.toThrow(/--expect-branch/);
    expect(spy).not.toHaveBeenCalled();
  });

  it("refuses a branch mismatch, a missing branch and the known production branch, never printing the URL", async () => {
    for (const branchId of [OTHER_BRANCH, null]) {
      const { readOnlySession } = session({ databaseName: "d", branchId }, true);
      const error = await verifyWorkspaceDatabase({ ...base, databaseUrl: REMOTE_URL, expectBranch: FAKE_BRANCH }, { readOnlySession })
        .catch((caught: Error) => caught);
      expect(error).toBeInstanceOf(WorkspacePreflightError);
      expect((error as Error).message).toMatch(/Refusing to start/);
      expect((error as Error).message).not.toContain("pw-not-printed");
      expect((error as Error).message).not.toContain("neon.tech");
    }
  });

  it("refuses a database without an ACTIVE membership for the default workspace and user", async () => {
    const { readOnlySession } = session({ databaseName: "d", branchId: FAKE_BRANCH }, false);
    await expect(verifyWorkspaceDatabase({ ...base, databaseUrl: REMOTE_URL, expectBranch: FAKE_BRANCH }, { readOnlySession }))
      .rejects.toThrow(/no ACTIVE membership/);
  });

  it("accepts the expected branch with a membership, reads only, and uses the direct endpoint", async () => {
    const { readOnlySession, spy, queries } = session({ databaseName: "d", branchId: FAKE_BRANCH.toUpperCase() }, true);
    const lines = await verifyWorkspaceDatabase({ ...base, databaseUrl: REMOTE_URL, expectBranch: FAKE_BRANCH }, { readOnlySession });
    expect(lines.join(" ")).toContain(FAKE_BRANCH);
    expect(lines.join(" ")).not.toContain("pw-not-printed");
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatch(/^\s*SELECT/i);
    const connection = spy.mock.calls[0]![0] as { connectionString: string };
    expect(connection.connectionString).not.toContain("-pooler");
  });

  it("reports a driver failure as class and code only", async () => {
    const readOnlySession = vi.fn(async () => {
      throw Object.assign(new Error("connect ECONNREFUSED ep-secret-host.neon.tech:5432"), { code: "ECONNREFUSED" });
    }) as any;
    const error = await verifyWorkspaceDatabase({ ...base, databaseUrl: REMOTE_URL, expectBranch: FAKE_BRANCH }, { readOnlySession })
      .catch((caught: Error) => caught);
    expect((error as Error).message).toContain("ECONNREFUSED");
    expect((error as Error).message).not.toContain("ep-secret-host");
  });
});

describe("Streamlit secrets.toml", () => {
  const root = "/repo";
  const home = "/home/x";

  it("finds nothing when neither file exists (a template file is not a secrets file)", () => {
    const exists = (file: string) => file.endsWith("secrets.toml.template");
    expect(findStreamlitSecretsFiles({ repoRoot: root, homeDir: home, exists })).toEqual([]);
    expect(() => assertNoStreamlitSecretsFile({ repoRoot: root, homeDir: home, exists })).not.toThrow();
  });

  it("refuses to start when either file exists", () => {
    const inHome = (file: string) => file.replace(/\\/g, "/") === "/home/x/.streamlit/secrets.toml";
    const inRepo = (file: string) => file.replace(/\\/g, "/").endsWith("/repo/.streamlit/secrets.toml");
    expect(() => assertNoStreamlitSecretsFile({ repoRoot: root, homeDir: home, exists: inHome })).toThrow(/~\/\.streamlit\/secrets\.toml/);
    expect(() => assertNoStreamlitSecretsFile({ repoRoot: root, homeDir: home, exists: inRepo })).toThrow(/in the checkout/);
  });
});
