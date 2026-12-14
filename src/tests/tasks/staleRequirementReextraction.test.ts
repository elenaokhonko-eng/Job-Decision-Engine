import { describe, expect, it } from "vitest";

import { parseArguments, runReextractCommand, validateJobVersions } from "../../app/staleRequirementReextraction/run.js";
import { refusalFor, type VersionRow } from "../../tasks/staleRequirementReextraction.js";

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

describe("reextract_stale_requirements arguments and refusals (no database)", () => {
  it("takes --job-version repeatedly, at most 10, as distinct UUIDs", () => {
    const args = parseArguments(["--target", "replay", `--job-version=${ID(1)}`, `--job-version=${ID(2)}`, "--allow-partial"]);
    expect(args.jobVersions).toEqual([ID(1), ID(2)]);
    expect(args.allowPartial).toBe(true);
    expect(args.apply).toBe(false);
    expect(validateJobVersions(args.jobVersions)).toHaveLength(2);
    expect(() => validateJobVersions([])).toThrow();
    expect(() => validateJobVersions(Array.from({ length: 11 }, (_, i) => ID(i + 1)))).toThrow();
    expect(() => validateJobVersions(["not-a-uuid"])).toThrow();
    expect(() => validateJobVersions([ID(1), ID(1).toUpperCase()])).toThrow();
    expect(() => parseArguments(["--unknown=1"])).toThrow();
  });

  it("refuses production without the confirmation flags, before any connection, and echoes no argument", async () => {
    const secret = "postgres://user:hunter2@example.invalid/db";
    const result = await runReextractCommand(["--target=production", `--job-version=${ID(1)}`], { DATABASE_URL_UNPOOLED: secret });
    expect(result.exitCode).toBe(1);
    expect(result.lines.join("\n")).not.toContain("hunter2");
    expect(result.lines[0]).toMatch(/^DRY RUN/);
    const apply = await runReextractCommand(["--target=replay", "--apply", `--job-version=${ID(1)}`], {});
    expect(apply.exitCode).toBe(1);
    expect(apply.lines.join("\n")).toContain("--confirm-workspace");
  });

  it("refuses a missing version and a version that is not the latest", () => {
    expect(refusalFor(null, ID(1))?.refusal).toBe("VERSION_NOT_FOUND");
    const row: VersionRow = {
      canonical_job_id: ID(9), latest_job_version_id: ID(2), processing_state: "MATCHED", routing_disposition: "ROUTED",
      active_set_id: ID(5), active_extractor_version: "old", description_text: null, has_source_content_evidence: true,
    };
    expect(refusalFor(row, ID(1))?.refusal).toBe("NOT_LATEST_VERSION");
  });
});
