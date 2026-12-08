import { z } from "zod";

import { TaskIntentV2Schema } from "./taskIntent.js";
import type { ClaimedPipelineTask } from "./pipelineTasks.js";

export interface ForcedTaskRerouteIntent {
  readonly producer: string;
  readonly requestId: string;
  readonly triggerRevisionId: string | null;
  readonly mode: "FORCE_RECOMPUTE";
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

export function forcedTaskReroutePayload(
  task: ClaimedPipelineTask,
  canonicalJobId: string,
  jobVersionId: string,
): Record<string, unknown> {
  const parsedPayload = z.record(z.string(), z.unknown()).safeParse(task.payload);
  if (!parsedPayload.success) throw new Error(`Forced task ${task.taskKey} has an invalid payload.`);
  const payload = { ...parsedPayload.data };
  delete payload.task_intent;
  return { ...payload, canonical_job_id: canonicalJobId, job_version_id: jobVersionId };
}

export function forcedTaskRerouteIntent(task: ClaimedPipelineTask): ForcedTaskRerouteIntent {
  const parsedPayload = z.record(z.string(), z.unknown()).safeParse(task.payload);
  if (!parsedPayload.success) throw new Error(`Forced task ${task.taskKey} has an invalid payload.`);
  const record = parsedPayload.data;
  const parsedIntent = TaskIntentV2Schema.safeParse(record.task_intent);
  if (record.task_intent !== undefined && !parsedIntent.success) {
    throw new Error(`Forced task ${task.taskKey} contains an invalid TaskIntentV2.`);
  }
  if (parsedIntent.success) {
    if (parsedIntent.data.mode !== "FORCE_RECOMPUTE") {
      throw new Error(`Forced task ${task.taskKey} has a non-forced TaskIntentV2 mode.`);
    }
    return {
      producer: parsedIntent.data.producer,
      requestId: parsedIntent.data.requestId,
      triggerRevisionId: parsedIntent.data.triggerRevisionId,
      mode: "FORCE_RECOMPUTE",
    };
  }

  const keyParts = task.taskKey.split(":");
  if (task.taskType === "APPLY_HARD_GATES" && keyParts[2] === "preference") {
    const modeKey = keyParts[3]?.trim();
    const revision = keyParts[4]?.trim();
    if (!modeKey || !revision || record.preference_mode_key !== modeKey) {
      throw new Error(`Legacy preference task ${task.taskKey} has unproven mode or revision identity.`);
    }
    return {
      producer: "api.preference_mode_change",
      requestId: `preference:${modeKey}:${revision}`,
      triggerRevisionId: revision,
      mode: "FORCE_RECOMPUTE",
    };
  }

  const requestId = nonEmptyString(record.policy_recheck_request_id) ?? task.taskKey;
  const triggerRevisionId = nonEmptyString(record.verification_answer_revision_id) ??
    nonEmptyString(record.repair_generation) ?? null;
  return {
    producer: `legacy:${task.taskType}`,
    requestId,
    triggerRevisionId,
    mode: "FORCE_RECOMPUTE",
  };
}

/**
 * An APPLY_HARD_GATES gate-version refresh (`version_refresh: true`, ENSURE_CURRENT) that carries no explicit rerun request.
 * Its job is "make sure the gate version is current for this job version": once that version is superseded by a newer one, the
 * newer version is the one the seed keeps current, so the task has nothing to reroute. A task with any explicit rerun flag, a
 * verification revision or a FORCE_RECOMPUTE intent is never a plain refresh and stays on the forced reroute path.
 */
export function isPlainGateVersionRefresh(task: ClaimedPipelineTask): boolean {
  if (task.taskType !== "APPLY_HARD_GATES") return false;
  const parsedPayload = z.record(z.string(), z.unknown()).safeParse(task.payload);
  if (!parsedPayload.success) return false;
  const record = parsedPayload.data;
  if (record.version_refresh !== true) return false;
  if (record.force_policy_recalculation === true || record.reprocess === true || record.reprocess_existing_state === true) return false;
  if (nonEmptyString(record.verification_answer_revision_id) !== null) return false;
  if (record.task_intent === undefined) return true;
  const intent = TaskIntentV2Schema.safeParse(record.task_intent);
  return intent.success && intent.data.mode === "ENSURE_CURRENT";
}
