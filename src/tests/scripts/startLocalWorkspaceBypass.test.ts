import { describe, expect, it, vi } from "vitest";

import { buildWorkspaceLaunchPlan } from "../../../scripts/start_local_workspace.js";
import { naiveEnvFileNames } from "../../app/localWorkspace/environment.js";
import { WorkspacePreflightError, verifyWorkspaceDatabase } from "../../app/localWorkspace/preflight.js";
import { readAiWorkSettings } from "../../platform/config/aiWorkConfig.js";

describe("local classification cannot be bypassed", () => {
  const base = { workspaceKey: "default", userKey: "local_user" };
  const never = vi.fn(async () => undefined) as any;

  it("refuses a loopback URL whose query names another host, and an unparseable string naming localhost", async () => {
    for (const databaseUrl of [
      "postgres://u:p@localhost/db?host=db.example.test",
      "postgres://u:p@localhost/db?hostaddr=1.2.3.4",
      "postgres://u:p@127.0.0.1/db?HOST=db.example.test",
      "postgresql://localhost/db?service=x",
      "postgresql://localhost/db?SERVICE=x",
      "postgresql://localhost/db?passfile=/tmp/x",
      "postgresql://localhost/db?PassFile=/tmp/x",
      "postgresql://localhost/db?%73ervice=x",
      "postgresql://localhost/db?pass%66ile=/tmp/x",
      "postgresql://localhost/db?sslpassfile=/tmp/x",
      "postgresql://localhost/db?SSLPassFile=/tmp/x",
      "postgresql://localhost/db?ssl%70assfile=/tmp/x",
      "postgresql://localhost/db?port=6543",
      "postgresql://localhost/db?user=x",
      "postgresql://localhost/db?password=x",
      "postgresql://localhost/db?options=-c%20x%3D1",
      "not a url but mentions localhost",
      "/var/run/postgresql localhost",
    ]) {
      await expect(verifyWorkspaceDatabase({ ...base, databaseUrl, expectBranch: null }, { readOnlySession: never }))
        .rejects.toThrow(WorkspacePreflightError);
    }
    expect(never).not.toHaveBeenCalled();
  });

  it("still treats a plain loopback URL as local", async () => {
    const lines = await verifyWorkspaceDatabase(
      { ...base, databaseUrl: "postgresql://u:p@127.0.0.1:5432/db", expectBranch: null },
      { readOnlySession: never },
    );
    expect(lines.join(" ")).toContain("local PostgreSQL");
  });
});

describe("names Streamlit's naive .env loader would set", () => {
  it("are blanked even when dotenv does not see them", () => {
    const text = 'A="line one\nGITHUB_TOKEN=inside-a-quoted-value\nend"\n# NOTE=x\nPLAIN=1\n';
    expect(naiveEnvFileNames(text)).toEqual(["A", "GITHUB_TOKEN", "PLAIN"]);
    const launch = buildWorkspaceLaunchPlan({
      env: { PATH: "/bin" }, envFile: {}, extraFileNames: naiveEnvFileNames(text), platform: "linux", generateToken: () => "t1",
    });
    expect(launch.streamlitEnv.GITHUB_TOKEN).toBe("");
    expect(launch.apiEnv.GITHUB_TOKEN).toBe("");
  });
});

describe("empty AI_EVALUATION_* values", () => {
  it("read as unset, not invalid", () => {
    const settings = readAiWorkSettings({ AI_EVALUATION_ENABLED: "", AI_EVALUATION_SCORE_CUTOFF: "", AI_EVALUATION_SCORE_POLICY: "" });
    expect(settings).toEqual({ mode: "HELD", reason: "AI_EVALUATION_NOT_ENABLED" });
  });
});
