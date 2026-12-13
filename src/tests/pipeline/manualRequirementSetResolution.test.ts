import { describe, expect, it } from "vitest";

import { MANUAL_QUOTED_EXTRACTOR_VERSION, resolveManualRequirementSet } from "../../pipeline/requirementsExtractor.js";

const ACTIVE = "00000000-0000-4000-8000-0000000000a1";
const MANUAL = "00000000-0000-4000-8000-0000000000b2";

/** Answers the three reads of the resolver in the order it issues them; the SQL text decides which row set. */
function fakeClient(rows: { activeCompleted: boolean; manualSetId: string | null; latestStatus: Record<string, string | null> }) {
  const query = async (sql: string, params: unknown[]) => {
    if (sql.includes("SELECT status FROM requirement_extraction_runs")) {
      const status = rows.latestStatus[String(params[2])] ?? null;
      return { rows: status ? [{ status }] : [] };
    }
    if (sql.includes("status = 'COMPLETED' LIMIT 1")) return { rows: rows.activeCompleted ? [{ "?column?": 1 }] : [] };
    if (sql.includes("FROM requirement_sets rs")) {
      expect(params[2]).toBe(MANUAL_QUOTED_EXTRACTOR_VERSION);
      return { rows: rows.manualSetId ? [{ id: rows.manualSetId }] : [] };
    }
    throw new Error(`Unexpected query: ${sql.slice(0, 60)}`);
  };
  return { query } as never;
}

describe("resolveManualRequirementSet", () => {
  it("keeps the pipeline's set when it already has a completed AI run, ignoring any manual set", async () => {
    const result = await resolveManualRequirementSet(fakeClient({ activeCompleted: true, manualSetId: MANUAL, latestStatus: {} }), "ws", "jv", ACTIVE);
    expect(result).toEqual({ requirementSetId: ACTIVE, source: "ACTIVE_QUOTED", quotedRunStatus: "COMPLETED" });
  });

  it("binds to the manual set, whatever the status of its latest run, when the active set is rules-only", async () => {
    for (const status of ["COMPLETED", "FAILED"]) {
      const result = await resolveManualRequirementSet(fakeClient({ activeCompleted: false, manualSetId: MANUAL, latestStatus: { [MANUAL]: status } }), "ws", "jv", ACTIVE);
      expect(result).toEqual({ requirementSetId: MANUAL, source: "MANUAL_QUOTED", quotedRunStatus: status });
    }
  });

  it("falls back to the rules-only active set when nothing was extracted", async () => {
    const result = await resolveManualRequirementSet(fakeClient({ activeCompleted: false, manualSetId: null, latestStatus: {} }), "ws", "jv", ACTIVE);
    expect(result).toEqual({ requirementSetId: ACTIVE, source: "ACTIVE_RULES_ONLY", quotedRunStatus: null });
  });
});
