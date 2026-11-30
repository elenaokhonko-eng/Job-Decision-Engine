import html
import json
import os
import subprocess
import urllib.request
from datetime import UTC, datetime, timedelta
from io import BytesIO
from uuid import UUID

import docx
import pandas as pd
import streamlit as st
from fpdf import FPDF
from streamlit_application_workflow import (
    application_api_path,
    is_document_generation_eligible,
    salary_disclosure_message,
)
from streamlit_archive import render_archive_hold_form, render_archive_jobs
from streamlit_database import read_only_database_ssl_options
from streamlit_formatters import as_number, format_percent, format_score, format_signal
from streamlit_formatters import (
    CLOSING_DATE_MARK,
    awaiting_rematch_label,
    closing_date_passed_label,
    count_past_closing_date,
    count_with_waiting,
    format_career_track,
    safe_http_url,
    with_waiting_mark,
)
from streamlit_job_review import (
    LEAD_LABEL,
    lead_job_ids,
    CATEGORY_OPTIONS,
    CLOSED_OUT_CATEGORY_BUCKETS,
    DEFAULT_CATEGORY_INDEX,
    PAGE_SIZE,
    REVIEW_CATEGORY,
    SELF_SOURCED_CATEGORIES,
    SERVER_PAGED_CATEGORIES,
    VERIFY_THEN_APPLY_CATEGORY,
    apply_now_exclusion_summary,
    degree_asked_for_label,
    escape_markdown,
    filter_by_sidebar,
    job_eligibility,
    job_outcome,
    low_confidence_label,
    page_count,
    ranking_sort_key,
    review_option_label,
    review_selector_options,
    role_signal_labels,
    string_list,
    unresolved_readiness_checks,
    verification_action_applies,
    verification_question_for_job,
)
from streamlit_workspace_contracts import (
    LANE_FILTER_OPTIONS,
    validate_application_row,
    validate_application_workspace_summary,
    validate_document_selection_row,
    validate_apply_now_row,
    validate_archive_job_row,
    validate_company_culture_coverage_summary,
    validate_company_culture_evidence_row,
    validate_company_culture_row,
    validate_profile_coverage_row,
    validate_profile_evidence_row,
    validate_ranked_job_row,
    validate_review_row,
    validate_status_bucket_counts,
    validate_status_bucket_row,
    validate_support_issue_row,
    validate_track_row,
    validate_verify_then_apply_row,
)
from streamlit_job_status import (
    API_SETUP_HINT,
    CLOSED_OUT_BUCKETS,
    IN_BETWEEN_BUCKETS,
    bucket_metrics,
    render_status_help,
    render_support_issues,
    support_issue_job_count,
)
from streamlit_manual_application import (
    render_manual_application_flow,
    render_pipeline_review_action,
    render_selected_documents,
)
from streamlit_saved_jobs import render_saved_jobs_tab
from streamlit_job_confirmations import render_employer_confirmation
from streamlit_runtime import code_version, database_outage, ensure_hosted_api_ready, open_api_json


# Load environment variables from Streamlit secrets, .env, and .env.local
def load_dotenv():
    # Load from Streamlit Cloud Secrets if available
    try:
        if hasattr(st, "secrets") and st.secrets:
            for key, val in st.secrets.items():
                if isinstance(val, str):
                    os.environ.setdefault(key, val)
    except Exception as exc:
        if exc.__class__.__name__ != "StreamlitSecretNotFoundError":
            raise

    # Load from local .env and .env.local files
    script_dir = os.path.dirname(os.path.abspath(__file__))
    for name in [".env", ".env.local"]:
        filename = os.path.join(script_dir, name)
        if os.path.exists(filename):
            with open(filename, "r", encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if line and not line.startswith("#") and "=" in line:
                        key, val = line.split("=", 1)
                        val = val.strip("'\"")
                        os.environ.setdefault(key.strip(), val)

load_dotenv()

def streamlit_gemini_model():
    # Same override names as the backend; the default mirrors DEFAULT_GEMINI_EVALUATION_MODEL
    # in src/services/modelDefaults.ts (gemini-3.6-flash retires 2027-01-28).
    return (
        os.environ.get("EVALUATION_PRIMARY_MODEL", "").strip()
        or os.environ.get("GEMINI_MODEL", "").strip()
        or "gemini-4-hydrogen"
    )


def get_api_base_url():
    # Hosted Streamlit cannot reach a developer machine's localhost. An empty
    # value intentionally selects the read-only canonical PostgreSQL fallback
    # for reads; API-backed mutations still require an explicit managed URL.
    base = (os.environ.get("JDEC_API_BASE_URL") or os.environ.get("API_BASE_URL") or "").strip()
    return base.rstrip("/")

def get_api_token():
    return (os.environ.get("JDEC_API_TOKEN") or os.environ.get("API_TOKEN") or "").strip()

def get_workspace_user_key():
    return (os.environ.get("WORKSPACE_USER_KEY") or os.environ.get("USER_KEY") or "local_user").strip()


# The hosted Streamlit process is not the API process.  Keep the API as the
# preferred boundary, but allow read-only rendering from the canonical read
# models when the API is local-only, unavailable, or not separately deployed.
# This fallback never writes to PostgreSQL and never joins legacy job tables.
def _open_read_only_connection():
    database_url = (os.environ.get("DATABASE_URL") or "").strip()
    if not database_url:
        raise RuntimeError("DATABASE_URL is not configured for the read-only Streamlit fallback.")

    try:
        import psycopg2
    except ImportError as exc:
        raise RuntimeError("psycopg2-binary is required for the verified Streamlit read-only fallback.") from exc

    allow_local_postgres = os.environ.get("STREAMLIT_E2E_ALLOW_LOCAL_POSTGRES", "").strip().lower() == "true"
    ssl_options = read_only_database_ssl_options(
        database_url, allow_local_postgres=allow_local_postgres
    )
    if ssl_options["sslmode"] == "verify-full":
        try:
            import certifi
        except ImportError as exc:
            raise RuntimeError("certifi is required for verified Streamlit read-only connections.") from exc
        ssl_options["sslrootcert"] = certifi.where()

    connection = psycopg2.connect(
        database_url,
        connect_timeout=10,
        **ssl_options,
    )
    connection.set_session(readonly=True, autocommit=True)
    return connection


def _read_model_workspace_id(connection):
    with connection.cursor() as cursor:
        cursor.execute(
            """
            SELECT w.id
            FROM workspaces w
            JOIN workspace_memberships m ON m.workspace_id = w.id
            JOIN workspace_users u ON u.id = m.user_id
            WHERE w.workspace_key = %s
              AND u.user_key = %s
              AND m.status = 'ACTIVE'
            LIMIT 1
            """,
            (get_workspace_key(), get_workspace_user_key()),
        )
        row = cursor.fetchone()
    if not row:
        raise RuntimeError(
            f"No active database membership for workspace_key={get_workspace_key()} "
            f"and user_key={get_workspace_user_key()}"
        )
    return row[0]


def _read_model_query(query, params):
    try:
        from psycopg2.extras import RealDictCursor
    except ImportError as exc:
        raise RuntimeError("psycopg2-binary is required for the Streamlit read-only fallback.") from exc

    connection = _open_read_only_connection()
    try:
        with connection.cursor(cursor_factory=RealDictCursor) as cursor:
            cursor.execute(query, params)
            return [dict(row) for row in cursor.fetchall()]
    finally:
        connection.close()


# Shown wherever a list is sorted by the composite overall rank (Apply Now, Top 10). No weights are described here.
OVERALL_RANK_NOTE = "Overall rank is a combined rank: requirement fit after downranks plus other inputs."

SHORTLIST_READ_MODEL_QUERY = """
    SELECT
      s.canonical_job_id,
      s.job_version_id,
      s.title,
      s.company,
      s.canonical_url,
      s.source,
      s.location,
      s.workplace_type,
      s.employment_type,
      s.description,
      s.gate_status,
      s.rejection_codes,
      s.gate_evidence_quotes,
      s.primary_lane,
      s.secondary_lanes,
      s.lane_confidence,
      s.priority_score,
      s.deterministic_match_score,
      s.deterministic_match_coverage,
      s.processing_state,
      s.processing_status,
      s.recommendation_eligibility,
      s.recommendation_outcome,
      s.recommendation_requirement_score,
      s.recommendation_coverage_score,
      s.recommendation_evidence_completeness,
      s.recommendation_decided_at,
      s.nd_friendly_score,
      s.politics_stress_score,
      s.sensory_overload_index,
      s.next_action,
      s.strategic_value,
      s.recommended_cv_version,
      s.evaluation_summary,
      s.eval_provider,
      s.eval_is_fallback,
      s.version_mismatch,
      s.observed_at,
      s.evaluated_at,
      s.lane_matches,
      s.workability_facts,
      s.queue_status,
      s.latest_match_run_id,
      s.cv_document_run_id,
      s.cover_letter_document_run_id,
      s.document_ready,
      s.current_artifact_status,
      s.current_artifact_reason,
      readiness.application_readiness,
      readiness.readiness_status,
      readiness.readiness_fingerprint,
      readiness.readiness_expires_at,
      readiness.readiness_reason_codes,
      readiness.availability_status,
      readiness.availability_recheck_at,
      s.blocked_task_count,
      s.requires_user_action,
      s.user_action_type,
      s.user_action_category,
      s.user_action_status,
      s.technical_error_count,
      s.pipeline_display_category,
      r.ranking_score,
      r.raw_match_score,
      r.score_policy,
      r.degree_asked_for,
      r.role_signals,
      r.evidence_confidence
    FROM v_canonical_shortlist_actions_scoped s
    LEFT JOIN v_job_ranking_scoped r
      ON r.workspace_id = s.workspace_id
     AND r.canonical_job_id = s.canonical_job_id
    LEFT JOIN v_application_readiness_current readiness
      ON readiness.workspace_id = s.workspace_id
     AND readiness.canonical_job_id = s.canonical_job_id
     AND readiness.job_version_id::text = s.job_version_id::text
    WHERE s.workspace_id = %s
    ORDER BY s.observed_at DESC NULLS LAST, s.canonical_job_id DESC
    LIMIT %s
"""

AWAITING_REMATCH_QUERY = """
    SELECT canonical_job_id::text AS canonical_job_id, waiting_since
    FROM v_job_awaiting_rematch
    WHERE workspace_id = %s
"""

# How many of the jobs a view counts wait for a re-match. Counts of lists loaded in memory are made in memory.
WAITING_COUNTS_QUERY = """
    WITH waiting AS (
      SELECT canonical_job_id::text AS canonical_job_id
      FROM v_job_awaiting_rematch
      WHERE workspace_id = %s
    )
    SELECT bucket.status_bucket AS list_key, COUNT(DISTINCT waiting.canonical_job_id)::int AS waiting_count
    FROM v_job_status_buckets_scoped bucket
    JOIN waiting ON waiting.canonical_job_id = bucket.canonical_job_id::text
    WHERE bucket.workspace_id = %s
    GROUP BY bucket.status_bucket
    UNION ALL
    SELECT 'APPLY_NOW_LIST', COUNT(DISTINCT waiting.canonical_job_id)::int
    FROM v_apply_now_jobs_stage3_scoped listed
    JOIN waiting ON waiting.canonical_job_id = listed.canonical_job_id::text
    WHERE listed.workspace_id = %s
    UNION ALL
    SELECT 'ARCHIVE', COUNT(DISTINCT waiting.canonical_job_id)::int
    FROM v_archived_jobs_scoped listed
    JOIN waiting ON waiting.canonical_job_id = listed.canonical_job_id::text
    WHERE listed.workspace_id = %s
"""

# Jobs whose closing date has passed with no re-check confirming them open since (migration 125). All, the status
# buckets and the counts keep showing them under the stored outcome, with a mark.
CLOSING_DATE_PASSED_QUERY = """
    SELECT canonical_job_id::text AS canonical_job_id
    FROM v_job_availability_current
    WHERE workspace_id = %s AND availability_closing_date_passed
"""

CLOSING_DATE_BUCKET_COUNTS_QUERY = """
    SELECT bucket.status_bucket, COUNT(DISTINCT bucket.canonical_job_id)::int AS passed_count
    FROM v_job_status_buckets_scoped AS bucket
    JOIN v_job_availability_current AS availability
      ON availability.workspace_id = bucket.workspace_id
     AND availability.canonical_job_id::text = bucket.canonical_job_id::text
    WHERE bucket.workspace_id = %s AND availability.availability_closing_date_passed
    GROUP BY bucket.status_bucket
"""

REJECTED_READ_MODEL_QUERY = """
    SELECT
      a.id AS canonical_job_id,
      a.job_version_id,
      a.title,
      a.company,
      a.careers_portal_url AS canonical_url,
      a.source,
      a.status AS processing_state,
      a.rejection_reason,
      a.gate_status,
      a.rejection_codes,
      a.gate_evidence_quotes,
      a.description,
      a.nd_friendly_score,
      a.politics_stress_score,
      a.sensory_overload_index,
      a."postedDate"::timestamptz AS observed_at
    FROM v_rejected_jobs_audit_scoped a
    WHERE a.workspace_id = %s
    ORDER BY observed_at DESC NULLS LAST, a.id DESC
    LIMIT %s OFFSET %s
"""

APPLICATION_WORKSPACE_SUMMARY_QUERY = """
    SELECT workspace_id, user_id, total_jobs, apply_now_count, track_count,
           processing_count, rejected_unmatched_count, applied_count, technical_errors,
           top_ten_ready_count, skip_count, user_key,
           rejected_count, unmatched_count, removed_count
    FROM v_application_workspace_summary_scoped
    WHERE workspace_id = %s AND user_key = %s
    LIMIT 1
"""

# One status bucket per current job (migration 112); the bucket counts sum to total_jobs.
STATUS_BUCKET_COUNTS_QUERY = """
    SELECT workspace_id, total_jobs, apply_now_count, review_awaiting_ai_count,
           review_evaluated_not_ready_count, track_count, needs_verification_count,
           processing_count, skip_count, technical_error_count, rejected_count,
           unmatched_count, removed_count
    FROM v_job_status_bucket_counts_scoped
    WHERE workspace_id = %s
"""

# Rejected, Unmatched and Removed rows, newest first, paged by the read model.
STATUS_BUCKET_JOBS_QUERY = """
    SELECT workspace_id, canonical_job_id, job_version_id, title, company,
           canonical_url, source, processing_state, gate_status,
           recommendation_eligibility, recommendation_outcome, rejection_codes,
           pipeline_display_category, status_bucket, status_reason,
           status_reason AS rejection_reason, observed_at
    FROM v_job_status_buckets_scoped
    WHERE workspace_id = %s AND status_bucket = %s
    ORDER BY observed_at DESC NULLS LAST, canonical_job_id DESC
    LIMIT %s OFFSET %s
"""

# Technical errors with the actions their issue class offers.
SUPPORT_ISSUES_QUERY = """
    SELECT workspace_id::text AS workspace_id, canonical_job_id::text AS canonical_job_id,
           job_version_id::text AS job_version_id, title, company, canonical_url, source,
           processing_state, recommendation_outcome, issue_class, issue_detail,
           repair_action, task_ids::text[] AS task_ids, task_types, retryable,
           fetchable_source, available_actions, detected_at
    FROM v_job_support_issues_scoped
    WHERE workspace_id = %s
    ORDER BY detected_at DESC NULLS LAST, company, title, canonical_job_id, issue_class
    LIMIT 200
"""

ARCHIVED_JOBS_READ_MODEL_QUERY = """
    SELECT
      'job_archive_v1' AS schema_version,
      archived.workspace_id::text AS workspace_id,
      archived.canonical_job_id::text AS canonical_job_id,
      archived.job_version_id::text AS job_version_id,
      archived.title,
      archived.company,
      archived.canonical_url,
      archived.description,
      archived.source_name AS source,
      archived.location,
      archived.workplace_type,
      archived.processing_state,
      archived.recommendation_outcome,
      archived.archived_at,
      archived.archive_reason,
      archived.archive_age_basis,
      archived.archive_reference_at,
      application.status AS application_status,
      archived.active_hold_until
    FROM v_archived_jobs_scoped archived
    LEFT JOIN LATERAL (
      SELECT record.status
      FROM application_records record
      WHERE record.workspace_id = archived.workspace_id
        AND record.user_id = %s
        AND record.canonical_job_id = archived.canonical_job_id
      ORDER BY record.updated_at DESC, record.id DESC
      LIMIT 1
    ) application ON TRUE
    WHERE archived.workspace_id = %s
    ORDER BY archived.archived_at DESC, archived.canonical_job_id DESC
    LIMIT %s OFFSET %s
"""

ARCHIVED_JOB_COUNT_QUERY = """
    SELECT COUNT(*)::int AS archived_count
    FROM v_archived_jobs_scoped
    WHERE workspace_id = %s
"""

ARCHIVE_OPERATIONAL_STATUS_QUERY = """
    SELECT * FROM v_job_archive_operational_status
"""

TOP_TEN_READY_QUERY = """
    SELECT workspace_id, canonical_job_id, job_version_id, profile_version_id,
           match_run_id, deterministic_decision_id, ai_evaluation_id,
           ranking_policy_version, ranking_context_fingerprint, ranking_position,
           overall_rank_score, ranking_confidence, is_top_ten_ready,
           policy_recheck_required, recommendation_eligibility, recommendation_outcome,
           gate_status, primary_lane, title, company, canonical_url, location,
           workplace_type, lane_confidence, deterministic_match_score,
           deterministic_match_coverage, recommendation_evidence_completeness,
           evaluation_summary, requirement_fit_score, requirement_coverage_score,
           evidence_completeness_score, lane_confidence_score, autonomy_score,
           politics_risk_score, sensory_workload_risk_score, strategic_value_score,
           focus_protection_score, building_ratio_score, interaction_burden_score,
           base_rank_score, freshness_score, remote_freedom_score,
           final_application_priority_score, remote_from_home_base_score,
           temporary_abroad_score, country_flexibility_score,
           office_requirement_score, timezone_compatibility_score,
           employment_verifiability_score, stage3_preference_context_id,
           ranking_component_availability, ranking_component_provenance,
           current_artifact_status, version_mismatch,
           current_readiness.application_readiness, current_readiness.readiness_status,
           current_readiness.readiness_fingerprint,
           current_readiness.readiness_expires_at, current_readiness.readiness_reason_codes,
           current_readiness.availability_status, current_readiness.availability_recheck_at
    FROM v_top_ten_ready_jobs_stage3_scoped AS jobs
    LEFT JOIN LATERAL (
      SELECT application_readiness, readiness_status, readiness_fingerprint, readiness_expires_at,
             readiness_reason_codes, availability_status, availability_recheck_at
      FROM v_application_readiness_current readiness
      WHERE readiness.workspace_id = jobs.workspace_id
        AND readiness.canonical_job_id = jobs.canonical_job_id
        AND readiness.job_version_id::text = jobs.job_version_id::text
      LIMIT 1
    ) AS current_readiness ON TRUE
    WHERE jobs.workspace_id = %s
    ORDER BY ranking_position ASC
    LIMIT 10
"""

APPLY_NOW_JOBS_QUERY = """
    SELECT jobs.workspace_id, jobs.canonical_job_id, jobs.job_version_id, title, company,
           canonical_url, source, location, workplace_type, employment_type,
           description, gate_status, rejection_codes, gate_evidence_quotes,
           primary_lane, secondary_lanes, lane_confidence, priority_score,
           deterministic_match_score, deterministic_match_coverage,
           processing_state, processing_status, jobs.recommendation_eligibility,
           jobs.recommendation_outcome, recommendation_requirement_score,
           recommendation_coverage_score, recommendation_evidence_completeness,
           recommendation_decided_at, nd_friendly_score, politics_stress_score,
           sensory_overload_index, next_action, strategic_value, evaluation_summary,
           eval_provider, eval_is_fallback, version_mismatch, observed_at, evaluated_at,
           latest_match_run_id, current_artifact_status, current_artifact_reason,
           blocked_task_count, overall_rank_score, ranking_confidence,
           ranking_snapshot_id, policy_recheck_required, base_rank_score,
           freshness_score, remote_freedom_score, final_application_priority_score,
           remote_from_home_base_score, temporary_abroad_score,
           country_flexibility_score, office_requirement_score,
           timezone_compatibility_score, employment_verifiability_score,
           stage3_preference_context_id, ranking_component_availability,
           ranking_component_provenance, career_track, career_track_level,
           career_track_tags, career_track_rationale, current_readiness.application_readiness,
           current_readiness.readiness_status,
           current_readiness.readiness_fingerprint, current_readiness.readiness_expires_at,
           current_readiness.readiness_reason_codes, current_readiness.availability_status,
           current_readiness.availability_recheck_at,
           r.ranking_score, r.raw_match_score, r.score_policy, r.degree_asked_for,
           r.role_signals, r.evidence_confidence
    FROM v_apply_now_jobs_stage3_scoped AS jobs
    LEFT JOIN LATERAL (
      SELECT application_readiness, readiness_status, readiness_fingerprint, readiness_expires_at,
             readiness_reason_codes, availability_status, availability_recheck_at
      FROM v_application_readiness_current readiness
      WHERE readiness.workspace_id = jobs.workspace_id
        AND readiness.canonical_job_id = jobs.canonical_job_id
        AND readiness.job_version_id::text = jobs.job_version_id::text
      LIMIT 1
    ) AS current_readiness ON TRUE
    -- Stored adjusted score and role-shape evidence (migration 121). LEFT JOIN: a job the decider
    -- has not scored yet stays listed, with a NULL ranking_score that sorts last.
    LEFT JOIN v_job_ranking_scoped AS r
      ON r.workspace_id = jobs.workspace_id
     AND r.canonical_job_id = jobs.canonical_job_id
    WHERE jobs.workspace_id = %s
    ORDER BY overall_rank_score DESC NULLS LAST,
             CASE jobs.recommendation_outcome WHEN 'PRIORITY' THEN 0 ELSE 1 END,
             r.ranking_score DESC NULLS LAST,
             observed_at DESC NULLS LAST
    LIMIT 5000
"""

VERIFY_THEN_APPLY_JOBS_QUERY = """
    SELECT jobs.workspace_id, jobs.canonical_job_id, jobs.job_version_id,
           jobs.title, jobs.company, jobs.canonical_url, jobs.source,
           jobs.location, jobs.workplace_type, jobs.employment_type,
           jobs.description, jobs.gate_status, jobs.rejection_codes,
           jobs.gate_evidence_quotes, jobs.workability_facts,
           jobs.primary_lane, jobs.secondary_lanes,
           jobs.lane_confidence, jobs.deterministic_match_score,
           jobs.deterministic_match_coverage, jobs.processing_state,
           jobs.recommendation_eligibility, jobs.recommendation_outcome,
           jobs.recommendation_requirement_score,
           jobs.recommendation_coverage_score,
           jobs.recommendation_evidence_completeness,
           jobs.recommendation_decided_at, jobs.observed_at,
           jobs.nd_friendly_score, jobs.politics_stress_score,
           jobs.sensory_overload_index, jobs.next_action, jobs.evaluation_summary,
           jobs.eval_provider, jobs.eval_is_fallback, jobs.version_mismatch,
           jobs.current_artifact_status, jobs.current_artifact_reason,
           jobs.blocked_task_count,
           current_readiness.application_readiness,
           current_readiness.readiness_status,
           current_readiness.readiness_reason_codes,
           r.ranking_score, r.raw_match_score, r.score_policy, r.degree_asked_for,
           r.role_signals, r.evidence_confidence
    FROM v_canonical_shortlist_scoped AS jobs
    JOIN v_application_readiness_current AS current_readiness
      ON current_readiness.workspace_id = jobs.workspace_id
     AND current_readiness.canonical_job_id = jobs.canonical_job_id
     AND current_readiness.job_version_id::text = jobs.job_version_id::text
    LEFT JOIN v_job_ranking_scoped AS r
      ON r.workspace_id = jobs.workspace_id
     AND r.canonical_job_id = jobs.canonical_job_id
    WHERE jobs.workspace_id = %s
      AND jobs.gate_status = 'NEEDS_VERIFICATION'
      AND jobs.processing_state = 'MATCHED'
      AND jobs.recommendation_eligibility = 'VERIFY'
      AND jobs.recommendation_outcome = 'REVIEW'
      AND current_readiness.readiness_status = 'NEEDS_VERIFICATION'
      -- A passed closing date hides the job until a re-check (migration 125); the count query says how many.
      AND NOT EXISTS (
        SELECT 1 FROM v_job_availability_current AS hidden
        WHERE hidden.workspace_id = jobs.workspace_id
          AND hidden.canonical_job_id = jobs.canonical_job_id
          AND hidden.availability_closing_date_passed
      )
    ORDER BY r.ranking_score DESC NULLS LAST,
             jobs.recommendation_coverage_score DESC NULLS LAST,
             jobs.lane_confidence DESC NULLS LAST,
             jobs.observed_at DESC NULLS LAST
    LIMIT 5000
"""

VERIFY_HIDDEN_BY_CLOSING_DATE_COUNT_QUERY = """
    SELECT COUNT(*)::int AS awaiting_count,
      COUNT(*) FILTER (WHERE EXISTS (
        SELECT 1 FROM v_job_awaiting_rematch waiting
        WHERE waiting.workspace_id = jobs.workspace_id
          AND waiting.canonical_job_id::text = jobs.canonical_job_id::text
      ))::int AS rematch_waiting_count
    FROM v_canonical_shortlist_scoped AS jobs
    JOIN v_application_readiness_current AS current_readiness
      ON current_readiness.workspace_id = jobs.workspace_id
     AND current_readiness.canonical_job_id = jobs.canonical_job_id
     AND current_readiness.job_version_id::text = jobs.job_version_id::text
    WHERE jobs.workspace_id = %s
      AND jobs.gate_status = 'NEEDS_VERIFICATION'
      AND jobs.processing_state = 'MATCHED'
      AND jobs.recommendation_eligibility = 'VERIFY'
      AND jobs.recommendation_outcome = 'REVIEW'
      AND current_readiness.readiness_status = 'NEEDS_VERIFICATION'
      AND EXISTS (
        SELECT 1 FROM v_job_availability_current AS hidden
        WHERE hidden.workspace_id = jobs.workspace_id
          AND hidden.canonical_job_id = jobs.canonical_job_id
          AND hidden.availability_closing_date_passed
      )
"""

TRACK_JOBS_QUERY = """
    SELECT jobs.workspace_id, jobs.canonical_job_id, jobs.job_version_id, jobs.title, jobs.company,
           jobs.canonical_url, jobs.source, jobs.location, jobs.workplace_type, jobs.employment_type,
           jobs.description, jobs.gate_status, jobs.rejection_codes, jobs.gate_evidence_quotes,
           jobs.workability_facts, jobs.processing_state, jobs.primary_lane, jobs.secondary_lanes,
           jobs.lane_confidence, jobs.deterministic_match_score, jobs.deterministic_match_coverage,
           jobs.recommendation_eligibility, jobs.recommendation_outcome,
           jobs.recommendation_requirement_score, jobs.recommendation_coverage_score,
           jobs.recommendation_evidence_completeness, jobs.nd_friendly_score,
           jobs.politics_stress_score, jobs.sensory_overload_index, jobs.next_action,
           jobs.evaluation_summary, jobs.eval_provider, jobs.eval_is_fallback, jobs.observed_at,
           jobs.version_mismatch,
           jobs.current_artifact_status, jobs.current_artifact_reason, jobs.blocked_task_count,
           jobs.deterministic_decision_id, jobs.deterministic_context_fingerprint,
           jobs.deterministic_trace_notes, current_readiness.application_readiness,
           current_readiness.readiness_status,
           current_readiness.readiness_fingerprint, current_readiness.readiness_expires_at,
           current_readiness.readiness_reason_codes, current_readiness.availability_status,
           current_readiness.availability_recheck_at,
           r.ranking_score, r.raw_match_score, r.score_policy, r.degree_asked_for,
           r.role_signals, r.evidence_confidence
    FROM v_track_jobs_scoped AS jobs
    LEFT JOIN LATERAL (
      SELECT application_readiness, readiness_status, readiness_fingerprint, readiness_expires_at,
             readiness_reason_codes, availability_status, availability_recheck_at
      FROM v_application_readiness_current readiness
      WHERE readiness.workspace_id = jobs.workspace_id
        AND readiness.canonical_job_id = jobs.canonical_job_id
        AND readiness.job_version_id::text = jobs.job_version_id::text
      LIMIT 1
    ) AS current_readiness ON TRUE
    LEFT JOIN v_job_ranking_scoped AS r
      ON r.workspace_id = jobs.workspace_id
     AND r.canonical_job_id = jobs.canonical_job_id
    -- Same single read-model statement of "currently open" as Review (migration 114). A Track job
    -- whose posting is not confirmed open leaves this list and is counted by
    -- TRACK_AWAITING_AVAILABILITY_COUNT_QUERY, so list plus count equal every TRACK job.
    JOIN v_job_availability_current AS availability
      ON availability.workspace_id = jobs.workspace_id
     AND availability.canonical_job_id = jobs.canonical_job_id
     AND availability.job_version_id::text = jobs.job_version_id::text
     AND availability.availability_current
    WHERE jobs.workspace_id = %s
    ORDER BY r.ranking_score DESC NULLS LAST, jobs.observed_at DESC NULLS LAST
    LIMIT 5000
"""

TRACK_AWAITING_AVAILABILITY_COUNT_QUERY = """
    SELECT COUNT(*)::int AS awaiting_count,
      COUNT(*) FILTER (WHERE EXISTS (
        SELECT 1 FROM v_job_awaiting_rematch waiting
        WHERE waiting.workspace_id = jobs.workspace_id
          AND waiting.canonical_job_id::text = jobs.canonical_job_id::text
      ))::int AS rematch_waiting_count
    FROM v_track_jobs_scoped AS jobs
    LEFT JOIN v_job_availability_current AS availability
      ON availability.workspace_id = jobs.workspace_id
     AND availability.canonical_job_id = jobs.canonical_job_id
     AND availability.job_version_id::text = jobs.job_version_id::text
    WHERE jobs.workspace_id = %s
      AND NOT COALESCE(availability.availability_current, FALSE)
"""

# Every current REVIEW decision, including the ones Apply Now leaves out: an
# unresolved gate, VERIFY eligibility, a stale/blocked pipeline artifact or an
# unresolved readiness assessment. The UI labels which of these applies.
REVIEW_JOBS_QUERY = """
    SELECT jobs.workspace_id, jobs.canonical_job_id, jobs.job_version_id,
           jobs.title, jobs.company, jobs.canonical_url, jobs.source,
           jobs.location, jobs.workplace_type, jobs.employment_type,
           jobs.description, jobs.gate_status, jobs.rejection_codes,
           jobs.gate_evidence_quotes, jobs.workability_facts,
           jobs.primary_lane, jobs.secondary_lanes, jobs.lane_confidence,
           jobs.deterministic_match_score, jobs.deterministic_match_coverage,
           jobs.processing_state, jobs.recommendation_eligibility,
           jobs.recommendation_outcome, jobs.recommendation_requirement_score,
           jobs.recommendation_coverage_score,
           jobs.recommendation_evidence_completeness,
           jobs.recommendation_decided_at, jobs.observed_at,
           jobs.nd_friendly_score, jobs.politics_stress_score,
           jobs.sensory_overload_index, jobs.next_action, jobs.evaluation_summary,
           jobs.eval_provider, jobs.eval_is_fallback, jobs.version_mismatch,
           jobs.current_artifact_status, jobs.current_artifact_reason,
           jobs.blocked_task_count, current_readiness.application_readiness,
           current_readiness.readiness_status,
           current_readiness.readiness_fingerprint, current_readiness.readiness_expires_at,
           current_readiness.readiness_reason_codes, current_readiness.availability_status,
           current_readiness.availability_recheck_at,
           EXISTS (
             SELECT 1
             FROM v_apply_now_jobs_stage3_scoped AS apply_now
             WHERE apply_now.workspace_id = jobs.workspace_id
               AND apply_now.canonical_job_id = jobs.canonical_job_id
               AND apply_now.job_version_id::text = jobs.job_version_id::text
           ) AS in_apply_now,
           r.ranking_score, r.raw_match_score, r.score_policy, r.degree_asked_for,
           r.role_signals, r.evidence_confidence
    FROM v_canonical_shortlist_scoped AS jobs
    LEFT JOIN LATERAL (
      SELECT application_readiness, readiness_status, readiness_fingerprint, readiness_expires_at,
             readiness_reason_codes, availability_status, availability_recheck_at
      FROM v_application_readiness_current readiness
      WHERE readiness.workspace_id = jobs.workspace_id
        AND readiness.canonical_job_id = jobs.canonical_job_id
        AND readiness.job_version_id::text = jobs.job_version_id::text
      LIMIT 1
    ) AS current_readiness ON TRUE
    LEFT JOIN v_job_ranking_scoped AS r
      ON r.workspace_id = jobs.workspace_id
     AND r.canonical_job_id = jobs.canonical_job_id
    -- One read-model statement of "currently open" (migration 114). A job whose posting
    -- is not confirmed open leaves this list and is counted by
    -- REVIEW_AWAITING_AVAILABILITY_COUNT_QUERY, so list plus count equal every REVIEW job.
    JOIN v_job_availability_current AS availability
      ON availability.workspace_id = jobs.workspace_id
     AND availability.canonical_job_id = jobs.canonical_job_id
     AND availability.job_version_id::text = jobs.job_version_id::text
     AND availability.availability_current
    WHERE jobs.workspace_id = %s
      AND jobs.recommendation_outcome = 'REVIEW'
    ORDER BY r.ranking_score DESC NULLS LAST,
             jobs.observed_at DESC NULLS LAST
    LIMIT 5000
"""

REVIEW_AWAITING_AVAILABILITY_COUNT_QUERY = """
    SELECT COUNT(*)::int AS awaiting_count,
      COUNT(*) FILTER (WHERE EXISTS (
        SELECT 1 FROM v_job_awaiting_rematch waiting
        WHERE waiting.workspace_id = jobs.workspace_id
          AND waiting.canonical_job_id::text = jobs.canonical_job_id::text
      ))::int AS rematch_waiting_count
    FROM v_canonical_shortlist_scoped AS jobs
    LEFT JOIN v_job_availability_current AS availability
      ON availability.workspace_id = jobs.workspace_id
     AND availability.canonical_job_id = jobs.canonical_job_id
     AND availability.job_version_id::text = jobs.job_version_id::text
    WHERE jobs.workspace_id = %s
      AND jobs.recommendation_outcome = 'REVIEW'
      AND NOT COALESCE(availability.availability_current, FALSE)
"""

APPLICATIONS_READ_MODEL_QUERY = """
    SELECT workspace_id, user_id, application_record_id, canonical_job_id,
           job_version_id, application_status, submission_url, cv_document_run_id,
           cover_letter_document_run_id, notes, target_submit_at, submitted_at,
           follow_up_at, last_action_at, created_at, updated_at, title, company,
           canonical_url, processing_state, recommendation_eligibility,
           recommendation_outcome, primary_lane, secondary_lanes, is_current_job_version,
           cv_document_status, cover_letter_document_status
    FROM v_application_workspace_scoped
    WHERE workspace_id = %s AND user_id = %s
    ORDER BY updated_at DESC, application_record_id DESC
    LIMIT %s
"""

DOCUMENT_SELECTION_READ_MODEL_QUERY = """
    SELECT workspace_id::text, user_id::text, selection_id::text, application_record_id::text,
           approval_id::text, cv_docx_sha256, cv_pdf_sha256, cover_letter_docx_sha256,
           cover_letter_pdf_sha256, pipeline_readiness,
           to_char(selected_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI "UTC"') AS selected_at
    FROM v_application_document_selection_current
    WHERE workspace_id = %s AND user_id = %s AND application_record_id = %s
"""

PROFILE_EVIDENCE_READ_MODEL_QUERY = """
    SELECT workspace_id, canonical_job_id, job_version_id, profile_version_id,
           match_run_id, requirement_id, requirement_key, requirement_type,
           importance, requirement_text, requirement_quote, match_type, match_score,
           profile_fact_id, fact_type, profile_fact_statement, evidence_tier,
           fact_verification_status, engagement_id, engagement_type,
           experience_class, role_title, engagement_evidence,
           engagement_verification_status, project_evidence
    FROM v_job_profile_evidence_scoped
    WHERE workspace_id = %s AND canonical_job_id = %s AND job_version_id = %s
    ORDER BY CASE importance WHEN 'MUST' THEN 0 WHEN 'PREFERRED' THEN 1 ELSE 2 END,
             CASE match_type WHEN 'EXACT' THEN 0 WHEN 'SEMANTIC' THEN 1 ELSE 2 END,
             requirement_key
"""

PROFILE_COVERAGE_READ_MODEL_QUERY = """
    SELECT workspace_id, canonical_job_id, job_version_id, profile_version_id,
           profile_version_number, match_run_id, exact_match_count, semantic_match_count,
           must_exact_matched_count, must_semantic_matched_count,
           preferred_exact_matched_count, preferred_semantic_matched_count,
           must_requirement_count, must_matched_count, must_missing_count,
           preferred_requirement_count, preferred_matched_count, preferred_missing_count,
           professional_production_evidence_count, deployed_open_source_evidence_count,
           applied_project_evidence_count, course_project_evidence_count,
           knowledge_only_evidence_count, profile_fact_count, achievement_count,
           responsibility_count, project_count, skill_count, technology_count,
           domain_count, publication_count, open_source_count, active_credential_count,
           engagement_count
    FROM v_profile_coverage_scoped
    WHERE workspace_id = %s AND canonical_job_id = %s AND job_version_id = %s
    LIMIT 1
"""

COMPANY_CULTURE_READ_MODEL_QUERY = """
    SELECT workspace_id, workspace_company_id, company_name, normalized_company_name,
           company_job_count, observation_count, autonomy_score, autonomy_score_available,
           autonomy_observation_count, politics_risk_score, politics_risk_score_available,
           politics_risk_observation_count, sensory_workload_risk_score,
           sensory_workload_risk_score_available, sensory_workload_risk_observation_count,
           strategic_value_score, strategic_value_score_available,
           strategic_value_observation_count, focus_protection_score,
           focus_protection_score_available, focus_protection_observation_count,
           autonomy_score_status, politics_risk_score_status,
           sensory_workload_risk_score_status, strategic_value_score_status,
           focus_protection_score_status, confidence_level, last_updated
    FROM v_company_culture_analytics_scoped
    WHERE workspace_id = %s
    ORDER BY observation_count DESC, company_name ASC
    LIMIT %s
"""

COMPANY_CULTURE_EVIDENCE_QUERY = """
    SELECT workspace_id, workspace_company_id, company_name, canonical_job_id,
           job_version_id, ai_evaluation_id, role_title, observed_at, autonomy_signal,
           politics_risk_signal, sensory_workload_risk_signal, focus_protection_signal,
           evidence_by_signal, source_type, source_url, evidence_quote
    FROM v_company_culture_evidence_scoped
    WHERE workspace_id = %s AND workspace_company_id = %s
    ORDER BY observed_at DESC, ai_evaluation_id
    LIMIT %s
"""

COMPANY_CULTURE_COVERAGE_QUERY = """
    SELECT %s::uuid AS workspace_id,
           count(*)::integer AS companies_represented,
           count(*) FILTER (WHERE company_job_count > 0)::integer AS companies_with_jobs,
           count(*) FILTER (WHERE observation_count > 0)::integer AS companies_with_culture_observations,
           count(*) FILTER (WHERE confidence_level IN ('MEDIUM', 'HIGH'))::integer AS companies_with_medium_high_confidence
    FROM v_company_culture_analytics_scoped
    WHERE workspace_id = %s
"""


def _read_model_user_id(connection, workspace_id):
    with connection.cursor() as cursor:
        cursor.execute(
            """
            SELECT u.id
            FROM workspace_users u
            JOIN workspace_memberships m ON m.user_id = u.id
            WHERE m.workspace_id = %s AND u.user_key = %s AND m.status = 'ACTIVE'
            LIMIT 1
            """,
            (workspace_id, get_workspace_user_key()),
        )
        row = cursor.fetchone()
    if not row:
        raise RuntimeError("No active database membership for the configured workspace user.")
    return row[0]


def _validate_workspace_rows(rows, workspace_id, validator, *scope_args):
    for row in rows:
        if not isinstance(row, dict):
            raise ValueError("Workspace read model returned a non-object row.")
        validator(row, workspace_id, *scope_args)
    return rows


def fetch_application_workspace_summary():
    connection = _open_read_only_connection()
    try:
        workspace_id = _read_model_workspace_id(connection)
    finally:
        connection.close()
    rows = _read_model_query(
        APPLICATION_WORKSPACE_SUMMARY_QUERY,
        (workspace_id, get_workspace_user_key()),
    )
    if not rows:
        raise RuntimeError("No authoritative application workspace summary is available.")
    return _validate_workspace_rows(
        rows,
        workspace_id,
        validate_application_workspace_summary,
        get_workspace_user_key(),
    )[0]


def _active_workspace_id():
    connection = _open_read_only_connection()
    try:
        return _read_model_workspace_id(connection)
    finally:
        connection.close()


def fetch_status_bucket_counts():
    """Per-workspace status-bucket counts from v_job_status_bucket_counts_scoped."""
    workspace_id = _active_workspace_id()
    rows = _read_model_query(STATUS_BUCKET_COUNTS_QUERY, (workspace_id,))
    if not rows:
        raise RuntimeError("No status bucket counts are available for this workspace.")
    return _validate_workspace_rows(rows, workspace_id, validate_status_bucket_counts)[0]


def fetch_status_bucket_jobs(status_bucket, limit=PAGE_SIZE, offset=0):
    """One page of jobs in a status bucket (Rejected, Unmatched or Removed)."""
    workspace_id = _active_workspace_id()
    rows = _read_model_query(
        STATUS_BUCKET_JOBS_QUERY, (workspace_id, status_bucket, limit, offset)
    )
    return _validate_workspace_rows(rows, workspace_id, validate_status_bucket_row)


def fetch_support_issues():
    """Open technical errors with their available actions."""
    workspace_id = _active_workspace_id()
    rows = _read_model_query(SUPPORT_ISSUES_QUERY, (workspace_id,))
    return _validate_workspace_rows(rows, workspace_id, validate_support_issue_row)


def fetch_top_ten_ready_jobs():
    connection = _open_read_only_connection()
    try:
        workspace_id = _read_model_workspace_id(connection)
    finally:
        connection.close()
    rows = _read_model_query(TOP_TEN_READY_QUERY, (workspace_id,))
    return _validate_workspace_rows(rows, workspace_id, validate_ranked_job_row)


def fetch_apply_now_jobs():
    connection = _open_read_only_connection()
    try:
        workspace_id = _read_model_workspace_id(connection)
    finally:
        connection.close()
    rows = _read_model_query(APPLY_NOW_JOBS_QUERY, (workspace_id,))
    return _validate_workspace_rows(rows, workspace_id, validate_apply_now_row)


def fetch_verify_then_apply_jobs():
    connection = _open_read_only_connection()
    try:
        workspace_id = _read_model_workspace_id(connection)
    finally:
        connection.close()
    rows = _read_model_query(VERIFY_THEN_APPLY_JOBS_QUERY, (workspace_id,))
    return _validate_workspace_rows(rows, workspace_id, validate_verify_then_apply_row)


def fetch_verify_hidden_by_closing_date_count():
    connection = _open_read_only_connection()
    try:
        workspace_id = _read_model_workspace_id(connection)
    finally:
        connection.close()
    rows = _read_model_query(VERIFY_HIDDEN_BY_CLOSING_DATE_COUNT_QUERY, (workspace_id,))
    return _hidden_count(rows)


def fetch_review_jobs():
    connection = _open_read_only_connection()
    try:
        workspace_id = _read_model_workspace_id(connection)
    finally:
        connection.close()
    rows = _read_model_query(REVIEW_JOBS_QUERY, (workspace_id,))
    return _validate_workspace_rows(rows, workspace_id, validate_review_row)


def _hidden_count(rows):
    """(hidden jobs, how many of them wait for a re-match)."""
    if not rows:
        return 0, 0
    return int(rows[0]["awaiting_count"]), int(rows[0].get("rematch_waiting_count") or 0)


def fetch_review_awaiting_availability_count():
    connection = _open_read_only_connection()
    try:
        workspace_id = _read_model_workspace_id(connection)
    finally:
        connection.close()
    rows = _read_model_query(REVIEW_AWAITING_AVAILABILITY_COUNT_QUERY, (workspace_id,))
    return _hidden_count(rows)


def fetch_track_jobs():
    connection = _open_read_only_connection()
    try:
        workspace_id = _read_model_workspace_id(connection)
    finally:
        connection.close()
    rows = _read_model_query(TRACK_JOBS_QUERY, (workspace_id,))
    return _validate_workspace_rows(rows, workspace_id, validate_track_row)


def fetch_track_awaiting_availability_count():
    connection = _open_read_only_connection()
    try:
        workspace_id = _read_model_workspace_id(connection)
    finally:
        connection.close()
    rows = _read_model_query(TRACK_AWAITING_AVAILABILITY_COUNT_QUERY, (workspace_id,))
    return _hidden_count(rows)


def fetch_applications_from_read_model(limit=250):
    connection = _open_read_only_connection()
    try:
        workspace_id = _read_model_workspace_id(connection)
        user_id = _read_model_user_id(connection, workspace_id)
    finally:
        connection.close()
    rows = _read_model_query(APPLICATIONS_READ_MODEL_QUERY, (workspace_id, user_id, limit))
    return _validate_workspace_rows(rows, workspace_id, validate_application_row, user_id)


def fetch_lead_job_ids(canonical_job_ids):
    """Return which of these jobs are leads (see ``streamlit_job_review.lead_job_ids``)."""
    connection = _open_read_only_connection()
    try:
        workspace_id = _read_model_workspace_id(connection)
    finally:
        connection.close()
    return lead_job_ids(_read_model_query, workspace_id, canonical_job_ids)


def fetch_document_selection(application_record_id):
    """The current user-chosen document pair of one application, or None."""
    connection = _open_read_only_connection()
    try:
        workspace_id = _read_model_workspace_id(connection)
        user_id = _read_model_user_id(connection, workspace_id)
    finally:
        connection.close()
    rows = _read_model_query(
        DOCUMENT_SELECTION_READ_MODEL_QUERY, (workspace_id, user_id, application_record_id)
    )
    _validate_workspace_rows(rows, workspace_id, validate_document_selection_row, user_id)
    return rows[0] if rows else None


def fetch_job_profile_evidence(canonical_job_id, job_version_id):
    connection = _open_read_only_connection()
    try:
        workspace_id = _read_model_workspace_id(connection)
    finally:
        connection.close()
    rows = _read_model_query(
        PROFILE_EVIDENCE_READ_MODEL_QUERY,
        (workspace_id, canonical_job_id, job_version_id),
    )
    return _validate_workspace_rows(rows, workspace_id, validate_profile_evidence_row)


def fetch_profile_coverage(canonical_job_id, job_version_id):
    connection = _open_read_only_connection()
    try:
        workspace_id = _read_model_workspace_id(connection)
    finally:
        connection.close()
    rows = _read_model_query(
        PROFILE_COVERAGE_READ_MODEL_QUERY,
        (workspace_id, canonical_job_id, job_version_id),
    )
    validated = _validate_workspace_rows(rows, workspace_id, validate_profile_coverage_row)
    if not validated:
        raise RuntimeError("No current profile coverage row is available for this job.")
    return validated[0]


def fetch_company_analytics_from_db():
    connection = _open_read_only_connection()
    try:
        workspace_id = _read_model_workspace_id(connection)
    finally:
        connection.close()
    rows = _read_model_query(COMPANY_CULTURE_READ_MODEL_QUERY, (workspace_id, 2000))
    return _validate_workspace_rows(rows, workspace_id, validate_company_culture_row)


def fetch_company_culture_coverage():
    connection = _open_read_only_connection()
    try:
        workspace_id = _read_model_workspace_id(connection)
    finally:
        connection.close()
    rows = _read_model_query(COMPANY_CULTURE_COVERAGE_QUERY, (workspace_id, workspace_id))
    if not rows:
        raise RuntimeError("Company culture coverage summary is unavailable.")
    return _validate_workspace_rows(
        rows, workspace_id, validate_company_culture_coverage_summary
    )[0]


def fetch_company_culture_evidence(workspace_company_id):
    connection = _open_read_only_connection()
    try:
        workspace_id = _read_model_workspace_id(connection)
    finally:
        connection.close()
    rows = _read_model_query(
        COMPANY_CULTURE_EVIDENCE_QUERY,
        (workspace_id, workspace_company_id, 100),
    )
    return _validate_workspace_rows(rows, workspace_id, validate_company_culture_evidence_row)


def fetch_awaiting_rematch():
    """Jobs that keep a stored score while they wait for a re-match, as {canonical_job_id: waiting_since}."""
    connection = _open_read_only_connection()
    try:
        workspace_id = _read_model_workspace_id(connection)
    finally:
        connection.close()
    rows = _read_model_query(AWAITING_REMATCH_QUERY, (workspace_id,))
    return {str(row["canonical_job_id"]): row["waiting_since"] for row in rows}


def fetch_waiting_counts():
    """Waiting jobs per status bucket, plus the Apply Now and Archive lists, as {list_key: count}."""
    connection = _open_read_only_connection()
    try:
        workspace_id = _read_model_workspace_id(connection)
    finally:
        connection.close()
    rows = _read_model_query(WAITING_COUNTS_QUERY, (workspace_id,) * 4)
    return {str(row["list_key"]): int(row["waiting_count"]) for row in rows}


def waiting_among(rows):
    """How many distinct jobs of a loaded list wait for a re-match."""
    return len({str(row.get("canonical_job_id")) for row in rows or ()} & set(awaiting_rematch))


def fetch_closing_date_passed():
    """(ids of the jobs with a passed closing date, {status_bucket: how many of its jobs})."""
    connection = _open_read_only_connection()
    try:
        workspace_id = _read_model_workspace_id(connection)
    finally:
        connection.close()
    ids = _read_model_query(CLOSING_DATE_PASSED_QUERY, (workspace_id,))
    buckets = _read_model_query(CLOSING_DATE_BUCKET_COUNTS_QUERY, (workspace_id,))
    return (
        {str(row["canonical_job_id"]) for row in ids},
        {str(row["status_bucket"]): int(row["passed_count"]) for row in buckets},
    )


def closing_date_mark(job):
    return closing_date_passed_label(str(job.get("canonical_job_id")) in closing_date_ids)


def past_closing_date_among(rows):
    """How many distinct jobs of a loaded list have a passed closing date."""
    return len({str(row.get("canonical_job_id")) for row in rows or ()} & closing_date_ids)


def awaiting_mark(job):
    job_id = str(job.get("canonical_job_id"))
    return awaiting_rematch_label(job_id in awaiting_rematch, awaiting_rematch.get(job_id))


def fetch_jobs_from_postgres_read_model():
    workspace_connection = _open_read_only_connection()
    try:
        workspace_id = _read_model_workspace_id(workspace_connection)
    finally:
        workspace_connection.close()
    return _read_model_query(SHORTLIST_READ_MODEL_QUERY, (workspace_id, 5000))


def fetch_rejected_jobs_from_postgres_read_model(limit=200, offset=0):
    workspace_connection = _open_read_only_connection()
    try:
        workspace_id = _read_model_workspace_id(workspace_connection)
    finally:
        workspace_connection.close()
    return _read_model_query(REJECTED_READ_MODEL_QUERY, (workspace_id, limit, offset))


def fetch_preference_modes_from_postgres_read_model():
    query = """
        SELECT
          mode_key,
          display_name,
          description,
          is_active,
          content,
          created_at,
          updated_at
        FROM workspace_user_preference_modes
        WHERE workspace_id = %s AND user_id = %s
        ORDER BY is_active DESC, updated_at DESC
    """
    workspace_connection = _open_read_only_connection()
    try:
        workspace_id = _read_model_workspace_id(workspace_connection)
        user_id = _read_model_user_id(workspace_connection, workspace_id)
    finally:
        workspace_connection.close()
    return _read_model_query(query, (workspace_id, user_id))

def api_request(method, path, params=None, body=None, timeout=30):
    import urllib.parse

    base = get_api_base_url()
    if not base:
        raise RuntimeError(API_SETUP_HINT)
    normalized_path = application_api_path(path)
    url = f"{base}{normalized_path}"
    if params:
        query = urllib.parse.urlencode(params)
        url = f"{url}?{query}"

    headers = {"Content-Type": "application/json"}
    token = get_api_token()
    if token:
        headers["Authorization"] = f"Bearer {token}"

    headers["X-Workspace-Key"] = get_workspace_key()
    headers["X-User-Key"] = get_workspace_user_key()

    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")

    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    return open_api_json(req, timeout)


ensure_hosted_api_ready()

def fetch_archive_job_count():
    """Return the number of archived jobs visible to the active workspace.

    Returns:
        The unpaginated archived-job count.

    Example:
        count = fetch_archive_job_count()
    """
    connection = _open_read_only_connection()
    try:
        workspace_id = _read_model_workspace_id(connection)
    finally:
        connection.close()
    rows = _read_model_query(ARCHIVED_JOB_COUNT_QUERY, (workspace_id,))
    return int(rows[0].get("archived_count", 0)) if rows else 0


def fetch_archive_jobs(limit=25, offset=0):
    """Fetch and validate one page of archived jobs for the active workspace.

    Args:
        limit: Maximum rows to return.
        offset: Number of rows to skip.

    Returns:
        Workspace-validated archive read-model rows.

    Example:
        rows = fetch_archive_jobs(limit=25, offset=0)
    """
    connection = _open_read_only_connection()
    try:
        workspace_id = _read_model_workspace_id(connection)
        user_id = _read_model_user_id(connection, workspace_id)
    finally:
        connection.close()
    rows = _read_model_query(
        ARCHIVED_JOBS_READ_MODEL_QUERY,
        (user_id, workspace_id, limit, offset),
    )
    return _validate_workspace_rows(rows, workspace_id, validate_archive_job_row)


def fetch_archive_operational_status():
    """Return the persisted archive workflow status for operational reporting.

    Returns:
        The most recent archive run and last-success timestamp.

    Example:
        status = fetch_archive_operational_status()
    """
    rows = _read_model_query(ARCHIVE_OPERATIONAL_STATUS_QUERY, ())
    if not rows:
        return {"schema_version": "job_archive_v1", "last_success_at": None}
    return {"schema_version": "job_archive_v1", **rows[0]}


def restore_archived_job(row, reason):
    """Restore one archived job through the authenticated application API.

    Args:
        row: A validated archived-job read-model row.
        reason: User-provided audit reason.

    Returns:
        None. The page reruns after a successful restore.

    Example:
        restore_archived_job(row, "Pilot job selected for review")
    """
    try:
        canonical_job_id = str(UUID(str(row.get("canonical_job_id", ""))))
        response = api_request(
            "POST",
            f"/archive/{canonical_job_id}/restore",
            body={"reason": reason.strip()},
        )
        if response.get("ok") is not True:
            raise RuntimeError(response.get("error", "Archive restore was rejected."))
        st.success("Job restored. Availability, freshness, and readiness reassessment was queued.")
        st.rerun()
    except Exception as exc:
        st.error(f"Could not restore archived job: {exc}")


def create_archive_hold(canonical_job_id, reason, hold_type, expires_in_days):
    """Create a workspace-scoped temporary archive hold through the API.

    Args:
        canonical_job_id: The job UUID to preserve.
        reason: The audit reason for preserving the job.
        hold_type: Either USER_PRESERVE or AGENT2_PILOT.
        expires_in_days: Positive hold duration in days.

    Returns:
        None. The page reruns after a successful hold creation.

    Example:
        create_archive_hold(job_id, "Live application pilot", "AGENT2_PILOT", 30)
    """
    try:
        job_id = str(UUID(canonical_job_id))
        expires_at = (datetime.now(UTC) + timedelta(days=expires_in_days)).isoformat().replace("+00:00", "Z")
        response = api_request(
            "POST",
            "/archive/holds",
            body={
                "canonical_job_id": job_id,
                "hold_reason": reason,
                "hold_type": hold_type,
                "expires_at": expires_at,
            },
        )
        if response.get("ok") is not True:
            raise RuntimeError(response.get("error", "Archive hold was rejected."))
        st.success("Temporary archive hold created.")
        st.rerun()
    except Exception as exc:
        st.error(f"Could not create archive hold: {exc}")


def default_accessibility_settings():
    return {
        "quiet_mode": False,
        "reduced_motion": False,
        "high_contrast": False,
        "density": "comfortable",
        "font_scale": 1.0,
        "show_emojis": True,
    }

def fetch_accessibility_settings():
    if not get_api_base_url():
        return default_accessibility_settings()
    try:
        resp = api_request("GET", "/api/v2/accessibility", timeout=15)
        if isinstance(resp, dict) and resp.get("ok"):
            settings = resp.get("settings") or {}
            merged = dict(default_accessibility_settings())
            merged.update(settings if isinstance(settings, dict) else {})
            return merged
    except Exception:
        pass
    return default_accessibility_settings()

def update_accessibility_settings(patch):
    resp = api_request("PUT", "/api/v2/accessibility", body=patch, timeout=15)
    if isinstance(resp, dict) and resp.get("ok"):
        return resp.get("settings") or {}
    raise Exception(resp.get("error") if isinstance(resp, dict) else "Unknown API error")

def fetch_preference_modes():
    if get_api_base_url():
        try:
            resp = api_request("GET", "/api/v2/preference-modes", timeout=20)
            if isinstance(resp, dict) and resp.get("ok"):
                modes = resp.get("modes") or []
                return modes if isinstance(modes, list) else []
        except Exception:
            pass

    try:
        return fetch_preference_modes_from_postgres_read_model()
    except Exception:
        return []

def create_preference_mode(mode_key, display_name, description, content):
    body = {
        "mode_key": mode_key,
        "display_name": display_name,
        "description": description,
        "content": content,
    }
    resp = api_request("POST", "/api/v2/preference-modes", body=body, timeout=20)
    if isinstance(resp, dict) and resp.get("ok"):
        return resp.get("mode") or {}
    raise Exception(resp.get("error") if isinstance(resp, dict) else "Unknown API error")

def preview_preference_mode(content):
    resp = api_request("POST", "/api/v2/preference-modes/preview", body={"content": content}, timeout=20)
    if isinstance(resp, dict) and resp.get("ok"):
        return resp.get("policy") or {}
    raise Exception(resp.get("error") if isinstance(resp, dict) else "Unknown API error")

def activate_preference_mode(mode_key):
    resp = api_request("POST", "/api/v2/preference-modes/activate", body={"mode_key": mode_key}, timeout=20)
    if isinstance(resp, dict) and resp.get("ok"):
        return resp.get("mode") or {}
    raise Exception(resp.get("error") if isinstance(resp, dict) else "Unknown API error")

def escape_text(value):
    return html.escape(str(value if value is not None else ""))

def normalize_workability_facts(raw):
    if not isinstance(raw, dict):
        return {
            "office_days_min": None,
            "office_days_max": None,
            "travel_pct_max": None,
            "employment_type": "UNKNOWN",
            "location_restriction": None,
        }

    # Canonical gate facts shape
    if "office_days_max" in raw or "employment_type" in raw:
        return {
            "office_days_min": raw.get("office_days_min"),
            "office_days_max": raw.get("office_days_max"),
            "travel_pct_max": raw.get("travel_pct_max"),
            "employment_type": raw.get("employment_type") or "UNKNOWN",
            "location_restriction": raw.get("location_restriction"),
        }

    # Legacy evaluation-request shape
    office_days = raw.get("officeDays")
    travel_pct = raw.get("travelPercentage")
    is_contract = raw.get("isContract")
    location_elig = raw.get("locationEligibility")
    travel_number = as_number(travel_pct)
    return {
        "office_days_min": office_days if isinstance(office_days, int) else None,
        "office_days_max": office_days if isinstance(office_days, int) else None,
        "travel_pct_max": float(travel_number) if travel_number is not None else None,
        "employment_type": "CONTRACT" if is_contract is True else "UNKNOWN",
        "location_restriction": None if location_elig in ("PASS", "UNKNOWN", None) else "RESTRICTED",
    }

def derive_deterministic_recommendation(job):
    # The backend projection is authoritative. Artifact freshness describes
    # optional AI/document work and must not overwrite a current deterministic
    # recommendation exposed by a COMPLETED read-model row.
    if job.get("requires_user_action") is True:
        return "VERIFY", "TRACK", None, None, job.get("recommendation_evidence_completeness")

    pipeline_category = str(job.get("pipeline_display_category") or "PROCESSING_AUTOMATICALLY")
    if pipeline_category in ("PROCESSING_AUTOMATICALLY", "TECHNICAL_ERROR"):
        return "ELIGIBLE", "TRACK", None, None, job.get("recommendation_evidence_completeness")

    eligibility = job.get("recommendation_eligibility")
    outcome = job.get("recommendation_outcome")
    if eligibility not in ("ELIGIBLE", "VERIFY", "INELIGIBLE"):
        eligibility = "INELIGIBLE" if job.get("processing_state") in ("HARD_REJECTED", "UNMATCHED") else "ELIGIBLE"
    if outcome not in ("PRIORITY", "REVIEW", "TRACK", "SKIP"):
        outcome = "SKIP" if eligibility == "INELIGIBLE" else "TRACK"

    return (
        eligibility,
        outcome,
        job.get("recommendation_requirement_score"),
        job.get("recommendation_coverage_score"),
        job.get("recommendation_evidence_completeness"),
    )


# Configure the page setting with modern style
st.set_page_config(
    page_title="Job Decision Engine — Application Command Centre",
    page_icon="💼",
    layout="wide",
    initial_sidebar_state="expanded"
)

# Custom dark-theme styling for professional visual aesthetics
st.markdown("""
<style>
    .reportview-container {
        background-color: #0F0F0F;
    }
    .metric-card {
        background-color: #161616;
        border: 1px solid #2A2A2A;
        padding: 15px;
        border-radius: 10px;
        text-align: center;
    }
    .title-accent {
        color: #D4AF37;
        font-family: 'serif';
    }
    .disclaimer {
        font-family: monospace;
        font-size: 11px;
        color: #888888;
    }
    .top-rec-card {
        background-color: #1a1a24;
        color: #e0e0e0;
        border-left: 5px solid #22c55e;
        padding: 15px;
        margin-bottom: 12px;
        border-radius: 6px;
    }
    .top-rec-card h4 {
        color: #ffffff;
        margin-top: 0;
        margin-bottom: 8px;
    }
    .top-rec-card p {
        color: #cccccc;
        margin-bottom: 4px;
        font-size: 14px;
    }
</style>
""", unsafe_allow_html=True)

# Workspace config (Streamlit uses /api/v2; no direct DB connections)
def get_workspace_key():
    return (os.environ.get("WORKSPACE_KEY") or "default").strip()

def run_checked_command(command_args, step_label, extra_env=None):
    """Run a local command safely and surface stdout/stderr to the UI."""
    command_env = os.environ.copy()
    if extra_env:
        command_env.update(extra_env)
    result = subprocess.run(
        command_args,
        capture_output=True,
        text=True,
        check=True,
        shell=False,
        env=command_env,
    )
    if result.stdout:
        st.code(result.stdout, language="text")
    if result.stderr:
        st.warning(f"{step_label} stderr:\n{result.stderr}")
    return result

def validate_shortlist_row_shape(row):
    required = [
        "canonical_job_id",
        "job_version_id",
        "title",
        "company",
        "canonical_url",
        "source",
        "location",
        "workplace_type",
        "processing_state",
        "requires_user_action",
        "pipeline_display_category",
        "observed_at",
    ]
    missing = [key for key in required if row.get(key) is None]
    if missing:
        return False, f"Missing required fields: {', '.join(missing)}"

    gate = row.get("gate_status")
    if gate not in ("PASS", "NEEDS_VERIFICATION", "HARD_REJECT"):
        return False, f"Invalid gate_status: {gate}"

    return True, "OK"

def fetch_jobs_from_db():
    """
    Fetch the canonical shortlist via /api/v2 (cursor-paginated), with a
    read-only PostgreSQL read-model fallback for hosted Streamlit deployments
    that do not have a reachable API process.
    """
    api_url = get_api_base_url()
    if api_url:
        try:
            all_rows = []
            cursor = None
            pages = 0

            while True:
                pages += 1
                params = {"limit": 500}
                if cursor:
                    params["cursor"] = cursor

                resp = api_request("GET", "/api/v2/shortlist", params=params, timeout=60)
                rows = resp.get("jobs") or []
                if not isinstance(rows, list):
                    raise Exception("API returned invalid shortlist payload (jobs is not a list).")

                all_rows.extend(rows)
                cursor = resp.get("next_cursor")

                if not cursor:
                    break
                if pages >= 20:
                    st.warning("Shortlist pagination stopped after 20 pages to avoid excessive load.")
                    break

            valid_rows = []
            invalid_count = 0
            for row in all_rows:
                row_dict = dict(row) if isinstance(row, dict) else {}
                ok, reason = validate_shortlist_row_shape(row_dict) if row_dict else (False, "Row is not a JSON object")
                if ok:
                    valid_rows.append(row_dict)
                else:
                    invalid_count += 1
                    st.warning(f"Dropped invalid shortlist row from read model: {reason}")

            if invalid_count > 0:
                st.warning(f"Filtered out {invalid_count} invalid shortlist rows due to schema mismatch.")

            return valid_rows
        except Exception as api_error:
            st.info(
                f"Managed API at {api_url} is unavailable; displaying the canonical PostgreSQL read model in read-only mode."
            )

    try:
        fallback_rows = fetch_jobs_from_postgres_read_model()
        valid_rows = []
        invalid_count = 0
        for row in fallback_rows:
            row_dict = dict(row) if isinstance(row, dict) else {}
            ok, reason = validate_shortlist_row_shape(row_dict) if row_dict else (False, "Row is not a JSON object")
            if ok:
                valid_rows.append(row_dict)
            else:
                invalid_count += 1
                st.warning(f"Dropped invalid PostgreSQL read-model row: {reason}")
        if invalid_count > 0:
            st.warning(f"Filtered out {invalid_count} invalid PostgreSQL read-model rows.")
        return valid_rows
    except Exception as fallback_error:
        st.error(
            f"Failed to fetch the canonical shortlist from PostgreSQL read model: {fallback_error}"
        )
        return []

def fetch_rejected_jobs_from_db():
    """Fetch rejected jobs from the API, with a read-only view fallback."""
    api_url = get_api_base_url()
    if api_url:
        try:
            resp = api_request("GET", "/api/v2/rejected", params={"limit": 50}, timeout=60)
            rows = resp.get("jobs") or []
            if not isinstance(rows, list):
                raise Exception("API returned invalid rejected-jobs payload (jobs is not a list).")
            return [dict(r) for r in rows if isinstance(r, dict)]
        except Exception:
            pass

    try:
        rows = fetch_rejected_jobs_from_postgres_read_model()
        return [dict(row) for row in rows if isinstance(row, dict)]
    except Exception as fallback_error:
        st.error(
            f"Failed to fetch rejected jobs from PostgreSQL read model: {fallback_error}"
        )
        return []

def delete_job_from_db(job_id):
    """Soft-delete a canonical job by marking it MANUALLY_REMOVED (via /api/v2)."""
    try:
        resp = api_request("DELETE", f"/api/v2/jobs/{job_id}", timeout=30)
        if resp.get("ok") and resp.get("updated"):
            st.success("Listing removed successfully (soft-delete — record preserved for audit).")
            return True
        if resp.get("ok") and not resp.get("updated"):
            st.warning("Job was not updated (not found or already removed).")
            return False
        st.error(f"Failed to remove job (unexpected API response): {resp}")
        return False
    except Exception as e:
        st.error(f"Failed to remove job: {e}")
        return False

def save_new_job_to_db(job):
    """Stage a manually-added job via /api/v2 so it enters the canonical pipeline."""
    try:
        body = {
            "title": job.get("title"),
            "company": job.get("company"),
            "source": job.get("source") or "MANUAL_STREAMLIT",
            "description": job.get("description"),
            "salaryRange": job.get("salaryRange"),
            "location": job.get("location"),
            "careers_portal_url": job.get("careers_portal_url"),
        }
        resp = api_request("POST", "/api/v2/observations/manual", body=body, timeout=60)
        if resp.get("ok") and resp.get("inserted"):
            st.success("✅ Job staged successfully. It will be normalized, gated, and evaluated in the next run.")
            return True
        if resp.get("ok") and not resp.get("inserted"):
            st.warning("Job was already staged previously (duplicate raw payload).")
            return True
        st.error(f"Failed to stage job (unexpected API response): {resp}")
        return False
    except Exception as e:
        st.error(f"Failed to save job: {e}")
        return False

def convert_markdown_to_docx(md_text):
    doc = docx.Document()
    for line in md_text.split("\n"):
        line = line.strip()
        if not line:
            doc.add_paragraph()
            continue
        if line.startswith("# "):
            doc.add_heading(line[2:], level=1)
        elif line.startswith("## "):
            doc.add_heading(line[3:], level=2)
        elif line.startswith("### "):
            doc.add_heading(line[4:], level=3)
        elif line.startswith("* ") or line.startswith("- "):
            p = doc.add_paragraph(style='List Bullet')
            text = line[2:]
            parts = text.split("**")
            for idx, part in enumerate(parts):
                run = p.add_run(part)
                if idx % 2 == 1:
                    run.bold = True
        else:
            p = doc.add_paragraph()
            parts = line.split("**")
            for idx, part in enumerate(parts):
                run = p.add_run(part)
                if idx % 2 == 1:
                    run.bold = True
    bio = BytesIO()
    doc.save(bio)
    return bio.getvalue()

class PDFResume(FPDF):
    def header(self):
        pass
    def footer(self):
        # Removed page numbers for ATS compatibility
        pass

def convert_markdown_to_pdf(md_text):
    # Sanitize Unicode characters that helvetica (latin-1) cannot encode
    replacements = {
        '\u2013': '-', '\u2014': '-', '\u2018': "'", '\u2019': "'", 
        '\u201c': '"', '\u201d': '"', '\u2022': '*', '\u00A0': ' ',
        '\u2026': '...'
    }
    for k, v in replacements.items():
        md_text = md_text.replace(k, v)
    # Strip any remaining non-latin1 characters
    md_text = md_text.encode('latin-1', 'ignore').decode('latin-1')
    
    import re
    # Break extremely long words/URLs that crash FPDF multi_cell (40 chars to be ultra safe)
    md_text = re.sub(r'(\S{40})', r'\1 ', md_text)
    
    pdf = PDFResume()
    pdf.add_page()
    pdf.set_auto_page_break(auto=True, margin=15)
    pdf.set_font("helvetica", size=10)
    
    for line in md_text.split("\n"):
        line = line.strip()
        if not line:
            pdf.ln(4)
            continue
            
        try:
            # Force cursor to left margin to prevent 'Not enough horizontal space' errors
            pdf.set_x(pdf.l_margin)
            if line.startswith("# "):
                pdf.set_font("helvetica", "B", 16)
                pdf.multi_cell(0, 10, line[2:])
                pdf.ln(2)
            elif line.startswith("## "):
                pdf.set_font("helvetica", "B", 13)
                pdf.multi_cell(0, 8, line[3:])
                pdf.ln(1)
            elif line.startswith("### "):
                pdf.set_font("helvetica", "B", 11)
                pdf.multi_cell(0, 6, line[4:])
                pdf.ln(1)
            elif line.startswith("* ") or line.startswith("- "):
                pdf.set_font("helvetica", "", 10)
                text = line[2:]
                text_clean = text.replace("**", "")
                pdf.multi_cell(0, 5, f"-  {text_clean}")
            else:
                pdf.set_font("helvetica", "", 10)
                text_clean = line.replace("**", "")
                pdf.multi_cell(0, 5, text_clean)
        except Exception as e:
            # Fallback for lines that completely break FPDF
            pdf.set_font("helvetica", "", 10)
            pdf.multi_cell(0, 5, "[Error rendering line]")
            
    return bytes(pdf.output())

def python_generate_content(contents, system_instruction=None, response_mime_type=None, response_schema=None):
    # Load keys
    gemini_key = os.environ.get("GEMINI_API_KEY") or os.environ.get("GEMINI_FLASH_API_KEY")
    openai_key = os.environ.get("OPENAI_API_KEY")
    
    # 1. Try OpenAI models in fallback sequence
    if openai_key:
        models_to_try = [
            os.environ.get("OPENAI_MODEL", "gpt-5.6-sol"),
            "gpt-5.6-terra",
            "o3-mini",
            "gpt-4o"
        ]
        
        # Remove duplicates preserving order
        unique_models = []
        for m in models_to_try:
            if m not in unique_models:
                unique_models.append(m)
                
        openai_success = False
        openai_text = ""
        
        for model_name in unique_models:
            try:
                url = "https://api.openai.com/v1/chat/completions"
                headers = {
                    "Content-Type": "application/json",
                    "Authorization": f"Bearer {openai_key}"
                }
                messages = []
                if system_instruction:
                    messages.append({"role": "system", "content": system_instruction})
                messages.append({"role": "user", "content": contents})
                
                body = {
                    "model": model_name,
                    "messages": messages,
                    "temperature": 0.0,
                    "max_completion_tokens": 16384
                }
                if response_schema:
                    body["response_format"] = {
                        "type": "json_schema",
                        "json_schema": {
                            "name": "structured_response",
                            "schema": response_schema,
                            "strict": True
                        }
                    }
                elif response_mime_type == "application/json":
                    body["response_format"] = {"type": "json_object"}
                    
                req = urllib.request.Request(url, data=json.dumps(body).encode("utf-8"), headers=headers, method="POST")
                with urllib.request.urlopen(req, timeout=90) as response:
                    res_data = json.loads(response.read().decode("utf-8"))
                    openai_text = res_data["choices"][0]["message"]["content"]
                    openai_success = True
                    break # Break out of the loop on success
            except Exception as openai_err:
                st.warning(f"⚠️ OpenAI model {model_name} failed: {openai_err}. Trying next fallback...")
                continue
                
        if openai_success:
            return openai_text

    # 2. Try Gemini second
    if gemini_key:
        try:
            url = f"https://generativelanguage.googleapis.com/v1beta/models/{streamlit_gemini_model()}:generateContent?key={gemini_key}"
            headers = {"Content-Type": "application/json"}
            
            body = {
                "contents": [{"parts": [{"text": contents}]}],
                "generationConfig": {}
            }
            if response_schema:
                body["generationConfig"]["responseSchema"] = response_schema
                body["generationConfig"]["responseMimeType"] = "application/json"
            elif response_mime_type:
                body["generationConfig"]["responseMimeType"] = response_mime_type
                
            if system_instruction:
                body["systemInstruction"] = {"parts": [{"text": system_instruction}]}
                
            req = urllib.request.Request(url, data=json.dumps(body).encode("utf-8"), headers=headers, method="POST")
            with urllib.request.urlopen(req, timeout=90) as response:
                res_data = json.loads(response.read().decode("utf-8"))
                text = res_data["candidates"][0]["content"]["parts"][0]["text"]
                return text
        except Exception as gemini_err:
            st.warning(f"⚠️ Gemini request failed: {gemini_err}.")
            
    raise Exception("All configured models (OpenAI, Gemini) failed or no API keys are set.")

def save_application_status(job, status, application=None):
    if not get_api_base_url():
        st.error(API_SETUP_HINT)
        return

    if application and application.get("application_record_id"):
        response = api_request(
            "PATCH",
            f"/applications/{application['application_record_id']}",
            body={"status": status},
        )
    else:
        response = api_request(
            "POST",
            "/applications",
            body={
                "canonical_job_id": job["canonical_job_id"],
                "job_version_id": job["job_version_id"],
                "status": status,
                "submission_url": job.get("canonical_url"),
            },
        )
    if not isinstance(response, dict) or not response.get("ok"):
        raise RuntimeError("The application tracker did not confirm the status change.")
    st.success(f"Application tracker updated to {status}.")
    st.rerun()


@st.cache_data(ttl=15, show_spinner=False)
def _database_outage(api_url, database_url):
    def probe_direct():
        try:
            from psycopg2 import Error as DriverError
        except ImportError:
            DriverError = RuntimeError
        try:
            _open_read_only_connection().close()
        except DriverError as error:
            raise RuntimeError(str(error)) from error

    return database_outage(
        api_url,
        lambda path: api_request("GET", path, timeout=20),
        probe_direct,
        database_url,
    )


# Every panel reads the database, so an unusable database is reported once, before the first read,
# instead of by each panel.
database_problem = _database_outage(
    get_api_base_url(), (os.environ.get("DATABASE_URL") or "").strip()
)
if database_problem:
    st.sidebar.caption(f"Code version: `{code_version()}`")
    st.error(database_problem)
    st.stop()

# Fetch data
jobs_list = fetch_jobs_from_db()
rejected_jobs_audit = fetch_rejected_jobs_from_db()
try:
    awaiting_rematch = fetch_awaiting_rematch()
except Exception as exc:
    awaiting_rematch = {}
    st.error(f"The awaiting re-match mark is unavailable, so a stored result may be shown unmarked: {exc}")
try:
    waiting_counts = fetch_waiting_counts()
except Exception as exc:
    waiting_counts = {}
    st.error(f"The awaiting re-match counts are unavailable, so a count may include waiting jobs unmarked: {exc}")
try:
    closing_date_ids, closing_date_buckets = fetch_closing_date_passed()
except Exception as exc:
    closing_date_ids, closing_date_buckets = set(), {}
    st.error(f"The passed closing date mark is unavailable, so a job and a count may be shown unmarked: {exc}")

for job in jobs_list:
    eligibility, outcome, req_score, cov_score, evidence_completeness = derive_deterministic_recommendation(job)
    # A job that waits for a re-match keeps its stored result: the "still processing" placeholder must not hide it.
    if str(job.get("canonical_job_id")) in awaiting_rematch and job.get("recommendation_outcome"):
        eligibility, outcome = job.get("recommendation_eligibility"), job.get("recommendation_outcome")
        req_score, cov_score = job.get("recommendation_requirement_score"), job.get("recommendation_coverage_score")
        evidence_completeness = job.get("recommendation_evidence_completeness")
    job["decision_eligibility"] = eligibility
    job["decision_outcome"] = outcome
    job["decision_requirement_score"] = req_score
    job["decision_coverage_score"] = cov_score
    job["decision_evidence_completeness"] = evidence_completeness

# Title
st.title("Job Decision Engine — Application Command Centre")
st.caption("Discover, rank, prepare, and track grounded job applications.")
st.markdown("---")

# Sidebar - Filters & Stats
with st.sidebar.expander("Accessibility & Preferences", expanded=False):
    if "accessibility_settings" not in st.session_state:
        try:
            st.session_state["accessibility_settings"] = fetch_accessibility_settings()
        except Exception as e:
            st.warning(f"Unable to load accessibility settings: {e}")
            st.session_state["accessibility_settings"] = default_accessibility_settings()

    settings = st.session_state.get("accessibility_settings") or default_accessibility_settings()

    quiet_mode = st.toggle(
        "Quiet mode (reduce visual noise)",
        value=bool(settings.get("quiet_mode")),
        help="Keeps the UI predictable and reduces emphasis on bright accents.",
        key="acc_quiet_mode",
    )
    density = st.selectbox(
        "Density",
        options=["comfortable", "compact"],
        index=0 if settings.get("density") != "compact" else 1,
        help="Compact mode reduces padding and large visual blocks.",
        key="acc_density",
    )
    font_scale = st.slider(
        "Font scale",
        min_value=0.80,
        max_value=1.50,
        value=float(settings.get("font_scale") or 1.0),
        step=0.05,
        help="Changes the base font size (useful for readability and fatigue management).",
        key="acc_font_scale",
    )
    show_emojis = st.toggle(
        "Show emojis",
        value=bool(settings.get("show_emojis", True)),
        help="Turn off decorative emojis if they distract you.",
        key="acc_show_emojis",
    )
    high_contrast = st.toggle(
        "High contrast",
        value=bool(settings.get("high_contrast")),
        help="Uses higher contrast colors.",
        key="acc_high_contrast",
    )
    reduced_motion = st.toggle(
        "Reduced motion",
        value=bool(settings.get("reduced_motion")),
        help="Disables optional animations.",
        key="acc_reduced_motion",
    )

    patch = {}
    if quiet_mode != bool(settings.get("quiet_mode")):
        patch["quiet_mode"] = quiet_mode
    if density != settings.get("density"):
        patch["density"] = density
    if abs(float(font_scale) - float(settings.get("font_scale") or 1.0)) > 1e-6:
        patch["font_scale"] = float(font_scale)
    if show_emojis != bool(settings.get("show_emojis", True)):
        patch["show_emojis"] = show_emojis
    if high_contrast != bool(settings.get("high_contrast")):
        patch["high_contrast"] = high_contrast
    if reduced_motion != bool(settings.get("reduced_motion")):
        patch["reduced_motion"] = reduced_motion

    if patch:
        try:
            updated = update_accessibility_settings(patch)
            merged = dict(settings)
            merged.update(updated if isinstance(updated, dict) else {})
            st.session_state["accessibility_settings"] = merged
            st.success("Saved.")
            st.rerun()
        except Exception as e:
            st.error(f"Failed to save settings: {e}")

    st.markdown("---")

    if "preference_modes" not in st.session_state:
        try:
            st.session_state["preference_modes"] = fetch_preference_modes()
        except Exception as e:
            st.warning(f"Unable to load preference modes: {e}")
            st.session_state["preference_modes"] = []

    modes = st.session_state.get("preference_modes") or []
    mode_labels = []
    mode_key_by_label = {}
    active_label = None
    for m in modes:
        if not isinstance(m, dict):
            continue
        key = str(m.get("mode_key") or "").strip()
        name = str(m.get("display_name") or key).strip()
        if not key:
            continue
        label = f"{name} ({key})"
        if m.get("is_active") is True:
            label = f"{label} [active]"
            active_label = label
        mode_labels.append(label)
        mode_key_by_label[label] = key

    st.caption("Preference modes let you save multiple day modes (e.g. focus-heavy vs social-heavy days).")
    if mode_labels:
        chosen_label = st.selectbox(
            "Preference modes",
            options=mode_labels,
            index=mode_labels.index(active_label) if active_label in mode_labels else 0,
        )
        if st.button("Set active mode", key="pref_activate"):
            try:
                activate_preference_mode(mode_key_by_label[chosen_label])
                st.session_state["preference_modes"] = fetch_preference_modes()
                st.success("Updated active mode.")
                st.rerun()
            except Exception as e:
                st.error(f"Failed to activate mode: {e}")
        if st.button("Preview resolved policy before activation", key="pref_preview_existing"):
            selected_mode = next((m for m in modes if m.get("mode_key") == mode_key_by_label[chosen_label]), None)
            try:
                st.json(preview_preference_mode((selected_mode or {}).get("content") or {}))
            except Exception as e:
                st.error(f"Failed to preview resolved policy: {e}")
    else:
        st.info("No modes saved yet. Create one below.")

    with st.expander("Create a new preference mode", expanded=False):
        name = st.text_input("Display name", value="Focus day", key="pref_new_name")
        mode_key = st.text_input(
            "Mode key (lowercase, underscores)",
            value="focus_day",
            help="Example: focus_day, high_energy_day, interview_week",
            key="pref_new_key",
        )
        desc = st.text_area("Description (optional)", value="", key="pref_new_desc")
        allowed_work_modes = st.multiselect(
            "Allowed work modes",
            options=["REMOTE", "HYBRID", "ONSITE"],
            default=["REMOTE", "HYBRID"],
            key="pref_work_modes",
        )
        max_office_days = st.slider("Max office days/week", min_value=0, max_value=5, value=2, key="pref_office_days")
        max_travel = st.slider("Max travel (%)", min_value=0, max_value=100, value=10, key="pref_travel")
        authorized_regions = st.multiselect(
            "Authorized work regions",
            options=["SINGAPORE", "UNITED_STATES", "CANADA", "EUROPEAN_UNION", "UNITED_KINGDOM", "AUSTRALIA", "NEW_ZEALAND"],
            default=["SINGAPORE"],
            help="Explicit foreign work-location or authorization requirements outside this list are rejected when the policy toggle is enabled.",
            key="pref_authorized_regions",
        )
        hybrid_without_days = st.toggle(
            "Accept hybrid roles without an exact office-day count",
            value=True,
            help="Hybrid is accepted unless the posting explicitly requires the configured hard-fail office-day threshold.",
            key="pref_hybrid_without_days",
        )
        remote_without_territory = st.toggle(
            "Accept remote roles without a stated territory",
            value=True,
            help="Do not require manual verification when the posting does not state a foreign territory.",
            key="pref_remote_without_territory",
        )
        reject_foreign_territory = st.toggle(
            "Reject explicit foreign-only territories",
            value=True,
            help="Reject explicit US-only, EU-only, Australia-only, or similar work-location restrictions outside the configured regions.",
            key="pref_reject_foreign_territory",
        )
        unknown_work_auth = st.toggle(
            "Verify unstated work-authorisation jurisdiction",
            value=False,
            help="When off, only explicit foreign authorisation requirements block the job.",
            key="pref_unknown_work_auth",
        )

        content = {
            "schema_version": "2.2.0",
            "mode_key": mode_key,
            "hard_constraints": {
                "work_modes": allowed_work_modes,
                "max_office_days_per_week": int(max_office_days),
                "employment_types": ["FULL_TIME"],
                "max_travel_pct": int(max_travel),
                "on_call_allowed": True,
                "shift_work_allowed": True,
                "authorized_regions": authorized_regions,
                "hybrid_without_office_days_allowed": hybrid_without_days,
                "remote_without_territory_allowed": remote_without_territory,
                "reject_explicit_foreign_territory": reject_foreign_territory,
                "unknown_work_authorization_needs_verification": unknown_work_auth,
            },
            "soft_preferences": {},
            "unknown_handling": {
                "hard_constraint": "VERIFY",
                "soft_preference": "NEUTRAL_EXCLUDED_FROM_DENOMINATOR",
                "show_verification_questions": True,
            },
        }

        if st.button("Save mode", key="pref_save"):
            try:
                create_preference_mode(mode_key, name, desc or None, content)
                st.session_state["preference_modes"] = fetch_preference_modes()
                st.success("Mode saved.")
                st.rerun()
            except Exception as e:
                st.error(f"Failed to save mode: {e}")
        if st.button("Preview resolved policy", key="pref_preview_new"):
            try:
                st.json(preview_preference_mode(content))
            except Exception as e:
                st.error(f"Failed to preview resolved policy: {e}")

    st.markdown("---")

st.sidebar.header("🎯 Navigation & Filters")
api_base_url = get_api_base_url()
if api_base_url:
    st.sidebar.caption(f"🔌 Connected to Managed API (`{api_base_url}`)")
else:
    st.sidebar.caption("📦 PostgreSQL Direct Read Model (Live)")
st.sidebar.caption(f"Code version: `{code_version()}`")

# Unpaginated counts come only from the authoritative V5 workspace read model.
application_workspace_summary = {}
summary_error = None
try:
    application_workspace_summary = fetch_application_workspace_summary()
except Exception as exc:
    summary_error = str(exc)

if summary_error:
    st.sidebar.error(f"Application workspace summary is unavailable: {summary_error}")
    metric_values = {label: "Unavailable" for label in (
        "Top 10 Ready", "Apply Now", "Applied", "Technical Errors",
    )}
    closed_out_values = {label: "Unavailable" for _field, label in CLOSED_OUT_BUCKETS}
    processing_count = "Unavailable"
else:
    metric_values = {
        "Top 10 Ready": application_workspace_summary["top_ten_ready_count"],
        "Apply Now": application_workspace_summary["apply_now_count"],
        "Applied": application_workspace_summary["applied_count"],
        "Technical Errors": application_workspace_summary["technical_errors"],
    }
    # Rejected / Unmatched / Removed are separate counts; together they equal the
    # compatibility column rejected_unmatched_count.
    closed_out_values = {
        "Rejected": application_workspace_summary["rejected_count"],
        "Unmatched": application_workspace_summary["unmatched_count"],
        "Removed": application_workspace_summary["removed_count"],
    }
    processing_count = application_workspace_summary["processing_count"]

try:
    status_bucket_counts = fetch_status_bucket_counts()
except Exception as exc:
    status_bucket_counts = None
    st.sidebar.error(f"Status bucket counts are unavailable: {exc}")

try:
    top_ten_ready_jobs = fetch_top_ten_ready_jobs()
except Exception as exc:
    top_ten_ready_jobs = None
    st.error(f"Top 10 Ranked is unavailable: {exc}")

try:
    application_records = fetch_applications_from_read_model()
except Exception as exc:
    application_records = None
    st.error(f"Application tracker is unavailable: {exc}")

try:
    support_issues, support_issues_error = fetch_support_issues(), None
except Exception as exc:
    support_issues, support_issues_error = None, str(exc)

# Every count says how many of the counted jobs wait for a re-match and how many have a passed closing date.
applied_records = [record for record in application_records or () if record.get("application_status") == "APPLIED"]
metric_waiting = {
    "Top 10 Ready": waiting_among(top_ten_ready_jobs),
    "Apply Now": waiting_counts.get("APPLY_NOW_LIST", 0),
    "Applied": waiting_among(applied_records),
    "Technical Errors": waiting_among(support_issues),
}
metric_passed = {
    "Top 10 Ready": past_closing_date_among(top_ten_ready_jobs),
    "Apply Now": closing_date_buckets.get("APPLY_NOW", 0),
    "Applied": past_closing_date_among(applied_records),
    "Technical Errors": closing_date_buckets.get("TECHNICAL_ERROR", 0),
}
metric_values = {
    label: count_with_waiting(value, metric_waiting.get(label, 0)) for label, value in metric_values.items()
}
closed_out_values = {
    label: count_with_waiting(value, waiting_counts.get(label.upper(), 0))
    for label, value in closed_out_values.items()
}
closed_out_values = {
    label: count_past_closing_date(value, closing_date_buckets.get(label.upper(), 0))
    for label, value in closed_out_values.items()
}
processing_count = count_with_waiting(processing_count, waiting_counts.get("PROCESSING", 0))
processing_count = count_past_closing_date(processing_count, closing_date_buckets.get("PROCESSING", 0))

st.sidebar.subheader("Application workspace")
for metric_label, metric_value in metric_values.items():
    st.sidebar.metric(metric_label, count_past_closing_date(metric_value, metric_passed.get(metric_label, 0)))

st.sidebar.subheader("Passed the gates, not in Apply Now yet")
for (field, _label), (metric_label, metric_value) in zip(
    IN_BETWEEN_BUCKETS, bucket_metrics(status_bucket_counts, IN_BETWEEN_BUCKETS)
):
    bucket_key = field.removesuffix("_count").upper()
    st.sidebar.metric(
        metric_label,
        count_past_closing_date(
            count_with_waiting(metric_value, waiting_counts.get(bucket_key, 0)),
            closing_date_buckets.get(bucket_key, 0),
        ),
    )

st.sidebar.subheader("Closed out")
for metric_label, metric_value in closed_out_values.items():
    st.sidebar.metric(metric_label, metric_value)
render_status_help()

application_by_job = None
if application_records is not None:
    application_by_job = {
        (record["canonical_job_id"], record["job_version_id"]): record
        for record in application_records
    }


st.sidebar.markdown("---")
st.sidebar.subheader("📅 Automated Schedules")
st.sidebar.info("""
* **Daily ingestion**: Runs at **10:00 AM SGT** (02:00 UTC) via GitHub Actions.
* **Hourly processing**: Backlog and queue-worker workflows run hourly.
""")

st.sidebar.subheader("⚡ Pipeline Action Controls")

is_local = os.path.exists(".env.local")
github_token = os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_PAT")

# Button 1: Ingest & Process Pipeline (GitHub Actions or Local)
if st.sidebar.button("⚡ Run Job Discovery & Evaluation Pipeline", help="Runs the full pipeline: Ingest Gmail & ATS adapters, Normalize, Hard Gate, Semantic Lane Route, Budget, and AI Evaluate."):
    if not is_local and not github_token:
        st.sidebar.error("⚠️ GITHUB_TOKEN is missing in Streamlit secrets. Please configure it to trigger GitHub Action workflows from the cloud.")
    else:
        if github_token:
            with st.spinner("Triggering GitHub Actions ingest.yml workflow..."):
                try:
                    req = urllib.request.Request(
                        "https://api.github.com/repos/elenaokhonko-eng/Job-Decision-Engine/actions/workflows/ingest.yml/dispatches",
                        data=json.dumps({"ref": "main"}).encode("utf-8"),
                        headers={"Authorization": f"Bearer {github_token}", "Accept": "application/vnd.github.v3+json", "User-Agent": "StreamlitConsole"},
                        method="POST"
                    )
                    with urllib.request.urlopen(req) as resp:
                        if resp.status in (204, 200, 201):
                            st.success("🐙 Triggered GitHub Actions Job Discovery Ingestion (ingest.yml) workflow!")
                            st.balloons()
                except Exception as gh_err:
                    st.error(f"GitHub Trigger Error: {gh_err}")
        else:
            with st.spinner("Running full pipeline locally..."):
                try:
                    st.info("Step 1/4: Ingesting Gmail alerts...")
                    run_checked_command(["npx", "tsx", "scripts/ingest_gmail.ts"], "ingest_gmail")
                    
                    st.info("Step 2/4: Polling ATS & Job Board adapters...")
                    run_checked_command(["npx", "tsx", "scripts/run_adapters.ts"], "run_adapters")
                    
                    st.info("Step 3/4: Parsing email alerts & staging observations...")
                    run_checked_command(["npx", "tsx", "scripts/parse_emails.ts"], "parse_emails")

                    st.info("Step 4/4: Running Discovery Pipeline (Normalize, Gate, Route, Budget)...")
                    run_checked_command(["npx", "tsx", "scripts/process_pipeline.ts"], "process_pipeline")

                    st.info("Step 5/5: Running AI Evaluation Queue Processor...")
                    run_checked_command(["npx", "tsx", "scripts/evaluate_queue.ts"], "evaluate_queue")
                    st.success("✅ Full pipeline execution finished!")
                    st.balloons()
                except subprocess.CalledProcessError as cpe:
                    st.error(f"Execution failed at step with exit code {cpe.returncode}.")
                    if cpe.stdout:
                        st.code(cpe.stdout, language="text")
                    if cpe.stderr:
                        st.error(cpe.stderr)
                except Exception as e:
                    st.error(f"Execution Error: {e}")
        st.rerun()

st.sidebar.markdown("---")
st.sidebar.subheader("🔍 Filter Listings")
search_query = st.sidebar.text_input("Keyword Search", "")
lane_filter = st.sidebar.selectbox("Filter Target Lane", list(LANE_FILTER_OPTIONS))
status_filter = st.sidebar.selectbox(
    "Filter Pipeline Status",
    [
        "All Statuses",
        "RAW_STAGED",
        "PREQUALIFIED",
        "ROUTING_DEFERRED",
        "LANE_ROUTED",
        "QUEUED_FOR_AI",
        "EVALUATING",
        "AI_EVALUATED",
        "MATCHED",
        "UNMATCHED",
        "NEEDS_VERIFICATION",
        "PROCESSING_ERROR",
    ],
)
source_values = sorted({(j.get("source") or "UNKNOWN") for j in jobs_list})
board_filter = st.sidebar.selectbox("Filter Source", ["All Sources", *source_values])
track_values = sorted({(j.get("primary_lane") or "UNASSIGNED") for j in jobs_list})
track_filter = st.sidebar.selectbox("Filter Track", ["All Tracks", "Unassigned", *track_values])

# Apply filters
filtered_jobs = jobs_list
if lane_filter and lane_filter != "All Lanes":
    filtered_jobs = [j for j in filtered_jobs if j.get("primary_lane") == lane_filter]
if status_filter and status_filter != "All Statuses":
    filtered_jobs = [j for j in filtered_jobs if j.get("processing_state") == status_filter]
if search_query:
    filtered_jobs = [j for j in filtered_jobs if search_query.lower() in (j.get("title") or "").lower() or search_query.lower() in (j.get("company") or "").lower() or search_query.lower() in (j.get("description") or "").lower()]
if board_filter != "All Sources":
    filtered_jobs = [j for j in filtered_jobs if (j.get("source") or "UNKNOWN") == board_filter]
if track_filter != "All Tracks":
    if track_filter == "Unassigned":
        filtered_jobs = [j for j in filtered_jobs if not j.get("primary_lane") or j.get("primary_lane") == "UNASSIGNED"]
    else:
        filtered_jobs = [j for j in filtered_jobs if j.get("primary_lane") == track_filter]

# Main Dashboard Layout tabs
tab_dashboard, tab_applications, tab_add_job, tab_saved_jobs, tab_analytics, tab_cv = st.tabs([
    "Application command centre",
    "Application tracker",
    "Add job",
    "Saved jobs",
    "Company culture analytics",
    "CV customizer",
])

with tab_dashboard:
    st.header("Application command centre")
    st.caption("PRIORITY = strongest opportunity; REVIEW = apply after review; TRACK = more fit evidence needed; SKIP = completed negative decision.")
    st.markdown("## Top 10 — apply first")
    st.caption(f"Sorted by overall rank, highest first. {OVERALL_RANK_NOTE}")

    if top_ten_ready_jobs is None:
        st.error("Ranked opportunities could not be loaded from the current ranking read model.")
    elif not top_ten_ready_jobs:
        st.info("No jobs currently meet the current-context Top 10 ranking readiness requirements.")
    else:
        for rank_position, ranked_job in enumerate(top_ten_ready_jobs, start=1):
            title = ranked_job.get("title") or "Untitled role"
            company = ranked_job.get("company") or "Unknown company"
            job_key = (ranked_job.get("canonical_job_id"), ranked_job.get("job_version_id"))
            application_record = application_by_job.get(job_key) if application_by_job is not None else None
            ranked_job["decision_eligibility"] = ranked_job.get("recommendation_eligibility")
            ranked_job["decision_outcome"] = ranked_job.get("recommendation_outcome")
            with st.container(border=True):
                st.subheader(f"#{rank_position} {title}")
                st.caption(f"{company} · {ranked_job.get('location') or 'Location unknown'} · {ranked_job.get('primary_lane') or 'Lane unknown'}")
                salary_note = salary_disclosure_message(ranked_job)
                if salary_note:
                    st.caption(salary_note)
                score_columns = st.columns(4)
                score_columns[0].metric("Overall rank", format_score(ranked_job.get("overall_rank_score")))
                score_columns[1].metric("Ranking confidence", format_percent(ranked_job.get("ranking_confidence")))
                score_columns[2].metric("Requirement fit", format_score(ranked_job.get("requirement_fit_score")))
                score_columns[3].metric("Coverage", format_percent(ranked_job.get("requirement_coverage_score")))
                detail_columns = st.columns(4)
                detail_columns[0].metric("Evidence completeness", format_percent(ranked_job.get("evidence_completeness_score")))
                detail_columns[1].metric("Autonomy", format_signal(ranked_job.get("autonomy_score")))
                detail_columns[2].metric("Politics risk", format_signal(ranked_job.get("politics_risk_score")))
                detail_columns[3].metric("Sensory/workload risk", format_signal(ranked_job.get("sensory_workload_risk_score")))
                st.caption(
                    f"Stage 3 — base: {format_score(ranked_job.get('base_rank_score'))} · "
                    f"freshness: {format_score(ranked_job.get('freshness_score'))} · "
                    f"remote freedom: {format_score(ranked_job.get('remote_freedom_score'))} · "
                    f"employment verifiability: {format_score(ranked_job.get('employment_verifiability_score'))}"
                )
                st.caption(
                    f"Focus protection: {format_signal(ranked_job.get('focus_protection_score'))} · "
                    f"Building/research: {format_percent(ranked_job.get('building_ratio_score'))} · "
                    f"Interaction burden: {format_percent(ranked_job.get('interaction_burden_score'))} · "
                    f"Strategic value: {format_percent(ranked_job.get('strategic_value_score'))}"
                )
                if closing_date_mark(ranked_job):
                    st.warning(closing_date_mark(ranked_job))
                if awaiting_mark(ranked_job):
                    st.warning(awaiting_mark(ranked_job))
                st.caption(
                    f"Decision: {ranked_job.get('recommendation_outcome')} · "
                    f"{ranked_job.get('evaluation_summary') or 'No concise evaluation summary is available.'}"
                )
                action_columns = st.columns(3)
                posting_url = safe_http_url(ranked_job.get("canonical_url"))
                with action_columns[0]:
                    if posting_url:
                        st.link_button("Open application", posting_url, width="stretch")
                    else:
                        st.caption("Posting URL unavailable")
                with action_columns[1]:
                    if application_records is None:
                        st.button("Tracker unavailable", key=f"top_{rank_position}_tracker_unavailable", disabled=True)
                    elif application_record is None:
                        if st.button("Add to tracker", key=f"top_{rank_position}_to_apply", width="stretch"):
                            try:
                                save_application_status(ranked_job, "TO_APPLY")
                            except Exception as exc:
                                st.error(f"Could not update the application tracker: {exc}")
                    elif application_record.get("application_status") != "APPLIED":
                        if st.button("Mark applied", key=f"top_{rank_position}_applied", width="stretch"):
                            try:
                                save_application_status(ranked_job, "APPLIED", application_record)
                            except Exception as exc:
                                st.error(f"Could not update the application tracker: {exc}")
                    else:
                        st.success("Applied")
                with action_columns[2]:
                    current_status = application_record.get("application_status") if application_record else "Not tracked"
                    st.caption(f"Application: {current_status}")
                render_pipeline_review_action(api_request, ranked_job, f"top_{rank_position}")

    evidence_options = {}
    if top_ten_ready_jobs is not None:
        evidence_options = {
            f"#{index} {job.get('title') or 'Untitled role'} — {job.get('company') or 'Unknown company'}": job
            for index, job in enumerate(top_ten_ready_jobs, start=1)
        }
    if evidence_options:
        with st.expander("Why I fit — inspect requirement and profile evidence", expanded=False):
            selected_evidence_label = st.selectbox("Ranked job", list(evidence_options), key="top_ten_evidence_job")
            selected_evidence_job = evidence_options[selected_evidence_label]
            try:
                evidence_rows = fetch_job_profile_evidence(
                    selected_evidence_job["canonical_job_id"], selected_evidence_job["job_version_id"]
                )
                if evidence_rows:
                    st.dataframe(evidence_rows, hide_index=True, alt="Current job requirements matched to verified profile evidence")
                else:
                    st.info("No current requirement-to-profile evidence rows are available for this job.")
                coverage = fetch_profile_coverage(
                    selected_evidence_job["canonical_job_id"], selected_evidence_job["job_version_id"]
                )
                if coverage:
                    st.write({
                        "Active profile version": coverage.get("profile_version_number"),
                        "Profile facts": coverage.get("profile_fact_count"),
                        "Credentials": coverage.get("active_credential_count"),
                        "Engagements": coverage.get("engagement_count"),
                        "Skills": coverage.get("skill_count"),
                        "Technologies": coverage.get("technology_count"),
                        "Domains": coverage.get("domain_count"),
                        "Projects": coverage.get("project_count"),
                        "Achievements": coverage.get("achievement_count"),
                        "Publications": coverage.get("publication_count"),
                        "MUST matched": coverage.get("must_matched_count"),
                        "MUST missing": coverage.get("must_missing_count"),
                        "PREFERRED matched": coverage.get("preferred_matched_count"),
                        "PREFERRED missing": coverage.get("preferred_missing_count"),
                        "Exact evidence": coverage.get("exact_match_count"),
                        "Semantic evidence": coverage.get("semantic_match_count"),
                        "Professional evidence": coverage.get("professional_production_evidence_count"),
                        "Applied-project evidence": coverage.get("applied_project_evidence_count"),
                        "Course evidence": coverage.get("course_project_evidence_count"),
                    })
            except Exception as exc:
                st.error(f"Current profile evidence could not be loaded: {exc}")

    workspace_category = st.selectbox(
        "Opportunity category", list(CATEGORY_OPTIONS), index=DEFAULT_CATEGORY_INDEX,
        key="application_workspace_category",
    )
    verification_jobs = None
    if workspace_category == VERIFY_THEN_APPLY_CATEGORY:
        try:
            verification_jobs = fetch_verify_then_apply_jobs()
        except Exception as exc:
            st.error(f"Verification opportunities are unavailable from the canonical read model: {exc}")
    review_jobs = None
    if workspace_category == REVIEW_CATEGORY:
        try:
            review_jobs = fetch_review_jobs()
        except Exception as exc:
            st.error(f"Review decisions are unavailable from the canonical read model: {exc}")
    track_jobs = None
    if workspace_category == "Track":
        try:
            track_jobs = fetch_track_jobs()
        except Exception as exc:
            st.error(f"Track decisions are unavailable from the canonical read model: {exc}")
    category_counts = {
        "Top 10": application_workspace_summary.get("top_ten_ready_count"),
        "Apply Now": application_workspace_summary.get("apply_now_count"),
        VERIFY_THEN_APPLY_CATEGORY: len(verification_jobs) if verification_jobs is not None else None,
        REVIEW_CATEGORY: len(review_jobs) if review_jobs is not None else None,
        "Track": len(track_jobs) if track_jobs is not None else None,
        "Processing": application_workspace_summary.get("processing_count"),
        "Applied": application_workspace_summary.get("applied_count"),
        "Skip": application_workspace_summary.get("skip_count"),
        "Rejected": application_workspace_summary.get("rejected_count"),
        "Unmatched": application_workspace_summary.get("unmatched_count"),
        "Removed": application_workspace_summary.get("removed_count"),
        "All": application_workspace_summary.get("total_jobs"),
    }
    category_count = category_counts.get(workspace_category)
    if workspace_category == "Archive":
        try:
            category_count = fetch_archive_job_count()
        except Exception as exc:
            category_count = None
            st.error(f"Archive count is unavailable: {exc}")
    if workspace_category == "Top 10":
        category_waiting = waiting_among(top_ten_ready_jobs)
    elif workspace_category == VERIFY_THEN_APPLY_CATEGORY:
        category_waiting = waiting_among(verification_jobs)
    elif workspace_category == REVIEW_CATEGORY:
        category_waiting = waiting_among(review_jobs)
    elif workspace_category == "Track":
        category_waiting = waiting_among(track_jobs)
    elif workspace_category == "Applied":
        category_waiting = waiting_among(
            [record for record in application_records or () if record.get("application_status") != "INTENT"]
        )
    elif workspace_category == "All":
        category_waiting = waiting_among(jobs_list)
    else:
        category_key = "APPLY_NOW_LIST" if workspace_category == "Apply Now" else workspace_category.upper()
        category_waiting = waiting_counts.get(category_key, 0)
    category_label = count_with_waiting(
        category_count if category_count is not None else "unavailable", category_waiting
    )
    if workspace_category == "All":
        category_passed = sum(closing_date_buckets.values())
    elif workspace_category == "Applied":
        category_passed = past_closing_date_among(
            [record for record in application_records or () if record.get("application_status") != "INTENT"]
        )
    elif workspace_category == "Archive":
        category_passed = 0
    else:
        category_key = "APPLY_NOW" if workspace_category == "Apply Now" else workspace_category.upper()
        category_passed = closing_date_buckets.get(category_key, 0)
    category_label = count_past_closing_date(category_label, category_passed
    )
    st.subheader(f"{workspace_category} ({category_label})")
    if workspace_category == VERIFY_THEN_APPLY_CATEGORY:
        try:
            closing_date_hidden, closing_date_waiting = fetch_verify_hidden_by_closing_date_count()
        except Exception as exc:
            closing_date_hidden, closing_date_waiting = None, 0
            st.error(f"The count of verification jobs hidden by a passed closing date is unavailable: {exc}")
        if closing_date_hidden:
            st.caption(
                f"{count_with_waiting(closing_date_hidden, closing_date_waiting)} more job(s) are hidden because their closing date has passed "
                "(awaiting availability re-check)."
            )
    if workspace_category == REVIEW_CATEGORY:
        try:
            awaiting_recheck, hidden_waiting = fetch_review_awaiting_availability_count()
        except Exception as exc:
            awaiting_recheck, hidden_waiting = None, 0
            st.error(f"The count of Review jobs awaiting an availability re-check is unavailable: {exc}")
        if awaiting_recheck:
            st.caption(
                f"{count_with_waiting(awaiting_recheck, hidden_waiting)} more Review job(s) are hidden until their posting is confirmed open again "
                "(awaiting availability re-check)."
            )
    if workspace_category == "Track":
        try:
            track_awaiting_recheck, track_hidden_waiting = fetch_track_awaiting_availability_count()
        except Exception as exc:
            track_awaiting_recheck, track_hidden_waiting = None, 0
            st.error(f"The count of Track jobs awaiting an availability re-check is unavailable: {exc}")
        if track_awaiting_recheck:
            st.caption(
                f"{count_with_waiting(track_awaiting_recheck, track_hidden_waiting)} more Track job(s) are hidden until their posting is confirmed open again "
                "(awaiting availability re-check)."
            )
    page_size = PAGE_SIZE
    # One page control per category: Archive and Rejected are paged by their
    # read model (LIMIT/OFFSET) here; every other category is loaded whole and
    # paged by the "Page" control in the listing below.
    category_offset = 0
    if workspace_category in SERVER_PAGED_CATEGORIES:
        category_page = st.number_input(
            "Page", min_value=1, max_value=page_count(category_count, page_size), value=1, step=1,
            key=f"application_workspace_page_{workspace_category}",
        )
        category_offset = (int(category_page) - 1) * page_size
    archive_rows = []
    archive_operations_status = None

    try:
        if workspace_category == "Archive":
            category_rows = fetch_archive_jobs(page_size, category_offset)
            archive_operations_status = fetch_archive_operational_status()
        elif workspace_category == "Top 10":
            category_rows = fetch_top_ten_ready_jobs()
        elif workspace_category == "Apply Now":
            category_rows = fetch_apply_now_jobs()
        elif workspace_category == VERIFY_THEN_APPLY_CATEGORY:
            category_rows = verification_jobs
        elif workspace_category == REVIEW_CATEGORY:
            category_rows = review_jobs
        elif workspace_category == "Track":
            category_rows = track_jobs
        elif workspace_category == "Applied":
            category_rows = None if application_records is None else [
                record for record in application_records
                if record.get("application_status") in (
                    "APPLIED", "ASSESSMENT", "SUBMITTED", "FOLLOW_UP", "INTERVIEW",
                    "OFFER", "REJECTED", "WITHDRAWN"
                )
            ]
        elif workspace_category in CLOSED_OUT_CATEGORY_BUCKETS:
            category_rows = fetch_status_bucket_jobs(
                CLOSED_OUT_CATEGORY_BUCKETS[workspace_category], page_size, category_offset
            )
        elif workspace_category == "Processing":
            category_rows = [job for job in jobs_list if job.get("pipeline_display_category") == "PROCESSING_AUTOMATICALLY"]
        elif workspace_category == "Skip":
            category_rows = [job for job in jobs_list if job.get("decision_outcome") == "SKIP"]
        else:
            category_rows = jobs_list
    except Exception as exc:
        category_rows = None
        st.error(f"{workspace_category} read model is unavailable: {exc}")

    if category_rows is None:
        st.error("This category is unavailable because its authoritative read model could not be loaded.")
        filtered_jobs = []
        archive_rows = []
    elif workspace_category == "Archive":
        archive_rows = category_rows
        filtered_jobs = []
    else:
        if workspace_category in SELF_SOURCED_CATEGORIES:
            for category_job in category_rows:
                category_job["decision_eligibility"] = category_job.get("recommendation_eligibility")
                category_job["decision_outcome"] = category_job.get("recommendation_outcome")
            category_rows = filter_by_sidebar(
                category_rows,
                lane_filter=lane_filter,
                status_filter=status_filter,
                board_filter=board_filter,
                track_filter=track_filter,
                search_query=search_query,
            )
        elif workspace_category != "Applied" and workspace_category not in CLOSED_OUT_CATEGORY_BUCKETS:
            for category_job in category_rows:
                category_job["decision_eligibility"] = category_job.get("recommendation_eligibility")
                category_job["decision_outcome"] = category_job.get("recommendation_outcome")
            global_job_ids = {job.get("canonical_job_id") for job in filtered_jobs}
            category_rows = [job for job in category_rows if job.get("canonical_job_id") in global_job_ids]
        filtered_jobs = category_rows

    processing_jobs = [
        job for job in jobs_list
        if job.get("pipeline_display_category") == "PROCESSING_AUTOMATICALLY"
    ]
    st.markdown("---")
    with st.expander(f"⚙️ Processing automatically ({processing_count})", expanded=False):
        st.caption("These jobs are advancing or retrying automatically. No user action is required.")
        if processing_jobs:
            st.dataframe([
                {
                    "Title": job.get("title"),
                    "Company": job.get("company"),
                    "State": job.get("processing_state"),
                    "Reason": job.get("current_artifact_reason") or "Automatic pipeline work",
                    "Re-match": awaiting_mark(job),
                    "Closing date": closing_date_mark(job),
                }
                for job in processing_jobs[:100]
            ], width="stretch")
        else:
            st.info("No jobs are awaiting automatic pipeline work.")

    closed_out_summary = " · ".join(f"{label} {value}" for label, value in closed_out_values.items())
    with st.expander(f"🔴 Closed out — {closed_out_summary}", expanded=False):
        st.caption("Final outcomes, not retry queues.")
        st.markdown(
            "- **Rejected**: failed a hard workability gate (stored reason codes).\n"
            "- **Unmatched**: passed the gates, but no target lane fits the role or the posting "
            "requires a qualification your profile does not show.\n"
            "- **Removed**: you removed or dismissed the job; its record is kept.\n\n"
            "Choose Rejected, Unmatched or Removed under **Opportunity category** to browse each list."
        )

    support_job_count = support_issue_job_count(support_issues)
    support_count_label = count_past_closing_date(
        count_with_waiting(
            support_job_count if support_job_count is not None else "unavailable",
            metric_waiting["Technical Errors"],
        ),
        past_closing_date_among(support_issues),
    )
    with st.expander(f"🛠️ Technical errors requiring support ({support_count_label})", expanded=False):
        st.caption(
            "Operational failures, never career decisions. Each row offers the actions that can "
            "resolve its kind of error; every action is recorded."
        )
        if support_issues is None:
            st.error(f"Technical errors are unavailable from the read model: {support_issues_error}")
        else:
            render_support_issues(
                [{**issue, "closing_date_mark": closing_date_mark(issue)} for issue in support_issues],
                api_request,
                api_configured=bool(get_api_base_url()),
                waiting_mark=awaiting_mark,
            )

    # Interactive search filters inside the main tab
    search_col1, search_col2 = st.columns(2)
    with search_col1:
        search_title = st.text_input("🔍 Search Job Title", "", key="search_title_main")
    with search_col2:
        search_company = st.text_input("🏢 Search Company Name", "", key="search_company_main")

    if search_title:
        filtered_jobs = [j for j in filtered_jobs if search_title.lower() in (j.get("title") or "").lower()]
    if search_company:
        filtered_jobs = [j for j in filtered_jobs if search_company.lower() in (j.get("company") or "").lower()]

    col_left, col_right = st.columns([2, 3])

    with col_left:
        # Sort and split active vs rejected jobs
        def status_sort_key(j):
            outcome = j.get("decision_outcome") or "TRACK"
            eligibility = j.get("decision_eligibility") or "VERIFY"
            status = j.get("processing_state") or "UNKNOWN"

            outcome_rank = {"PRIORITY": 0, "REVIEW": 1, "TRACK": 2, "SKIP": 3}.get(outcome, 9)
            eligibility_rank = {"ELIGIBLE": 0, "VERIFY": 1, "INELIGIBLE": 2}.get(eligibility, 9)
            status_rank = {
                "AI_EVALUATED": 0,
                "QUEUED_FOR_AI": 1,
                "MATCHED": 2,
                "LANE_ROUTED": 3,
                "PREQUALIFIED": 4,
                "NEEDS_VERIFICATION": 5,
                "RAW_STAGED": 6,
                "ROUTING_DEFERRED": 7,
            }.get(status, 99)

            priority_score = as_number(j.get("priority_score"))
            priority_sort = -(priority_score if priority_score is not None else -1)
            rank_score = as_number(j.get("overall_rank_score"))
            rank_sort = -(rank_score if rank_score is not None else -1)
            rank_missing = 1 if rank_score is None else 0

            return (rank_missing, rank_sort, outcome_rank, eligibility_rank, status_rank, ranking_sort_key(j), priority_sort)

        if workspace_category in SELF_SOURCED_CATEGORIES:
            sorted_filtered_jobs = sorted(
                filtered_jobs,
                key=lambda job: (
                    ranking_sort_key(job),
                    -(as_number(job.get("recommendation_coverage_score")) or 0),
                    job.get("observed_at") or "",
                ),
            )
        else:
            sorted_filtered_jobs = sorted(filtered_jobs, key=status_sort_key)
        if workspace_category in SERVER_PAGED_CATEGORIES:
            # Already one page from the read model; its "Page" control is above.
            active_jobs = sorted_filtered_jobs
        else:
            listing_page = st.number_input(
                "Page",
                min_value=1,
                max_value=page_count(len(sorted_filtered_jobs), page_size),
                value=1,
                step=1,
                key=f"application_listing_page_{workspace_category}",
            )
            start_index = (int(listing_page) - 1) * page_size
            active_jobs = sorted_filtered_jobs[start_index:start_index + page_size]
        rejected_jobs = [] if workspace_category in (*CLOSED_OUT_CATEGORY_BUCKETS, VERIFY_THEN_APPLY_CATEGORY, REVIEW_CATEGORY, "Archive") else rejected_jobs_audit

        if workspace_category == "Archive":
            st.subheader("Archived jobs")
            if archive_operations_status:
                last_success = archive_operations_status.get("last_success_at")
                if last_success:
                    st.caption(f"Last successful archive run: {last_success}")
                else:
                    st.info("No successful archive run has been recorded yet.")
                unknown_age_count = archive_operations_status.get(
                    "latest_run_observed_age_publication_unknown_count"
                )
                if unknown_age_count is not None:
                    st.caption(f"Jobs with observed age and unknown publication date in the latest run: {unknown_age_count}")
            render_archive_hold_form(
                create_archive_hold,
                enabled=bool(get_api_base_url()),
            )
            render_archive_jobs(
                archive_rows,
                restore_archived_job,
                restore_enabled=bool(get_api_base_url()),
                waiting_mark=awaiting_mark,
            )
        else:
            st.subheader(f"{workspace_category} opportunities")
            if workspace_category == VERIFY_THEN_APPLY_CATEGORY:
                st.caption("Sorted by the stored adjusted match score (highest first, unscored last). These jobs have a current match and decision, but stay out of READY and document generation until the open workability question is resolved.")
            elif workspace_category == REVIEW_CATEGORY:
                st.caption("Every current REVIEW decision, sorted by the stored adjusted match score (highest first, unscored last). Each card says why the job is, or is not, also in Apply Now.")
            elif workspace_category in ("Apply Now", "Top 10"):
                st.caption(f"Sorted by overall rank, highest first. {OVERALL_RANK_NOTE} Ties: decision outcome, pipeline status, then the adjusted match score.")
            elif workspace_category in ("Track", "All", "Processing", "Skip"):
                st.caption("Grouped by decision and pipeline status, then the stored adjusted match score (highest first, unscored last).")
        if workspace_category == "Archive":
            pass
        elif not active_jobs and not rejected_jobs:
            st.info("No matching jobs in the current Postgres database.")
        else:
            # Render Active (Green & Orange) Jobs
            if active_jobs:
                st.write(f"Showing {count_with_waiting(len(active_jobs), waiting_among(active_jobs))} listings:")
                for idx, job in enumerate(active_jobs):
                    status = job.get("processing_state") or "UNKNOWN"
                    company = job.get("company") or "Unknown"
                    title = job.get("title") or "Job Title"

                    gate_status = job.get("gate_status") or "NEEDS_VERIFICATION"
                    outcome = job.get("decision_outcome") or "TRACK"
                    eligibility = job.get("decision_eligibility") or "VERIFY"

                    if gate_status == "HARD_REJECT":
                        badge_style = "⛔"
                    elif gate_status == "NEEDS_VERIFICATION":
                        badge_style = "🔎"
                    elif status == "AI_EVALUATED" and outcome == "PRIORITY":
                        badge_style = "⭐"
                    elif status == "AI_EVALUATED" and outcome == "REVIEW":
                        badge_style = "🟡"
                    else:
                        badge_style = "📌"
                    
                    past_date = f" · {CLOSING_DATE_MARK}" if closing_date_mark(job) else ""
                    with st.expander(f"{badge_style} {escape_markdown(title)} — {escape_markdown(company)} ({escape_markdown(status)}){past_date}"):
                        st.text(f"Decision: {outcome} ({eligibility}) | Gate: {gate_status}")
                        if closing_date_mark(job):
                            st.warning(closing_date_mark(job))
                        if awaiting_mark(job):
                            st.warning(awaiting_mark(job))
                        if workspace_category == REVIEW_CATEGORY:
                            st.text(apply_now_exclusion_summary(job))
                        verification_action = verification_action_applies(job, workspace_category)
                        if verification_action:
                            st.text(f"Open question: {verification_question_for_job(job)}")
                        render_employer_confirmation(
                            job,
                            api_request,
                            f"employer_confirmation_{job.get('job_version_id')}",
                            api_configured=bool(get_api_base_url()),
                        )
                        artifact_status = job.get("current_artifact_status") or "CURRENTNESS_UNKNOWN"
                        artifact_reason = job.get("current_artifact_reason")
                        blocked_count = job.get("blocked_task_count") or 0
                        if artifact_status != "CURRENT_OR_NOT_APPLICABLE":
                            st.warning(
                                f"Pipeline artifact status: `{artifact_status}`"
                                + (f" — {artifact_reason}" if artifact_reason else "")
                                + (f"; blocked tasks: {blocked_count}" if blocked_count else "")
                            )
                        st.markdown(f"**Source:** `{job.get('source') or 'UNKNOWN'}`")
                        st.markdown(f"**Lane:** `{job.get('primary_lane') or 'UNCLASSIFIED'}` | **Lane confidence:** `{job.get('lane_confidence') or 'None'}`")
                        st.markdown(f"**Location:** {job.get('location') or 'Unknown'} ({job.get('workplace_type') or 'UNKNOWN'}) | **Employment:** `{job.get('employment_type') or 'UNKNOWN'}`")
                        salary_note = salary_disclosure_message(job)
                        if salary_note:
                            st.caption(salary_note)

                        url = safe_http_url(job.get("canonical_url"))
                        if url:
                            st.markdown(f"**Verification Link:** [Go to Careers Portal]({url})")
                        else:
                            st.markdown("**Verification Link:** N/A")

                        coverage = job.get("deterministic_match_coverage")
                        adjusted_str = format_percent(job.get("ranking_score"), fraction=True)
                        overall_rank_text = (
                            f"**Overall rank:** `{format_score(job.get('overall_rank_score'))}` (list order) | "
                            if job.get("overall_rank_score") is not None
                            else ""
                        )
                        raw_str = format_score(job.get("raw_match_score"))
                        cov_str = format_percent(coverage)

                        evidence_pct = job.get("decision_evidence_completeness")
                        evidence_str = format_percent(evidence_pct, fraction=True, decimals=0)

                        st.markdown(f"{overall_rank_text}**Adjusted match:** `{adjusted_str}` | **Raw match:** `{raw_str}` (display only) | **Coverage:** `{cov_str}` | **Evidence completeness:** `{evidence_str}`")

                        ranking_flags = [
                            label for label in (degree_asked_for_label(job), low_confidence_label(job)) if label
                        ]
                        if ranking_flags:
                            st.markdown(" | ".join(f"**{flag}**" for flag in ranking_flags))
                        role_labels = role_signal_labels(job)
                        if role_labels:
                            st.markdown("**Role signals:** " + " | ".join(role_labels))

                        aut = job.get("nd_friendly_score")
                        pol = job.get("politics_stress_score")
                        env = job.get("sensory_overload_index")

                        aut_str = format_percent(aut, decimals=0)
                        pol_str = format_percent(pol, decimals=0)
                        env_str = format_percent(env, decimals=0)

                        st.markdown(f"**Workplace signals:** Autonomy {aut_str} | Politics {pol_str} | Sensory {env_str}")
                        career_track_label = format_career_track(
                            job.get("career_track"), job.get("career_track_level"), job.get("career_track_tags")
                        )
                        if career_track_label:
                            st.markdown(f"**Career track:** `{career_track_label}`")
                        if outcome == "TRACK":
                            trace_notes = job.get("deterministic_trace_notes")
                            if isinstance(trace_notes, list) and trace_notes:
                                st.info(f"Why this is TRACK: {'; '.join(str(note) for note in trace_notes)}")
                            else:
                                st.info("Worth tracking: current deterministic fit/evidence is not yet sufficient for Apply Now. No gate or recommendation thresholds are changed by ranking.")
                            st.caption("Revisit when stronger current requirement coverage or profile evidence is available.")
                        st.markdown(f"**LLM suggestion:** `{job.get('next_action') or 'N/A'}` (display only)")
                        
                        desc_text = job.get("description", "")
                        parsed_desc = None
                        if isinstance(desc_text, dict):
                            parsed_desc = desc_text
                            desc_text = parsed_desc.get("job_description", "")
                        elif isinstance(desc_text, str) and desc_text.strip().startswith("{"):
                            try:
                                parsed_desc = json.loads(desc_text)
                                desc_text = parsed_desc.get("job_description", "")
                            except Exception:
                                pass
                        st.text_area("Full Description Brief", desc_text or "", height=100, disabled=True, key=f"active_desc_{idx}")

                        if verification_action or is_document_generation_eligible(job):
                            if verification_action:
                                st.caption("Settle the open question with the employer before you send these documents.")
                            render_pipeline_review_action(api_request, job, f"active_{job.get('job_version_id')}")

                        if is_document_generation_eligible(job):
                            application_key = (job.get("canonical_job_id"), job.get("job_version_id"))
                            application_record = application_by_job.get(application_key) if application_by_job is not None else None
                            if application_records is None:
                                st.warning("Application tracker is unavailable; document generation remains available.")
                            elif application_record is None:
                                if st.button("Add to tracker", key=f"active_to_apply_{job.get('canonical_job_id')}"):
                                    try:
                                        save_application_status(job, "TO_APPLY")
                                    except Exception as exc:
                                        st.error(f"Could not update the application tracker: {exc}")
                            elif application_record.get("application_status") != "APPLIED":
                                if st.button("Mark applied", key=f"active_applied_{job.get('canonical_job_id')}"):
                                    try:
                                        save_application_status(job, "APPLIED", application_record)
                                    except Exception as exc:
                                        st.error(f"Could not update the application tracker: {exc}")
                        
                        if st.button("🗑️ Delete Listing", key=f"active_del_{job.get('canonical_job_id') or idx}"):
                            if delete_job_from_db(job.get("canonical_job_id")):
                                st.rerun()
            else:
                if rejected_jobs:
                    st.info(f"💡 No active matches found, but {len(rejected_jobs)} matching listings are in the Rejected/Discarded folder below.")
                else:
                    st.info("No active listings match the current filters.")

            # Render Rejected (Red) Jobs inside an expander
            if rejected_jobs:
                st.markdown("---")
                is_search_active = bool(search_title or search_company or search_query)
                rejected_label = count_with_waiting(len(rejected_jobs), waiting_among(rejected_jobs))
                with st.expander(f"🔴 View Rejected/Discarded Listings ({rejected_label} jobs)", expanded=is_search_active):
                    # Limit rendering of rejected popovers to top 50 to prevent severe browser lag
                    display_limit = 50
                    for idx, job in enumerate(rejected_jobs[:display_limit]):
                        company = job.get("company", "Unknown")
                        title = job.get("title", "Job Title")
                        
                        past_date = f" · {CLOSING_DATE_MARK}" if closing_date_mark(job) else ""
                        with st.popover(f"🔴 {title} — {company}{past_date}"):
                            if closing_date_mark(job):
                                st.warning(closing_date_mark(job))
                            st.markdown(f"**Source Board:** `{job.get('source')}`")
                            url = safe_http_url(job.get("canonical_url"))
                            if url:
                                st.markdown(f"**Verification Link:** [Go to Careers Portal]({url})")
                            else:
                                st.markdown("**Verification Link:** N/A")
                            st.markdown(f"**Status:** `{job.get('processing_state')}` | **Gate:** `{job.get('gate_status') or 'N/A'}`")
                            if awaiting_mark(job):
                                st.warning(awaiting_mark(job))
                            st.markdown(f"**Reason Codes:** {', '.join(job.get('rejection_codes') or []) or 'N/A'}")
                            st.markdown(f"**Evidence:** {'; '.join(job.get('gate_evidence_quotes') or []) or job.get('rejection_reason') or 'N/A'}")
                            st.markdown(
                                f"**Autonomy:** {format_signal(job.get('nd_friendly_score'))} | "
                                f"**Politics:** {format_signal(job.get('politics_stress_score'))} | "
                                f"**Sensory:** {format_signal(job.get('sensory_overload_index'))}"
                            )
                            
                            desc_text = job.get("description", "")
                            parsed_desc = None
                            if isinstance(desc_text, dict):
                                parsed_desc = desc_text
                                desc_text = parsed_desc.get("job_description", "")
                            elif isinstance(desc_text, str) and desc_text.strip().startswith("{"):
                                try:
                                    parsed_desc = json.loads(desc_text)
                                    desc_text = parsed_desc.get("job_description", "")
                                except Exception:
                                    pass
                            st.text_area("Full Description Brief", desc_text or "", height=100, disabled=True, key=f"rej_desc_{idx}")
                            
                            if job.get("processing_state") != "MANUALLY_REMOVED" and st.button("🗑️ Remove Listing", key=f"rej_del_{job.get('canonical_job_id') or idx}"):
                                if delete_job_from_db(job.get("canonical_job_id")):
                                    st.rerun()
                    if len(rejected_jobs) > display_limit:
                        st.caption(f"⚠️ Showing first {display_limit} rejected listings to maintain UI performance. Use the search inputs above to filter down further.")

    with col_right:
        st.subheader("Job review details")
        st.write(
            f"Select any job in {workspace_category} to review its decision, gate evidence, "
            "workability facts, readiness and, when present, the latest AI evaluation summary."
        )

        review_options = review_selector_options(
            sorted_filtered_jobs if workspace_category != "Archive" else []
        )
        job_to_show = None
        if review_options:
            selected_key = st.selectbox(
                f"Select a job to review ({len(review_options)} in {workspace_category})",
                list(review_options),
                format_func=lambda key: with_waiting_mark(
                    review_option_label(review_options[key]), awaiting_mark(review_options[key])
                )
                + (f" · {CLOSING_DATE_MARK}" if closing_date_mark(review_options[key]) else ""),
                key=f"review_job_selector_{workspace_category}",
            )
            job_to_show = review_options.get(selected_key)

        if job_to_show:
            st.markdown(
                f"#### Selected: **{escape_markdown(job_to_show.get('title') or 'Untitled role')}** "
                f"at *{escape_markdown(job_to_show.get('company') or 'Unknown company')}*"
            )
            if awaiting_mark(job_to_show):
                st.warning(awaiting_mark(job_to_show))
            if closing_date_mark(job_to_show):
                st.warning(closing_date_mark(job_to_show))
            url = safe_http_url(job_to_show.get("canonical_url"))
            if url:
                st.markdown(f"🔗 [View Posting]({url})")
            else:
                st.caption("Posting URL unavailable or invalid.")

            if job_to_show.get("version_mismatch"):
                st.warning("Stale evaluation detected: the canonical job/version changed since the last stored AI evaluation.")

            st.markdown("---")
            outcome = job_outcome(job_to_show) or "NO_DECISION"
            eligibility = job_eligibility(job_to_show) or "UNKNOWN"
            st.markdown(f"### Deterministic Decision: {escape_markdown(outcome)} ({escape_markdown(eligibility)})")
            st.text(
                f"Lane: {job_to_show.get('primary_lane') or 'UNCLASSIFIED'} | "
                f"Pipeline state: {job_to_show.get('processing_state') or 'UNKNOWN'} | "
                f"Artifacts: {job_to_show.get('current_artifact_status') or 'UNKNOWN'}"
            )
            if job_outcome(job_to_show) == "REVIEW":
                st.text(apply_now_exclusion_summary(job_to_show))

            coverage = job_to_show.get("deterministic_match_coverage")
            evidence_pct = job_to_show.get("decision_evidence_completeness")
            if evidence_pct is None:
                evidence_pct = job_to_show.get("recommendation_evidence_completeness")

            metric_a, metric_b, metric_c = st.columns(3)
            with metric_a:
                st.metric("Adjusted match", format_percent(job_to_show.get("ranking_score"), fraction=True))
                st.caption(f"Raw match (display only): {format_score(job_to_show.get('raw_match_score'))}")
            with metric_b:
                st.metric("Match Coverage", format_percent(coverage))
            with metric_c:
                st.metric("Evidence Completeness", format_percent(evidence_pct, fraction=True, decimals=0))

            st.markdown("#### Gate Evidence")
            st.text(f"Gate status: {job_to_show.get('gate_status') or 'N/A'}")
            st.text(f"Reason codes: {', '.join(string_list(job_to_show.get('rejection_codes'))) or 'None'}")
            evidence_quotes = string_list(job_to_show.get("gate_evidence_quotes"))
            if evidence_quotes:
                st.text("Evidence quotes:\n" + "\n".join(f"- {quote}" for quote in evidence_quotes))
            else:
                st.text("Evidence quotes: None")

            st.markdown("#### Readiness")
            st.text(f"Readiness status: {job_to_show.get('readiness_status') or 'not assessed'}")
            st.text(
                "Readiness reason codes: "
                + (", ".join(string_list(job_to_show.get("readiness_reason_codes"))) or "None")
            )
            open_checks = unresolved_readiness_checks(job_to_show)
            if open_checks:
                st.text("Checks needing verification:\n" + "\n".join(f"- {line}" for line in open_checks))
            render_employer_confirmation(
                job_to_show,
                api_request,
                f"detail_employer_confirmation_{job_to_show.get('job_version_id')}",
                api_configured=bool(get_api_base_url()),
            )

            if verification_action_applies(job_to_show, workspace_category):
                st.markdown("#### Verify, then apply")
                st.text(f"Open question: {verification_question_for_job(job_to_show)}")
                st.caption(
                    "Settle the open question with the employer before you send these documents. "
                    "Preparing documents does not record the answer or release the job to Apply Now."
                )
                render_pipeline_review_action(
                    api_request, job_to_show, f"detail_{job_to_show.get('job_version_id')}"
                )

            st.markdown("#### Workability Facts (latest AI evaluation)")
            if job_to_show.get("workability_facts"):
                st.json(normalize_workability_facts(job_to_show.get("workability_facts")))
            else:
                st.caption("No AI-evaluation workability facts are stored for this job version.")

            if any(
                job_to_show.get(field) is not None
                for field in ("nd_friendly_score", "politics_stress_score", "sensory_overload_index")
            ):
                st.markdown("#### Workplace Signals (from AI evaluation payload)")
                sig1, sig2, sig3 = st.columns(3)
                with sig1:
                    st.metric("Autonomy", format_percent(job_to_show.get("nd_friendly_score"), decimals=0))
                with sig2:
                    st.metric("Politics", format_percent(job_to_show.get("politics_stress_score"), decimals=0))
                with sig3:
                    st.metric("Sensory", format_percent(job_to_show.get("sensory_overload_index"), decimals=0))

            st.markdown("#### AI Evaluation (display-only)")
            if job_to_show.get("evaluation_summary"):
                st.text(job_to_show.get("evaluation_summary"))
                st.caption(
                    f"Provider: {escape_markdown(job_to_show.get('eval_provider') or 'N/A')} | "
                    f"Fallback: {job_to_show.get('eval_is_fallback')}"
                )
                st.caption(
                    f"LLM suggestion: {escape_markdown(job_to_show.get('next_action') or 'N/A')} | "
                    f"Strategic value: {escape_markdown(job_to_show.get('strategic_value') or 'N/A')}"
                )
            else:
                st.caption("No AI evaluation summary is stored for this job version.")
        elif workspace_category == "Archive":
            st.info("Archived jobs are reviewed and restored from the Archive listing.")
        else:
            st.info(f"No jobs in {workspace_category} match the current filters.")

with tab_add_job:
    render_manual_application_flow(api_request)
with tab_saved_jobs:
    render_saved_jobs_tab(api_request, api_configured=bool(get_api_base_url()))

with tab_applications:
    st.subheader("Application tracker")
    if application_records is None:
        st.error("Application tracker data is unavailable from the current workspace read model.")
    elif not application_records:
        st.info("No application records yet. Add a current Apply Now job to your tracker from the ranked list.")
    else:
        st.caption("Status changes are written through the managed API and recorded as append-only application events.")
        try:
            saved_lead_ids = fetch_lead_job_ids([record["canonical_job_id"] for record in application_records])
        except Exception as exc:
            saved_lead_ids = set()
            st.warning(f"Lead labels are unavailable: {exc}")
        tracker_rows = [
            {
                "Company": record.get("company"),
                "Role": record.get("title"),
                "Status": record.get("application_status"),
                "Recommendation": " · ".join(
                    part
                    for part in (record.get("recommendation_outcome"), awaiting_mark(record), closing_date_mark(record))
                    if part
                ),
                "Listing": LEAD_LABEL if str(record.get("canonical_job_id")) in saved_lead_ids else "",
                "Rank context": "Current job version" if record.get("is_current_job_version") else "Historical job version",
                "CV": record.get("cv_document_status") or "NOT_GENERATED",
                "Cover letter": record.get("cover_letter_document_status") or "NOT_GENERATED",
                "Last updated": record.get("updated_at"),
            }
            for record in application_records
        ]
        st.dataframe(tracker_rows, hide_index=True, alt="Current and historical application tracker records")
        tracker_labels = {
            with_waiting_mark(
                f"{record.get('company') or 'Unknown company'} — {record.get('title') or 'Untitled role'} ({record.get('application_status')})",
                awaiting_mark(record),
            ): record
            for record in application_records
        }
        selected_tracker_label = st.selectbox("Update application status", list(tracker_labels), key="application_tracker_record")
        selected_tracker_record = tracker_labels[selected_tracker_label]
        tracker_statuses = [
            "TO_APPLY", "APPLIED", "ASSESSMENT", "INTERVIEW", "OFFER",
            "REJECTED", "WITHDRAWN", "CLOSED", "INTENT", "READY_TO_APPLY",
            "SUBMITTED", "FOLLOW_UP",
        ]
        next_status = st.selectbox(
            "Status",
            tracker_statuses,
            index=tracker_statuses.index(selected_tracker_record["application_status"]),
            key=f"application_tracker_status_{selected_tracker_record['application_record_id']}",
        )
        if st.button("Save application status", key="save_application_tracker_status"):
            try:
                save_application_status({}, next_status, selected_tracker_record)
            except Exception as exc:
                st.error(f"Application status update failed: {exc}")
        st.markdown("#### Documents for this application")
        try:
            render_selected_documents(
                api_request, fetch_document_selection(selected_tracker_record["application_record_id"])
            )
        except Exception as exc:
            st.error(f"The documents chosen for this application are unavailable: {exc}")
        if get_api_base_url():
            try:
                event_response = api_request(
                    "GET",
                    f"/applications/{selected_tracker_record['application_record_id']}/events",
                    params={"limit": 50},
                )
                events = event_response.get("events") if isinstance(event_response, dict) else None
                if isinstance(events, list) and events:
                    st.dataframe(events, hide_index=True, alt="Application status-change event history")
            except Exception as exc:
                st.warning(f"Application history is temporarily unavailable: {exc}")

with tab_analytics:
    st.subheader("Company autonomy and culture analytics")
    st.write("Company culture scores are aggregated only from persisted, job-linked evaluation observations. Missing signals remain UNKNOWN.")

    try:
        analytics_data = fetch_company_analytics_from_db()
    except Exception as exc:
        analytics_data = None
        st.error(f"Company culture read model is unavailable: {exc}")

    if analytics_data is not None and analytics_data:
        try:
            company_coverage = fetch_company_culture_coverage()
            with st.container(horizontal=True):
                st.metric("Companies represented", company_coverage["companies_represented"])
                st.metric("Companies with jobs", company_coverage["companies_with_jobs"])
                st.metric("Culture observations present", company_coverage["companies_with_culture_observations"])
                st.metric("Medium/high confidence", company_coverage["companies_with_medium_high_confidence"])
        except Exception as exc:
            st.warning(f"Company coverage summary is unavailable: {exc}")
        display_rows = []
        chart_rows = []
        for row in analytics_data:
            display_rows.append({
                "Company": row.get("company_name"),
                "Jobs represented": row.get("company_job_count"),
                "Roles assessed": row.get("observation_count"),
                "Autonomy": format_signal(row.get("autonomy_score")),
                "Politics risk": format_signal(row.get("politics_risk_score")),
                "Sensory/workload risk": format_signal(row.get("sensory_workload_risk_score")),
                "Focus protection": format_signal(row.get("focus_protection_score")),
                "Evidence confidence": row.get("confidence_level") or "UNKNOWN",
                "Safety / compatibility assessment": (
                    "UNKNOWN" if row.get("confidence_level") in (None, "UNKNOWN", "LOW")
                    else "Evidence available — human review"
                ),
                "Last updated": row.get("last_updated"),
            })
            autonomy = as_number(row.get("autonomy_score"))
            politics = as_number(row.get("politics_risk_score"))
            if autonomy is not None or politics is not None:
                chart_rows.append({
                    "Company": row.get("company_name"),
                    "Autonomy": float(autonomy) if autonomy is not None else None,
                    "Politics risk": float(politics) if politics is not None else None,
                })

        st.dataframe(
            display_rows,
            hide_index=True,
            alt="Company culture estimates with role coverage, confidence, and last updated time",
        )
        company_options = {
            row["company_name"]: row
            for row in analytics_data
            if row.get("company_name") and row.get("workspace_company_id")
        }
        if company_options:
            selected_company_name = st.selectbox(
                "Inspect company-level evidence",
                list(company_options),
                key="company_culture_evidence_company",
            )
            try:
                observations = fetch_company_culture_evidence(
                    company_options[selected_company_name]["workspace_company_id"]
                )
                observation_rows = []
                for observation in observations:
                    evidence_map = observation.get("evidence_by_signal")
                    if isinstance(evidence_map, str):
                        evidence_map = json.loads(evidence_map)
                    if not isinstance(evidence_map, dict):
                        evidence_map = {}
                    def culture_quote(signal):
                        evidence = evidence_map.get(signal)
                        return evidence.get("quote") if isinstance(evidence, dict) else None
                    observation_rows.append({
                        "Role": observation.get("role_title"),
                        "Observed": observation.get("observed_at"),
                        "Autonomy evidence": culture_quote("AUTONOMY"),
                        "Politics evidence": culture_quote("POLITICS_RISK"),
                        "Sensory/workload evidence": culture_quote("SENSORY_WORKLOAD_RISK"),
                        "Focus evidence": culture_quote("FOCUS_PROTECTION"),
                        "Source": observation.get("source_type"),
                    })
                if observation_rows:
                    st.dataframe(
                        observation_rows,
                        hide_index=True,
                        alt="Job-description evidence supporting the selected company culture signals",
                    )
                else:
                    st.info("No job-level culture evidence is available for this company yet.")
            except Exception as exc:
                st.error(f"Company culture evidence could not be loaded: {exc}")
        if chart_rows:
            st.subheader("Observed autonomy and politics-risk scores")
            st.bar_chart(pd.DataFrame(chart_rows).set_index("Company"), alt="Observed company autonomy and politics-risk scores")
        else:
            st.info("Culture observations exist, but no numeric company signal is available yet.")
    elif analytics_data is not None:
        st.info("No company culture observations have been materialized yet. Unassessed companies remain UNKNOWN.")

    st.markdown("---")
    st.subheader("Source Health (Compliance-Aware)")
    st.caption("Counts are based on staged raw observations. Compliance metadata comes from source plugin manifests.")
    if get_api_base_url():
        try:
            resp = api_request("GET", "/api/v2/sources/health", timeout=30)
            sources = resp.get("sources") if isinstance(resp, dict) else None
            if isinstance(resp, dict) and resp.get("ok") and isinstance(sources, list) and sources:
                sdf = pd.DataFrame(sources)
                st.dataframe(sdf, width="stretch")
            elif isinstance(resp, dict) and resp.get("ok") and isinstance(sources, list) and not sources:
                st.info("No source plugin rows found yet. Run `npm run sources:sync` and ingest at least one source.")
            else:
                st.warning(f"Source health endpoint returned an unexpected payload: {resp}")
        except Exception as e:
            st.error(f"Failed to fetch source health from API: {e}")
    else:
        st.info("Source plugin health analytics are available when connected to the backend API.")

with tab_cv:
    st.subheader("📄 Canonical Documents")
    st.write("Generate CV and cover letter from canonical job/version records and the active PostgreSQL evidence ledger.")

    profile_source = "PostgreSQL active profile (document generator)"
    profile_data = None
    if os.environ.get("MASTER_PROFILE_JSON"):
        try:
            profile_data = json.loads(os.environ["MASTER_PROFILE_JSON"])
            profile_source = "MASTER_PROFILE_JSON"
        except Exception as e:
            st.error(f"Invalid MASTER_PROFILE_JSON: {e}")
    elif os.path.exists("master_profile.json"):
        try:
            with open("master_profile.json", "r", encoding="utf-8") as f:
                profile_data = json.load(f)
            profile_source = "master_profile.json"
        except Exception as e:
            st.error(f"Failed to parse master_profile.json: {e}")
    else:
        st.info("Documents use the active PostgreSQL profile and match run; a local MASTER_PROFILE_JSON file is not required.")

    if profile_data:
        facts = profile_data.get("profile_facts") or profile_data.get("facts") or []
        fact_ids = [f.get("id") for f in facts if isinstance(f, dict) and f.get("id")]
        st.caption(f"Evidence source: {profile_source} | facts loaded: {len(fact_ids)}")
        if len(fact_ids) == 0:
            st.warning("The optional local profile ledger has no IDs; the document generator will use the active database profile.")

    include_track_jobs = st.checkbox(
        "Include TRACK jobs",
        value=False,
        help="Add current TRACK opportunities to document generation choices.",
        key="include_track_documents",
    )
    eligible_jobs = [
        job
        for job in jobs_list
        if is_document_generation_eligible(job, include_track=include_track_jobs)
    ]
    try:
        ranked_application_jobs = fetch_apply_now_jobs()
        rank_by_job_version = {
            (job["canonical_job_id"], job["job_version_id"]): as_number(job.get("overall_rank_score"))
            for job in ranked_application_jobs
        }
    except Exception as exc:
        ranked_application_jobs = None
        rank_by_job_version = {}
        st.warning(f"Final ranking data is unavailable for CV selection: {exc}")
    top_ten_positions = {
        (job["canonical_job_id"], job["job_version_id"]): position
        for position, job in enumerate(top_ten_ready_jobs or [], start=1)
    } if top_ten_ready_jobs is not None else {}
    def document_job_sort_key(job):
        job_version = (job.get("canonical_job_id"), job.get("job_version_id"))
        final_rank = rank_by_job_version.get(job_version)
        return (
            0 if job_version in top_ten_positions else 1,
            0 if job.get("decision_outcome") == "PRIORITY" else 1,
            top_ten_positions.get(job_version, 999),
            -(final_rank if final_rank is not None else -1),
        )

    eligible_jobs.sort(key=document_job_sort_key)

    if not eligible_jobs:
        st.info("No canonical shortlist jobs with version IDs are currently available.")
    else:
        def _job_label(j):
            past_date = f" · {CLOSING_DATE_MARK}" if closing_date_mark(j) else ""
            return with_waiting_mark(
                f"{j.get('company')} - {j.get('title')} [{j.get('processing_state')}] ({str(j.get('job_version_id'))[:8]}){past_date}",
                awaiting_mark(j),
            )

        options = {_job_label(j): j for j in eligible_jobs}
        selected_label = st.selectbox("Select canonical job/version", list(options.keys()))
        selected_job = options[selected_label]

        st.markdown(f"**Canonical Job ID:** {selected_job.get('canonical_job_id')}")
        st.markdown(f"**Job Version ID:** {selected_job.get('job_version_id')}")
        st.markdown(f"**Company:** {selected_job.get('company')} | **Role:** {selected_job.get('title')}")
        if closing_date_mark(selected_job):
            st.warning(closing_date_mark(selected_job))
        if awaiting_mark(selected_job):
            st.warning(awaiting_mark(selected_job))
        url = safe_http_url(selected_job.get("canonical_url"))
        if url:
            st.markdown(f"🔗 [View Posting]({url})")

        with st.expander("Preview job description"):
            description = selected_job.get("description") or ""
            if isinstance(description, dict):
                st.json(description)
            else:
                st.text_area("Description", str(description), height=220, disabled=True)

        render_pipeline_review_action(api_request, selected_job, f"selected_{selected_job['job_version_id']}")

# Footer section
st.markdown("---")
st.markdown("<p class='disclaimer'>Job Decision Engine V5 • Recommendations and documents remain human-reviewed</p>", unsafe_allow_html=True)
