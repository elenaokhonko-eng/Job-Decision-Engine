import { describe, expect, it } from "vitest";

import { describeZeroCheck, REMATCH_WAIT_NO_ROUTE_A, REMATCH_WAIT_NO_ROUTE_B, reportedNotCountedLine } from "../../tasks/integrityZeroChecks.js";

const ID_A = "0a1b2c3d-1111-4222-8333-444455556666";
const ID_B = "9f8e7d6c-1111-4222-8333-444455556666";
const base = { name: "awaiting_rematch_over_limit", total: 0, sample: [] as string[] };

describe("awaiting_rematch_over_limit named lines (rendering)", () => {
  it("prints A and B as two separate counts with 8-character id prefixes and nothing else", () => {
    const check = {
      ...base,
      reportedNotCounted: { [REMATCH_WAIT_NO_ROUTE_A]: 236, [REMATCH_WAIT_NO_ROUTE_B]: 29 },
      reportedNotCountedSample: { [REMATCH_WAIT_NO_ROUTE_A]: [ID_A], [REMATCH_WAIT_NO_ROUTE_B]: [ID_B] },
    };
    expect(reportedNotCountedLine(check)).toBe(
      `Reported, not counted by awaiting_rematch_over_limit: ${REMATCH_WAIT_NO_ROUTE_A}=236 (first ids: 0a1b2c3d), ${REMATCH_WAIT_NO_ROUTE_B}=29 (first ids: 9f8e7d6c).`,
    );
    const described = describeZeroCheck(check);
    expect(described.status).toBe("OK");
    expect(described.line).not.toContain(ID_A);
  });

  it("a zero count is not printed, and the names say what the group is", () => {
    const check = { ...base, reportedNotCounted: { [REMATCH_WAIT_NO_ROUTE_A]: 0, [REMATCH_WAIT_NO_ROUTE_B]: 1 }, reportedNotCountedSample: { [REMATCH_WAIT_NO_ROUTE_B]: [ID_B] } };
    expect(reportedNotCountedLine(check)).not.toContain(REMATCH_WAIT_NO_ROUTE_A);
    expect(REMATCH_WAIT_NO_ROUTE_A).toContain("match_blocked_on_content_no_route");
    expect(REMATCH_WAIT_NO_ROUTE_B).toContain("prequalified_no_match_task_no_route");
  });
});
