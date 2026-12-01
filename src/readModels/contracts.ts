/**
 * Read model contracts
 * @description Zod schemas for Streamlit and report consumers of canonical data
 * @version 2.2.0
 */

import { z } from 'zod';
import { SCHEMA_VERSION as CONTRACT_SCHEMA_VERSION, SchemaVersionSchema } from '../contracts/version.js';

export const READ_MODEL_SCHEMA_VERSION = CONTRACT_SCHEMA_VERSION;

// Status buckets, the workspace summary (Rejected / Unmatched / Removed split) and the
// technical-error support issues are defined once in src/contracts/jobStatus.ts (migration 112).
export {
  ApplicationWorkspaceSummarySchema,
  JobStatusBucketCountsSchema,
  JobStatusBucketRowSchema,
  JobSupportIssueRowSchema,
} from '../contracts/jobStatus.js';

const PostgresNumericInputSchema = z.union([
  z.number().finite(),
  z.string().trim().regex(/^-?(?:\d+(?:\.\d*)?|\.\d+)$/).transform(Number),
]);
const PostgresNumericSchema = PostgresNumericInputSchema.pipe(z.number().finite());
const NullablePostgresNumericSchema = PostgresNumericSchema.nullable().default(null);
const PostgresUnitIntervalSchema = PostgresNumericInputSchema
  .pipe(z.number().finite().min(0).max(1))
  .nullable()
  .default(null);
const PostgresPercentIntegerSchema = PostgresNumericInputSchema
  .pipe(z.number().finite().int().min(0).max(100))
  .nullable()
  .default(null);

export const ShortlistRowV2Schema = z.object({
  canonical_job_id: z.string().uuid(),
  job_version_id: z.string().uuid(),
  title: z.string().min(1),
  company: z.string().min(1),
  canonical_url: z.string().min(1),
  source: z.string().min(1),
  location: z.string().min(1),
  workplace_type: z.string().min(1),
  employment_type: z.string().min(1),
  description: z.string().nullable(),
  gate_status: z.enum(['PASS', 'NEEDS_VERIFICATION', 'HARD_REJECT']),
  rejection_codes: z.array(z.string()).nullable(),
  gate_evidence_quotes: z.array(z.string()).nullable(),
  primary_lane: z.string().nullable(),
  secondary_lanes: z.array(z.string()).nullable().default([]),
  lane_confidence: z.string().nullable().default('None'),
  priority_score: NullablePostgresNumericSchema,
  deterministic_match_score: NullablePostgresNumericSchema,
  deterministic_match_coverage: NullablePostgresNumericSchema,
  processing_state: z.string(),
  processing_status: z.string(),
  recommendation_eligibility: z.enum(["ELIGIBLE", "VERIFY", "INELIGIBLE"]).nullable().default(null),
  recommendation_outcome: z.enum(["PRIORITY", "REVIEW", "TRACK", "SKIP"]).nullable().default(null),
  recommendation_requirement_score: PostgresUnitIntervalSchema,
  recommendation_coverage_score: PostgresUnitIntervalSchema,
  recommendation_evidence_completeness: PostgresUnitIntervalSchema,
  recommendation_decided_at: z.coerce.date().nullable(),
  // The job keeps a stored score and outcome and waits for a re-match (v_job_awaiting_rematch).
  awaiting_rematch: z.boolean().default(false),
  awaiting_rematch_since: z.coerce.date().nullable().default(null),
  nd_friendly_score: PostgresPercentIntegerSchema,
  politics_stress_score: PostgresPercentIntegerSchema,
  sensory_overload_index: PostgresPercentIntegerSchema,
  next_action: z.string().nullable().default(null),
  strategic_value: z.string().nullable().default(null),
  recommended_cv_version: z.string().nullable().default(null),
  evaluation_summary: z.string().nullable().default(null),
  eval_provider: z.string().nullable().default(null),
  eval_is_fallback: z.boolean().nullable().default(null),
  version_mismatch: z.boolean(),
  observed_at: z.coerce.date(),
  evaluated_at: z.coerce.date().nullable(),
  queue_status: z.string().nullable().default(null),
  latest_match_run_id: z.string().uuid().nullable().default(null),
  cv_document_run_id: z.string().uuid().nullable().default(null),
  cover_letter_document_run_id: z.string().uuid().nullable().default(null),
  document_ready: z.boolean().default(false),
  current_artifact_status: z.string().default("CURRENTNESS_UNKNOWN"),
  current_artifact_reason: z.string().nullable().default(null),
  readiness_status: z.enum(["READY", "BLOCKED", "NEEDS_VERIFICATION", "PROCESSING"]).nullable().default(null),
  readiness_fingerprint: z.string().regex(/^[a-f0-9]{64}$/).nullable().default(null),
  readiness_expires_at: z.coerce.date().nullable().default(null),
  readiness_reason_codes: z.array(z.string()).default([]),
  availability_status: z.enum(["OPEN", "CLOSED", "UNKNOWN"]).nullable().default(null),
  availability_recheck_at: z.coerce.date().nullable().default(null),
  blocked_task_count: z.number().int().min(0).default(0),
  requires_user_action: z.boolean().default(false),
  user_action_type: z.string().nullable().default(null),
  user_action_category: z.string().nullable().default(null),
  user_action_status: z.string().nullable().default(null),
  technical_error_count: z.number().int().min(0).default(0),
  pipeline_display_category: z.enum([
    "USER_ACTION_REQUIRED",
    "PROCESSING_AUTOMATICALLY",
    "TECHNICAL_ERROR",
    "REJECTED_UNMATCHED",
    "COMPLETED",
  ]).default("PROCESSING_AUTOMATICALLY"),
}).passthrough();

export const RejectedJobRowSchema = z.object({
  canonical_job_id: z.string().uuid(),
  job_version_id: z.string().uuid().nullable(),
  title: z.string().min(1),
  company: z.string().min(1),
  canonical_url: z.string().min(1).nullable(),
  source: z.string().min(1),
  processing_state: z.string().min(1),
  rejection_reason: z.string().nullable(),
  gate_status: z.enum(['PASS', 'NEEDS_VERIFICATION', 'HARD_REJECT']),
  rejection_codes: z.array(z.string()).nullable(),
  gate_evidence_quotes: z.array(z.string()).nullable(),
  description: z.string().nullable(),
  nd_friendly_score: z.coerce.number().nullable(),
  politics_stress_score: z.coerce.number().nullable(),
  sensory_overload_index: z.coerce.number().nullable(),
  observed_at: z.coerce.date().nullable(),
  awaiting_rematch: z.boolean().default(false),
  awaiting_rematch_since: z.coerce.date().nullable().default(null),
  closing_date_passed: z.boolean().default(false),
});

export const StreamlitJobDetailSchema = z.object({
  canonical_job_id: z.string().uuid(),
  job_version_id: z.string().uuid(),
  title: z.string(),
  company: z.string(),
  strategic_value: z.string().nullable(),
  evaluation_summary: z.string().nullable(),
  workability_facts: z.record(z.unknown()).nullable(),
  lane_matches: z.array(z.unknown()).nullable(),
  gate_evidence_quotes: z.array(z.string()).nullable(),
});

export const PipelineHealthSchema = z.object({
  generated_at: z.coerce.date(),
  counts_by_status: z.record(z.string(), z.number().int().min(0)),
  version_mismatch_count: z.number().int().min(0),
  document_ready_count: z.number().int().min(0),
});

export const DocumentStatusSchema = z.object({
  canonical_job_id: z.string().uuid(),
  job_version_id: z.string().uuid(),
  latest_match_run_id: z.string().uuid().nullable(),
  cv_document_run_id: z.string().uuid().nullable(),
  cover_letter_document_run_id: z.string().uuid().nullable(),
  document_ready: z.boolean(),
});

export const ReadModelContractPlaceholder = z.object({
  schema_version: SchemaVersionSchema.default(READ_MODEL_SCHEMA_VERSION),
  shortlist_row: ShortlistRowV2Schema,
  job_detail: StreamlitJobDetailSchema,
  pipeline_health: PipelineHealthSchema,
  document_status: DocumentStatusSchema,
});
