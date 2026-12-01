import { describe, expect, it } from "vitest";
import {
  jobOutcomeLabel,
  pastClosingDateDetail,
  safeExternalHref,
  summarizeDesktopCounts,
  submittedDetail,
  waitingDetail,
} from "../../desktop/viewModel.js";
import type { ApplicationRecord, ShortlistRow } from "../../contracts/index.js";
import type { PipelineTaskRow, SourceHealthRow } from "../../sdk/index.js";

const baseJob: ShortlistRow = {
  canonical_job_id: "11111111-1111-4111-8111-111111111111",
  job_version_id: "22222222-2222-4222-8222-222222222222",
  title: "AI Engineer",
  company: "Example",
  canonical_url: "https://example.test/job",
  source: "GMAIL_ALERT",
  location: "Remote",
  workplace_type: "REMOTE",
  employment_type: "PERMANENT",
  description: null,
  gate_status: "PASS",
  rejection_codes: null,
  gate_evidence_quotes: null,
  primary_lane: "CORE_AI_DATA",
  secondary_lanes: [],
  lane_confidence: "High",
  priority_score: 80,
  deterministic_match_score: null,
  deterministic_match_coverage: null,
  processing_state: "MATCHED",
  processing_status: "MATCHED",
  recommendation_eligibility: "ELIGIBLE",
  recommendation_outcome: "PRIORITY",
  recommendation_requirement_score: null,
  recommendation_coverage_score: null,
  recommendation_evidence_completeness: null,
  recommendation_decided_at: null,
  awaiting_rematch: false,
  awaiting_rematch_since: null,
  closing_date_passed: false,
  nd_friendly_score: null,
  politics_stress_score: null,
  sensory_overload_index: null,
  next_action: null,
  strategic_value: null,
  recommended_cv_version: null,
  evaluation_summary: null,
  eval_provider: null,
  eval_is_fallback: null,
  version_mismatch: false,
  observed_at: "2026-09-08T00:00:00.000Z",
  evaluated_at: null,
  lane_matches: null,
  workability_facts: null,
  queue_status: null,
  latest_match_run_id: null,
  cv_document_run_id: null,
  cover_letter_document_run_id: null,
  document_ready: false,
  current_artifact_status: "CURRENT_OR_NOT_APPLICABLE",
  current_artifact_reason: null,
  blocked_task_count: 0,
  requires_user_action: false,
  user_action_type: null,
  user_action_category: null,
  user_action_status: null,
  technical_error_count: 0,
  pipeline_display_category: "COMPLETED",
};

const baseApplication: ApplicationRecord = {
  application_record_id: "33333333-3333-4333-8333-333333333333",
  canonical_job_id: baseJob.canonical_job_id,
  job_version_id: baseJob.job_version_id,
  title: baseJob.title,
  company: baseJob.company,
  canonical_url: baseJob.canonical_url,
  processing_state: "MATCHED",
  processing_status: "MATCHED",
  recommendation_eligibility: "ELIGIBLE",
  recommendation_outcome: "PRIORITY",
  primary_lane: "CORE_AI_DATA",
  secondary_lanes: [],
  awaiting_rematch: false,
  awaiting_rematch_since: null,
  closing_date_passed: false,
  application_status: "READY_TO_APPLY",
  submission_url: baseJob.canonical_url,
  cv_document_run_id: null,
  cover_letter_document_run_id: null,
  notes: null,
  handoff_payload: {},
  target_submit_at: null,
  submitted_at: null,
  follow_up_at: null,
  last_action_at: "2026-09-08T00:00:00.000Z",
  created_at: "2026-09-08T00:00:00.000Z",
  updated_at: "2026-09-08T00:00:00.000Z",
};

const baseTask: PipelineTaskRow = {
  id: "44444444-4444-4444-8444-444444444444",
  task_type: "APPLY_HARD_GATES",
  task_key: "task-1",
  status: "PENDING",
  available_at: "2026-09-08T00:00:00.000Z",
  lease_id: null,
  lease_expires_at: null,
  heartbeat_at: null,
  claimed_by: null,
  attempt_count: 0,
  max_attempts: 3,
  last_error: null,
  dead_letter_reason: null,
  created_at: "2026-09-08T00:00:00.000Z",
  updated_at: "2026-09-08T00:00:00.000Z",
  completed_at: null,
};

const baseSource: SourceHealthRow = {
  source_key: "manual_import",
  display_name: "Manual Import",
  kind: "MANUAL",
  status: "ACTIVE",
  active_revision_number: 1,
  access_basis: "user_supplied",
  terms_url: null,
  attribution_required: null,
  observation_count: 2,
  last_observed_at: "2026-09-08T00:00:00.000Z",
};

describe("desktop view model", () => {
  it("counts the jobs with a passed closing date under every count, and keeps them in it", () => {
    const passed = { ...baseJob, closing_date_passed: true };
    const counts = summarizeDesktopCounts([baseJob, passed], [{ ...baseApplication, closing_date_passed: true }], [], []);
    expect(counts).toMatchObject({ totalJobs: 2, priorityJobs: 2, activeApplications: 1 });
    expect(counts.pastClosingDate).toMatchObject({ totalJobs: 1, priorityJobs: 1, applications: 1, technicalErrorJobs: 0 });
    // The mark changes no outcome label.
    expect(jobOutcomeLabel(passed)).toBe(jobOutcomeLabel(baseJob));
    expect(pastClosingDateDetail("priority opportunities", 1)).toBe("priority opportunities; 1 past closing date");
    expect(pastClosingDateDetail("priority opportunities", 0)).toBe("priority opportunities");
  });

  it("takes each passed count from the rows of its own count", () => {
    // A different number of passed jobs behind each count, so a count marked from another row set differs.
    const rows = (count: number, overrides: Partial<ShortlistRow>) =>
      Array.from({ length: count }, () => ({ ...baseJob, closing_date_passed: true, ...overrides }));
    const jobs = [
      ...rows(1, { requires_user_action: true, pipeline_display_category: "USER_ACTION_REQUIRED" }),
      ...rows(2, { pipeline_display_category: "PROCESSING_AUTOMATICALLY" }),
      ...rows(3, { pipeline_display_category: "TECHNICAL_ERROR" }),
      { ...baseJob, pipeline_display_category: "TECHNICAL_ERROR" as const },
    ];
    const applications = (["SUBMITTED", "INTERVIEW", "CLOSED"] as const).map((application_status) =>
      ({ ...baseApplication, application_status, closing_date_passed: true }));
    const counts = summarizeDesktopCounts(jobs, applications, [], []);
    expect(counts).toMatchObject({ activeApplications: 1, submittedApplications: 1 });
    expect(counts.pastClosingDate).toEqual({
      totalJobs: 6,
      priorityJobs: 0,
      manualActionJobs: 1,
      processingAutomaticallyJobs: 2,
      technicalErrorJobs: 3,
      // The card's value counts the active application only; the submitted one is marked beside its own number.
      applications: 1,
      submittedApplications: 1,
    });
  });

  it("allows only safe external links", () => {
    expect(safeExternalHref("https://example.test/job")).toBe("https://example.test/job");
    expect(safeExternalHref("javascript:alert(1)")).toBeNull();
    expect(safeExternalHref("not a url")).toBeNull();
  });

  it("labels only explicit user-action artifacts as user action", () => {
    expect(jobOutcomeLabel(baseJob)).toBe("PRIORITY");
    expect(jobOutcomeLabel({
      ...baseJob,
      gate_status: "NEEDS_VERIFICATION",
      processing_state: "NEEDS_VERIFICATION",
      pipeline_display_category: "PROCESSING_AUTOMATICALLY",
    })).toBe("PROCESSING");
    expect(jobOutcomeLabel({ ...baseJob, current_artifact_status: "MATCH_STALE" })).toBe("PROCESSING");
    expect(jobOutcomeLabel({ ...baseJob, requires_user_action: true, pipeline_display_category: "USER_ACTION_REQUIRED" })).toBe("ACTION REQUIRED");
    expect(jobOutcomeLabel({ ...baseJob, processing_state: "PROCESSING_ERROR", pipeline_display_category: "TECHNICAL_ERROR" })).toBe("ERROR");
  });

  it("counts only current open user-action artifacts as manual action", () => {
    const counts = summarizeDesktopCounts(
      [
        baseJob,
        {
          ...baseJob,
          canonical_job_id: "55555555-5555-4555-8555-555555555555",
          gate_status: "NEEDS_VERIFICATION",
          recommendation_outcome: null,
          processing_state: "NEEDS_VERIFICATION",
          pipeline_display_category: "PROCESSING_AUTOMATICALLY",
        },
        {
          ...baseJob,
          canonical_job_id: "77777777-7777-4777-8777-777777777777",
          requires_user_action: true,
          user_action_status: "OPEN",
          pipeline_display_category: "USER_ACTION_REQUIRED",
        },
        {
          ...baseJob,
          canonical_job_id: "88888888-8888-4888-8888-888888888888",
          processing_state: "PROCESSING_ERROR",
          pipeline_display_category: "TECHNICAL_ERROR",
        },
      ],
      [baseApplication, { ...baseApplication, application_record_id: "66666666-6666-4666-8666-666666666666", application_status: "SUBMITTED" }],
      [baseTask, { ...baseTask, id: "99999999-9999-4999-8999-999999999999", status: "COMPLETED" }],
      [baseSource, { ...baseSource, source_key: "stale", status: "DISABLED" }]
    );

    expect(counts).toMatchObject({
      totalJobs: 4,
      priorityJobs: 1,
      manualActionJobs: 1,
      processingAutomaticallyJobs: 1,
      technicalErrorJobs: 1,
      activeApplications: 1,
      submittedApplications: 1,
      runningTasks: 1,
      failingSources: 1,
    });
  });
});

describe("desktop counts of waiting jobs", () => {
  it("says how many of the jobs behind each count wait for a re-match", () => {
    const counts = summarizeDesktopCounts(
      [baseJob, { ...baseJob, canonical_job_id: "55555555-5555-4555-8555-555555555555", awaiting_rematch: true }],
      [{ ...baseApplication, awaiting_rematch: true }],
      [],
      [],
    );
    expect(counts.waiting).toMatchObject({ totalJobs: 1, priorityJobs: 1, applications: 1, technicalErrorJobs: 0 });
    expect(waitingDetail("priority opportunities", counts.waiting.priorityJobs)).toBe("priority opportunities; 1 awaiting re-match");
    expect(waitingDetail("support follow-up", 0)).toBe("support follow-up");
  });

  it("marks the applications value and the submitted count each from its own rows", () => {
    const counts = summarizeDesktopCounts(
      [],
      [
        baseApplication,
        { ...baseApplication, application_status: "SUBMITTED", awaiting_rematch: true },
        { ...baseApplication, application_status: "SUBMITTED" },
      ],
      [],
      [],
    );
    // The one waiting application is submitted, so it is not among the active applications the card's value counts.
    expect(counts).toMatchObject({ activeApplications: 1, submittedApplications: 2 });
    expect(counts.waiting).toMatchObject({ applications: 0, submittedApplications: 1 });
    expect(submittedDetail(counts.submittedApplications, counts.waiting.submittedApplications, 0))
      .toBe("2 submitted (1 awaiting re-match)");
    expect(submittedDetail(2, 1, 2)).toBe("2 submitted (1 awaiting re-match) (2 past closing date)");
    expect(submittedDetail(2, 0, 0)).toBe("2 submitted");
  });
});
