import { describe, expect, it } from "vitest";

import { formatReport, parseArguments, runOwnerHoldCommand, validateInput } from "../../../app/ownerArchiveHolds/run.js";
import { KNOWN_PRODUCTION_BRANCH_ID } from "../../../db/migrationTarget.js";
import {
  OwnerHoldInputError,
  decideOwnerHoldAction,
  parseHoldDays,
  parseHoldReason,
  parseJobIdList,
} from "../../../modules/catalog/index.js";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const WORKSPACE = "33333333-3333-4333-8333-333333333333";

describe("parseJobIdList", () => {
  it("returns validated, lower-case, sorted ids", () => {
    expect(parseJobIdList(JSON.stringify([B.toUpperCase(), ` ${A} `]))).toEqual([A, B]);
  });
  it.each([
    ["not json", "{"],
    ["not an array", JSON.stringify({ ids: [A] })],
    ["empty", "[]"],
    ["a non-string", JSON.stringify([A, 5])],
    ["a non-uuid", JSON.stringify([A, "not-a-uuid"])],
    ["a duplicate", JSON.stringify([A, B, A.toUpperCase()])],
  ])("refuses %s", (_name, text) => {
    expect(() => parseJobIdList(text)).toThrow(OwnerHoldInputError);
  });
  it("does not echo the entries it refuses", () => {
    try {
      parseJobIdList(JSON.stringify([A, "secret-looking-entry"]));
    } catch (error) {
      expect((error as Error).message).not.toMatch(/secret-looking-entry/);
      expect((error as Error).message).toMatch(/Entry 2/);
    }
  });
});

describe("reason and days", () => {
  it("needs a reason", () => {
    expect(() => parseHoldReason(null)).toThrow(/required/);
    expect(() => parseHoldReason("   ")).toThrow(/required/);
    expect(parseHoldReason(" rated yes by owner ")).toBe("rated yes by owner");
    expect(() => parseHoldReason("x".repeat(1001))).toThrow(/at most/);
  });
  it("defaults to 365 days and allows 1 to 730", () => {
    expect(parseHoldDays(undefined)).toBe(365);
    expect(parseHoldDays("1")).toBe(1);
    expect(parseHoldDays("730")).toBe(730);
    for (const bad of ["0", "731", "-5", "1.5", "abc", ""]) expect(() => parseHoldDays(bad)).toThrow(OwnerHoldInputError);
  });
});

describe("decideOwnerHoldAction", () => {
  it("decides one action per job", () => {
    expect(decideOwnerHoldAction({ exists: false, archived: false, activeUserPreserveHold: false })).toBe("UNKNOWN_ID");
    expect(decideOwnerHoldAction({ exists: true, archived: true, activeUserPreserveHold: false })).toBe("SKIP_ARCHIVED");
    expect(decideOwnerHoldAction({ exists: true, archived: false, activeUserPreserveHold: true })).toBe("SKIP_ALREADY_HELD");
    expect(decideOwnerHoldAction({ exists: true, archived: false, activeUserPreserveHold: false })).toBe("CREATE_HOLD");
  });
});

describe("command arguments", () => {
  it("reads --key=value, --key value and flags", () => {
    expect(parseArguments(["--ids-file", "a.json", "--reason=r", "--days=30", `--workspace=${WORKSPACE}`, "--apply"])).toMatchObject({
      idsFile: "a.json", reason: "r", days: "30", workspace: WORKSPACE, apply: true,
    });
  });
  it("refuses unknown, empty and repeated options without echoing them", () => {
    for (const bad of [["--nope=1"], ["--reason="], ["--apply", "--apply"], ["--days=1", "--days=2"], ["positional"]]) {
      expect(() => parseArguments(bad)).toThrow(/not a known option/);
    }
  });
  it("validates input before any database is touched", () => {
    const base = parseArguments(["--ids-file=ids.json", "--reason=r", `--workspace=${WORKSPACE}`]);
    const read = () => JSON.stringify([A, B]);
    expect(validateInput(base, read)).toEqual({ ids: [A, B], reason: "r", days: 365, workspaceId: WORKSPACE });
    expect(() => validateInput({ ...base, workspace: null }, read)).toThrow(/--workspace/);
    expect(() => validateInput({ ...base, workspace: "nope" }, read)).toThrow(/--workspace/);
    expect(() => validateInput({ ...base, reason: null }, read)).toThrow(/--reason/);
    expect(() => validateInput({ ...base, idsFile: null }, read)).toThrow(/--ids-file/);
    expect(() => validateInput(base, () => "[]")).toThrow(/empty/);
    expect(() => validateInput(base, () => { throw new Error("ENOENT C:/private/ids.json"); })).toThrow(/could not be read/);
  });
  it("prints ids and counts only", () => {
    const lines = formatReport({
      rows: [{ canonicalJobId: A, exists: true, processingState: "MATCHED", archived: false, activeHoldUntil: null, activeUserPreserveHold: false, action: "CREATE_HOLD" }],
      counts: { CREATE_HOLD: 1, SKIP_ALREADY_HELD: 0, SKIP_ARCHIVED: 0, UNKNOWN_ID: 0 },
    });
    expect(lines).toEqual([
      `${A} exists=yes state=MATCHED archived=no active_hold_until=none user_preserve_hold=no action=CREATE_HOLD`,
      "ids=1 would_create=1 already_held=0 archived_skipped=0 unknown=0",
    ]);
  });
});

describe("command refuses before it connects", () => {
  const URL_TEXT = "postgres://user:secretpw@db.invalid:5432/neondb";
  const files = () => JSON.stringify([A]);
  const run = (argv: string[], env: Record<string, string | undefined> = {}) =>
    runOwnerHoldCommand(argv, env, { readIdsFile: files });
  const common = ["--ids-file=x.json", "--reason=r", `--workspace=${WORKSPACE}`];

  it("needs an explicit target", async () => {
    const result = await run(common);
    expect(result.exitCode).toBe(1);
    expect(result.lines.join("\n")).toMatch(/--target replay\|production is required/);
  });
  it("production needs --confirm-production and --expect-branch, and never falls back to DATABASE_URL", async () => {
    const noConfirm = await run([...common, "--target=production", `--expect-branch=${KNOWN_PRODUCTION_BRANCH_ID}`], { DATABASE_URL_UNPOOLED: URL_TEXT });
    expect(noConfirm.lines.join("\n")).toMatch(/--confirm-production/);
    const noBranch = await run([...common, "--target=production", "--confirm-production"], { DATABASE_URL_UNPOOLED: URL_TEXT });
    expect(noBranch.lines.join("\n")).toMatch(/--expect-branch/);
    const fallback = await run([...common, "--target=production", "--confirm-production", `--expect-branch=${KNOWN_PRODUCTION_BRANCH_ID}`], { DATABASE_URL: URL_TEXT });
    expect(fallback.lines.join("\n")).toMatch(/DATABASE_URL_UNPOOLED/);
    for (const result of [noConfirm, noBranch, fallback]) {
      expect(result.exitCode).toBe(1);
      expect(result.lines.join("\n")).not.toMatch(/secretpw|db\.invalid|postgres:/);
    }
  });
  it("refuses a bad list before choosing a database", async () => {
    const result = await runOwnerHoldCommand([...common, "--target=replay"], {}, { readIdsFile: () => JSON.stringify([A, A]) });
    expect(result.exitCode).toBe(1);
    expect(result.lines.join("\n")).toMatch(/repeats an earlier id/);
  });
});
