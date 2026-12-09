import { describe, expect, it } from "vitest";

import { forcedTaskRerouteIntent, isPlainGateVersionRefresh } from "../../tasks/forcedTaskReroute.js";
import { createTaskIntentV2 } from "../../tasks/taskIntent.js";
import type { ClaimedPipelineTask } from "../../tasks/pipelineTasks.js";

const WORKSPACE = "11111111-1111-4111-8111-111111111111";

function gateTask(payloadExtra: Record<string, unknown>, mode?: "ENSURE_CURRENT" | "FORCE_RECOMPUTE", taskType = "APPLY_HARD_GATES"): ClaimedPipelineTask {
  const payload: Record<string, unknown> = {
    canonical_job_id: "22222222-2222-4222-8222-222222222222",
    job_version_id: "33333333-3333-4333-8333-333333333333",
    ...payloadExtra,
  };
  const intent = createTaskIntentV2({
    workspaceId: WORKSPACE, taskType: taskType as never, stageVersion: "hard_gate_v1",
    producer: `stageTaskWorker:${taskType}`, requestId: "k", mode, payload,
  });
  return {
    taskId: "t", taskKey: `${taskType}:33333333-3333-4333-8333-333333333333:hard_gate_v1:gate-gate-test`, taskType,
    payload: { ...payload, task_intent: intent }, leaseId: "l", leaseExpiresAt: "", attemptNumber: 1, maxAttempts: 8,
  };
}

describe("the forced-task check stays strict", () => {
  it("a real forced task keeps its FORCE_RECOMPUTE intent", () => {
    const task = gateTask({ force_policy_recalculation: true });
    expect(forcedTaskRerouteIntent(task).mode).toBe("FORCE_RECOMPUTE");
    expect(isPlainGateVersionRefresh(task)).toBe(false);
  });

  it("an ENSURE_CURRENT task is still refused by the forced reroute", () => {
    const refresh = gateTask({ version_refresh: true, gate_rule_version: "gate-test" });
    expect(() => forcedTaskRerouteIntent(refresh)).toThrow(/non-forced TaskIntentV2 mode/);
  });

  it("only a plain gate version refresh is recognised as one", () => {
    expect(isPlainGateVersionRefresh(gateTask({ version_refresh: true }))).toBe(true);
    expect(isPlainGateVersionRefresh(gateTask({}))).toBe(false);
    expect(isPlainGateVersionRefresh(gateTask({ version_refresh: true }, undefined, "ROUTE_LANE"))).toBe(false);
    for (const extra of [
      { force_policy_recalculation: true }, { reprocess: true }, { reprocess_existing_state: true },
      { verification_answer_revision_id: "44444444-4444-4444-8444-444444444444" },
    ]) {
      expect(isPlainGateVersionRefresh(gateTask({ version_refresh: true, ...extra }))).toBe(false);
    }
    expect(isPlainGateVersionRefresh(gateTask({ version_refresh: true }, "FORCE_RECOMPUTE"))).toBe(false);
  });
});
