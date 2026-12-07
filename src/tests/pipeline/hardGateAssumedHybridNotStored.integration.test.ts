import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { isLocalPostgresConnectionString } from "../../db/pgSsl.js";
import { runHardGates } from "../../pipeline/hardGate.js";
import { openPipelineStack, type PipelineStack } from "../fixtures/pipelineStackFixture.js";

// Test seam: the gate's global result is forced to PASS with an assumed-hybrid work mode, a state the gate does not produce today
// (an assumed-hybrid job ends NEEDS_VERIFICATION). The status UPDATEs must still never store ASSUMED_HYBRID for a page that was not read.
const forced = vi.hoisted(() => ({ on: false }));
vi.mock("../../services/criteria.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../services/criteria.js")>();
  return {
    ...original,
    applyGlobalGates: (...args: Parameters<typeof original.applyGlobalGates>) => {
      const result = original.applyGlobalGates(...args);
      return forced.on
        ? { ...result, status: "PASS", rejection_codes: [], workability_facts: { ...result.workability_facts, workplace_type: "ASSUMED_HYBRID" } }
        : result;
    },
  };
});

const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "";
const skipReal = !databaseUrl || !isLocalPostgresConnectionString(databaseUrl);
if (process.env.REQUIRE_POSTGRES_INTEGRATION === "true" && skipReal) {
  throw new Error("CI must run the assumed-hybrid storage test against its PostgreSQL service.");
}

let stack: PipelineStack | undefined;
const s = (): PipelineStack => {
  if (!stack) throw new Error("not initialised");
  return stack;
};
afterEach(() => { forced.on = false; vi.unstubAllGlobals(); });

describe.skipIf(skipReal)("hard gate never stores an assumed work mode for a page it did not read (PostgreSQL)", () => {
  beforeAll(async () => { stack = await openPipelineStack(databaseUrl, "assumedhybrid"); }, 180_000);
  afterAll(async () => { await stack?.close(); });

  async function gate(key: string, url: string | null, reprocess = true) {
    const seeded = await s().seedRoutableJob(key, { workplaceType: "UNKNOWN", location: "Asia" });
    if (!url) await s().db.query(`UPDATE canonical_jobs SET canonical_url = '' WHERE id = $1`, [seeded.canonicalJobId]);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html></html>", { status: 200 })));
    forced.on = true;
    await runHardGates(s().db, { context: s().ctx, canonicalJobIds: [seeded.canonicalJobId], reprocess });
    const { rows } = await s().db.query(`SELECT gate_decision, workplace_type FROM canonical_jobs WHERE id = $1`, [seeded.canonicalJobId]);
    return rows[0];
  }

  it("keeps the stored work mode when the page was not read, although the forced gate result is PASS with ASSUMED_HYBRID", async () => {
    const row = await gate("not-read", "https://example.test/not-read");
    expect(row).toEqual({ gate_decision: "PASS", workplace_type: "UNKNOWN" });
  });

  it("the seam works: with no page involved (no link) the same forced result is stored", async () => {
    const row = await gate("no-link", null);
    expect(row).toEqual({ gate_decision: "PASS", workplace_type: "ASSUMED_HYBRID" });
  });
});
