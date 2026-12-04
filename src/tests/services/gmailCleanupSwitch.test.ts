import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { load } from "js-yaml";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanProcessedFolder } from "../../../scripts/delete_processed_emails.js";
import { GmailApiClient, GmailCleanupDisabledError, isGmailCleanupEnabled } from "../../services/gmailApi.js";
import { reconcileTerminalGmailAlerts } from "../../services/gmailLifecycle.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const OFF_VALUES: Array<[string, NodeJS.ProcessEnv]> = [
  ["unset", {}],
  ["empty", { GMAIL_CLEANUP_ENABLED: "" }],
  ["false", { GMAIL_CLEANUP_ENABLED: "false" }],
  ["TRUE", { GMAIL_CLEANUP_ENABLED: "TRUE" }],
  ["1", { GMAIL_CLEANUP_ENABLED: "1" }],
];
const ON: NodeJS.ProcessEnv = { GMAIL_CLEANUP_ENABLED: "true" };

function lineageRow(id: string, inFlight: boolean) {
  return {
    id: `row-${id}`,
    gmail_message_id: id,
    subject: "Synthetic alert",
    lifecycle_status: "PROCESSED",
    processed: true,
    has_error: false,
    total_observations: "1",
    total_canonical_jobs: "1",
    terminal_jobs_count: inFlight ? "0" : "1",
    in_flight_jobs_count: inFlight ? "1" : "0",
  };
}

/** One finished alert, plus a finished and an unfinished message under the old Processed label. */
function stubMailbox() {
  const statements: string[] = [];
  const pool: any = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      statements.push(sql);
      if (sql.includes("FROM workspaces")) return { rows: [{ id: "ws-test", name: "test" }] };
      if (sql.includes("rea.gmail_message_id = $2")) {
        const id = String(params[1]);
        return { rows: [lineageRow(id, id === "msg-old-open")] };
      }
      if (sql.includes("FROM raw_email_alerts rea")) return { rows: [lineageRow("msg-done", false)] };
      return { rows: [], rowCount: 1 };
    }),
  };
  const mutations = {
    markRead: vi.fn(async () => undefined),
    modifyMessageLabels: vi.fn(async () => undefined),
    trashMessage: vi.fn(async () => undefined),
    deleteMessage: vi.fn(async () => undefined),
    moveToInProcessing: vi.fn(async () => undefined),
    markProcessed: vi.fn(async () => undefined),
    ensureLabel: vi.fn(async () => ({ id: "lbl-new", name: "Jobs-Alerts-In-Processing" })),
  };
  const gmailClient: any = {
    listLabels: vi.fn(async () => [{ id: "lbl-legacy", name: "Jobs-Alerts-Processed" }]),
    listMessageIdsByLabel: vi.fn(async () => ["msg-old-done", "msg-old-open"]),
    ...mutations,
  };
  const writes = () => statements.filter((sql) => /\b(UPDATE|INSERT|DELETE)\b/i.test(sql));
  return { pool, gmailClient, mutations, writes };
}

describe("Gmail cleanup switch", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("is on only for exactly \"true\"", () => {
    for (const [, env] of OFF_VALUES) expect(isGmailCleanupEnabled(env)).toBe(false);
    expect(isGmailCleanupEnabled({ GMAIL_CLEANUP_ENABLED: " true" })).toBe(false);
    expect(isGmailCleanupEnabled(ON)).toBe(true);
  });

  it.each(OFF_VALUES)("changes no mail and writes no row when the switch is %s", async (_name, env) => {
    const { pool, gmailClient, mutations, writes } = stubMailbox();

    const result = await reconcileTerminalGmailAlerts({ pool, gmailClient, env, dryRun: false });

    for (const mutation of Object.values(mutations)) expect(mutation).not.toHaveBeenCalled();
    expect(writes()).toEqual([]);
    expect(result).toMatchObject({
      cleanupEnabled: false,
      eligibleTerminalAlerts: 1,
      trashedAlerts: 0,
      legacyProcessedTerminalEligible: 1,
      legacyProcessedTrashed: 0,
      errors: [],
    });
  });

  it("writes no row without Gmail credentials either, so no email is marked trashed", async () => {
    const { pool, writes } = stubMailbox();

    const result = await reconcileTerminalGmailAlerts({ pool, env: {} });

    expect(writes()).toEqual([]);
    expect(result.trashedAlerts).toBe(0);
  });

  it("reads the process environment when no environment is passed", async () => {
    vi.stubEnv("GMAIL_CLEANUP_ENABLED", "");
    const { pool, gmailClient, mutations } = stubMailbox();

    await reconcileTerminalGmailAlerts({ pool, gmailClient });

    expect(mutations.trashMessage).not.toHaveBeenCalled();
  });

  it("trashes the same mailbox when the switch is \"true\" (the stub can detect a trash)", async () => {
    const { pool, gmailClient, mutations, writes } = stubMailbox();

    const result = await reconcileTerminalGmailAlerts({ pool, gmailClient, env: ON });

    expect(mutations.trashMessage.mock.calls).toEqual([["msg-done"], ["msg-old-done"]]);
    expect(writes().length).toBeGreaterThan(0);
    expect(result.cleanupEnabled).toBe(true);
  });

  describe("mail client", () => {
    function client(env: NodeJS.ProcessEnv) {
      const sent: string[] = [];
      const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes("/token")) return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }));
        sent.push(`${init?.method} ${url.split("/users/me")[1]}`);
        if (url.endsWith("/labels")) {
          return new Response(JSON.stringify({ labels: [{ id: "TRASH", name: "TRASH" }, { id: "lbl", name: "Held" }] }));
        }
        return new Response("{}");
      });
      const gmail = new GmailApiClient(
        { clientId: "c", clientSecret: "s", refreshToken: "r" },
        { fetchImpl: fetchImpl as unknown as typeof fetch, env }
      );
      return { gmail, sent };
    }

    it.each(OFF_VALUES)("sends no trash, delete or cleanup relabel when the switch is %s", async (_name, env) => {
      const { gmail, sent } = client(env);

      await expect(gmail.trashMessage("m")).rejects.toBeInstanceOf(GmailCleanupDisabledError);
      await expect(gmail.deleteMessage("m")).rejects.toBeInstanceOf(GmailCleanupDisabledError);
      await expect(gmail.markRead("m")).rejects.toBeInstanceOf(GmailCleanupDisabledError);
      await expect(gmail.modifyMessageLabels("m", { removeLabelIds: ["lbl"] })).rejects.toBeInstanceOf(
        GmailCleanupDisabledError
      );
      expect(sent).toEqual([]);
    });

    it("refuses a move that would put a message in Trash through a label name", async () => {
      const { gmail, sent } = client({});

      await expect(gmail.moveToInProcessing("m", { inProcessingLabelName: "TRASH" })).rejects.toBeInstanceOf(
        GmailCleanupDisabledError
      );
      expect(sent).toEqual(["GET /labels"]);
    });

    it("leaves ingestion's move of a staged alert as it was", async () => {
      const { gmail, sent } = client({});

      await gmail.moveToInProcessing("m", { sourceLabelId: "source", inProcessingLabelName: "Held" });

      expect(sent).toEqual(["GET /labels", "POST /messages/m/modify"]);
    });

    it("sends the trash request when the switch is \"true\"", async () => {
      const { gmail, sent } = client(ON);

      await gmail.trashMessage("m");

      expect(sent).toEqual(["POST /messages/m/trash"]);
    });
  });

  it("the manual permanent-delete script refuses to start while off", async () => {
    vi.stubEnv("GMAIL_CLEANUP_ENABLED", "");

    await expect(cleanProcessedFolder()).rejects.toBeInstanceOf(GmailCleanupDisabledError);
  });

  it("every workflow step that runs a Gmail cleanup passes the repository variable, default off", () => {
    const directory = path.join(repoRoot, ".github/workflows");
    const found: string[] = [];
    for (const file of fs.readdirSync(directory)) {
      const workflow = load(fs.readFileSync(path.join(directory, file), "utf8")) as {
        jobs?: Record<string, { steps?: Array<{ run?: string; env?: Record<string, string> }> }>;
      };
      for (const job of Object.values(workflow.jobs ?? {})) {
        for (const step of job.steps ?? []) {
          if (!/cleanup_gmail|delete_processed_emails/.test(step.run ?? "")) continue;
          found.push(file);
          expect(step.env?.GMAIL_CLEANUP_ENABLED, file).toBe("${{ vars.GMAIL_CLEANUP_ENABLED || 'false' }}");
        }
      }
    }
    expect(found.sort()).toEqual(["ingest.yml", "process_backlog.yml"]);
  });
});
