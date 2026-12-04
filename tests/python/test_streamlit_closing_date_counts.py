"""Run the real dashboard and check which rows each passed closing date mark comes from.

The database driver is replaced by canned rows; ``streamlit_app.py`` runs unchanged. The rows differ on purpose
wherever two sets are only named alike (the summary's Processing and the PROCESSING bucket, the Apply Now list and the
APPLY_NOW bucket, and so on), so a mark taken from the wrong set shows a different number.
"""

import sys
import types
from pathlib import Path

import pytest
from streamlit.testing.v1 import AppTest

PROJECT_ROOT = Path(__file__).resolve().parents[2]
WORKSPACE_ID = "workspace-1"
USER_ID = "user-1"
USER_KEY = "test-user"
PASSED_IDS_QUERY_TEXT = "SELECT canonical_job_id::text AS canonical_job_id\n    FROM v_job_availability_current"
MARK = "Closing date passed"
CARD_MARK = f"{MARK}, not re-checked as open since (stored outcome)"
LATER = "2099-01-01T00:00:00Z"

PASSED = {
    "apply-1",
    "apply-2",
    "proc-1",
    "proc-2",
    "proc-3",
    "skip-1",
    "skip-2",
    "error-1",
    "applied-1",
    "interview-1",
    "intent-1",
    "to-apply-1",
    "other-1",
    "track-hidden",
    "review-hidden",
    "rejected-1",
    "removed-1",
}

# v_job_status_buckets_scoped: one bucket per job.
BUCKETS = {
    "APPLY_NOW": ["apply-3"],
    "REVIEW_AWAITING_AI": ["review-hidden"],
    "TRACK": ["track-hidden"],
    "PROCESSING": ["other-1"],
    "SKIP": ["skip-1", "skip-3"],
    "TECHNICAL_ERROR": ["skip-2", "error-1", "error-2"],
    "REJECTED": ["rejected-1", "rejected-2"],
    "UNMATCHED": ["unmatched-1"],
    "REMOVED": ["removed-1"],
}
TOTAL_JOBS = sum(len(ids) for ids in BUCKETS.values())
BUCKET_PASSED = sum(len(PASSED.intersection(ids)) for ids in BUCKETS.values())

SUMMARY = {
    "workspace_id": WORKSPACE_ID,
    "user_id": USER_ID,
    "user_key": USER_KEY,
    "total_jobs": TOTAL_JOBS,
    "apply_now_count": 3,
    "track_count": 1,
    "processing_count": 4,
    "rejected_unmatched_count": 4,
    "applied_count": 2,
    "technical_errors": 4,
    "skip_count": 3,
    "top_ten_ready_count": 2,
    "rejected_count": 2,
    "unmatched_count": 1,
    "removed_count": 1,
}


def _job(job_id, **fields):
    return {
        "workspace_id": WORKSPACE_ID,
        "canonical_job_id": job_id,
        "job_version_id": f"version-{job_id}",
        "title": f"Fixture role {job_id}",
        "company": "Fixture company",
    } | fields


def _shortlist_job(job_id, category, **fields):
    return (
        _job(
            job_id,
            canonical_url="https://example.test/posting",
            source="FIXTURE",
            location="Fixture location",
            workplace_type="REMOTE",
            processing_state="MATCHED",
            gate_status="PASS",
            requires_user_action=False,
            pipeline_display_category=category,
            observed_at=LATER,
            technical_error_count=0,
            recommendation_outcome=None,
        )
        | fields
    )


SHORTLIST = [
    *(
        _shortlist_job(
            f"proc-{n}", "PROCESSING_AUTOMATICALLY", processing_state="LANE_ROUTED"
        )
        for n in (1, 2, 3, 4)
    ),
    _shortlist_job(
        "skip-1",
        "COMPLETED",
        recommendation_outcome="SKIP",
        recommendation_eligibility="ELIGIBLE",
    ),
    # Counted as Skip by its stored outcome although the dashboard shows a placeholder for it.
    _shortlist_job(
        "skip-2",
        "TECHNICAL_ERROR",
        recommendation_outcome="SKIP",
        technical_error_count=2,
    ),
    _shortlist_job(
        "skip-3",
        "COMPLETED",
        recommendation_outcome="SKIP",
        recommendation_eligibility="ELIGIBLE",
    ),
    _shortlist_job("error-1", "TECHNICAL_ERROR", processing_state="PROCESSING_ERROR"),
    _shortlist_job("error-2", "TECHNICAL_ERROR", technical_error_count=1),
    # The Apply Now jobs: a category lists only jobs the shortlist also holds.
    *(
        _shortlist_job(
            f"apply-{n}",
            "COMPLETED",
            recommendation_outcome="REVIEW",
            recommendation_eligibility="ELIGIBLE",
        )
        for n in (1, 2, 3)
    ),
]

_READY = {
    "readiness_status": "READY",
    "readiness_fingerprint": "a" * 64,
    "readiness_expires_at": LATER,
    "readiness_reason_codes": [],
    "availability_status": "OPEN",
    "availability_recheck_at": LATER,
    "gate_status": "PASS",
    "recommendation_eligibility": "ELIGIBLE",
    "recommendation_outcome": "REVIEW",
    "policy_recheck_required": False,
    "overall_rank_score": 0.5,
    "ranking_confidence": 0.5,
}

APPLY_NOW = [
    _job(
        job_id,
        current_artifact_status="CURRENT_OR_NOT_APPLICABLE",
        processing_state="AI_EVALUATED",
        **_READY,
    )
    for job_id in ("apply-1", "apply-2", "apply-3")
]

TOP_TEN = [
    _job(
        job_id,
        profile_version_id="profile-1",
        match_run_id="match-1",
        deterministic_decision_id="decision-1",
        ai_evaluation_id=None,
        ranking_policy_version=1,
        ranking_context_fingerprint="context-1",
        ranking_position=position,
        is_top_ten_ready=True,
        primary_lane="CORE_AI_DATA",
        **_READY,
    )
    for position, job_id in enumerate(("apply-1", "apply-3"), start=1)
]

APPLICATIONS = [
    _job(
        job_id,
        user_id=USER_ID,
        application_record_id=f"record-{job_id}",
        application_status=status,
        recommendation_outcome="REVIEW",
        cv_document_status="NOT_GENERATED",
        cover_letter_document_status="NOT_GENERATED",
    )
    for job_id, status in (
        ("applied-1", "APPLIED"),
        ("interview-1", "INTERVIEW"),
        ("intent-1", "INTENT"),
        ("to-apply-1", "TO_APPLY"),
    )
]

SUPPORT_ISSUES = [
    _job(
        job_id,
        processing_state="PROCESSING_ERROR",
        issue_class="PROCESSING_ERROR",
        issue_detail="Fixture failure",
        repair_action=None,
        task_ids=[],
        task_types=[],
        retryable=False,
        fetchable_source=False,
        available_actions=["DISMISS"],
        detected_at=LATER,
        canonical_url=None,
        source="FIXTURE",
        recommendation_outcome=None,
    )
    for job_id in ("error-1", "error-2")
]

REJECTED = [
    _job(job_id, id=job_id, source="FIXTURE") for job_id in ("rejected-1", "rejected-2")
]


class _Cursor:
    def __init__(self, log, fail):
        self._log, self._fail, self._rows = log, fail, []

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def execute(self, query, params=None):
        query = "\n".join(query.splitlines())
        self._log.append(query)
        if self._fail and self._fail in query:
            raise RuntimeError("fixture read failure")
        self._rows = _rows_for(query, params)

    def fetchone(self):
        return self._rows[0] if self._rows else None

    def fetchall(self):
        return [dict(row) if isinstance(row, dict) else row for row in self._rows]


def _rows_for(query, params):
    if "FROM workspaces w" in query:
        return [(WORKSPACE_ID,)]
    if "SELECT u.id" in query:
        return [(USER_ID,)]
    if "GROUP BY status_bucket" in query:
        passed_ids = set(params[0])
        return [
            {
                "status_bucket": bucket,
                "job_count": len(ids),
                "passed_count": len(passed_ids.intersection(ids)),
            }
            for bucket, ids in BUCKETS.items()
        ]
    if PASSED_IDS_QUERY_TEXT in query:
        return [{"canonical_job_id": job_id} for job_id in sorted(PASSED)]
    if "FROM v_application_workspace_summary_scoped" in query:
        return [SUMMARY]
    if "ORDER BY s.observed_at" in query:
        return SHORTLIST
    if "FROM v_top_ten_ready_jobs_stage3_scoped AS jobs" in query:
        return TOP_TEN
    # The Review query also names the Apply Now view, inside an EXISTS.
    if "FROM v_apply_now_jobs_stage3_scoped AS jobs" in query:
        return APPLY_NOW
    if "FROM v_application_workspace_scoped" in query:
        return APPLICATIONS
    if "FROM v_job_support_issues_scoped" in query:
        return SUPPORT_ISSUES
    if "FROM v_rejected_jobs_audit_scoped a" in query:
        return REJECTED
    if "AS awaiting_count" in query:
        return [{"awaiting_count": 1}]
    return []


class _Connection:
    def __init__(self, log, fail):
        self._log, self._fail = log, fail

    def set_session(self, **_options):
        return None

    def cursor(self, **_options):
        return _Cursor(self._log, self._fail)

    def close(self):
        return None


def _run_app(monkeypatch, *, fail=None):
    log: list[str] = []
    # A stand-in driver: the test environment installs no database driver and opens no connection.
    driver = types.ModuleType("psycopg2")
    driver.extras = types.ModuleType("psycopg2.extras")
    driver.extras.RealDictCursor = object
    driver.Error = RuntimeError
    driver.connect = lambda *_args, **_kwargs: _Connection(log, fail)
    monkeypatch.setitem(sys.modules, "psycopg2", driver)
    monkeypatch.setitem(sys.modules, "psycopg2.extras", driver.extras)
    monkeypatch.setenv("JDEC_RUNTIME_MODE", "local")
    monkeypatch.setenv("JDEC_API_BASE_URL", "")
    monkeypatch.setenv("API_BASE_URL", "")
    monkeypatch.setenv("DATABASE_URL", "postgresql://test:password@localhost/testdb")
    monkeypatch.setenv("WORKSPACE_KEY", "test-workspace")
    monkeypatch.setenv("WORKSPACE_USER_KEY", USER_KEY)
    app = AppTest.from_file(str(PROJECT_ROOT / "streamlit_app.py")).run(timeout=30)
    assert not app.exception, [(error.type, error.message) for error in app.exception]
    return app, log


def _choose(app, category):
    app.selectbox(key="application_workspace_category").set_value(category).run(
        timeout=30
    )
    assert not app.exception, [(error.type, error.message) for error in app.exception]
    return app


def _header(app, category):
    found = [
        item.value for item in app.subheader if item.value.startswith(f"{category} (")
    ]
    assert len(found) == 1, found
    return found[0]


def _sidebar(app):
    return {metric.label: metric.value for metric in app.sidebar.metric}


def _expander(app, text):
    found = [item for item in app.expander if text in item.label]
    assert found, [item.label for item in app.expander]
    return found[0]


def _past(count, passed):
    return f"{count} ({passed} past closing date)"


def test_each_sidebar_count_is_marked_from_the_rows_it_counts(monkeypatch):
    app, _log = _run_app(monkeypatch)

    assert _sidebar(app) == {
        "Top 10 Ready": _past(2, 1),
        "Apply Now": _past(3, 2),
        "Applied": _past(2, 2),
        # Errors, not jobs: two of one passed job and one of another.
        "Technical Errors": _past(4, 3),
        "Review (awaiting AI)": _past(1, 1),
        "Review (evaluated, not ready)": "0",
        "Track (below review threshold)": _past(1, 1),
        "Needs verification": "0",
        "Skip (decided not to apply)": _past(2, 1),
        "Processing": _past(1, 1),
        "Rejected": _past(2, 1),
        "Unmatched": "1",
        "Removed": _past(1, 1),
    }


@pytest.mark.parametrize(
    ("category", "expected"),
    [
        ("Top 10", _past(2, 1)),
        ("Apply Now", _past(3, 2)),
        # These lists leave passed-date jobs out, so their counts carry no mark.
        ("Verify, then apply", "0"),
        ("Review", "0"),
        ("Track", "0"),
        # The summary's Processing, not the PROCESSING bucket.
        ("Processing", _past(4, 3)),
        ("Applied", _past(2, 2)),
        ("Skip", _past(3, 2)),
        ("Rejected", _past(2, 1)),
        ("Unmatched", "1"),
        ("Removed", _past(1, 1)),
        ("All", _past(TOTAL_JOBS, BUCKET_PASSED)),
    ],
)
def test_each_category_header_is_marked_from_the_rows_it_counts(
    monkeypatch, category, expected
):
    app, _log = _run_app(monkeypatch)

    assert _header(_choose(app, category), category) == f"{category} ({expected})"


def test_the_expanders_mark_their_counts_from_their_own_rows(monkeypatch):
    app, _log = _run_app(monkeypatch)

    assert (
        _expander(app, "Processing automatically").label
        == f"⚙️ Processing automatically ({_past(4, 3)})"
    )
    assert _expander(app, "Closed out").label == (
        f"🔴 Closed out — Rejected {_past(2, 1)} · Unmatched 1 · Removed {_past(1, 1)}"
    )
    errors = _expander(app, "Technical errors requiring support")
    assert errors.label == f"🛠️ Technical errors requiring support ({_past(2, 1)})"
    assert _expander(app, "View Rejected/Discarded Listings").label == (
        f"🔴 View Rejected/Discarded Listings ({_past(2, 1)} jobs)"
    )


def test_a_passed_job_is_marked_on_its_cards_and_rows(monkeypatch):
    app, _log = _run_app(monkeypatch)

    errors = _expander(app, "Technical errors requiring support")
    assert [warning.value for warning in errors.warning] == [CARD_MARK]

    def card(number):
        # Card titles are markdown-escaped.
        return _expander(app, f"Fixture role apply{chr(92)}-{number}")

    assert not card(3).label.endswith(f" · {MARK}")
    assert CARD_MARK not in [warning.value for warning in card(3).warning]
    for number in (1, 2):
        assert card(number).label.endswith(f" · {MARK}")
        assert CARD_MARK in [warning.value for warning in card(number).warning]
    processing = next(
        frame.value for frame in app.dataframe if "Closing date" in frame.value.columns
    )
    assert list(processing["Closing date"]) == [CARD_MARK, CARD_MARK, CARD_MARK, ""]
    tracker = next(
        frame.value for frame in app.dataframe if "Rank context" in frame.value.columns
    )
    assert all(CARD_MARK in value for value in tracker["Recommendation"])


def test_the_status_buckets_are_read_once_per_run(monkeypatch):
    _app, log = _run_app(monkeypatch)

    assert sum("v_job_status_buckets_scoped" in query for query in log) == 1
    assert not any("v_job_status_bucket_counts_scoped" in query for query in log)


def test_counts_stay_unmarked_with_an_error_when_the_passed_dates_cannot_be_read(
    monkeypatch,
):
    app, _log = _run_app(monkeypatch, fail=PASSED_IDS_QUERY_TEXT)

    assert any(
        "passed closing date mark is unavailable" in item.value for item in app.error
    )
    assert _sidebar(app)["Apply Now"] == "3"
    assert _sidebar(app)["Processing"] == "1"
    assert _header(app, "Apply Now") == "Apply Now (3)"
