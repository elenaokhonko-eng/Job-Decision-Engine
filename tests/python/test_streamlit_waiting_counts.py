"""Run the real dashboard and check which rows each awaiting re-match count comes from.

The canned rows are those of the passed closing date tests. A second set of jobs waits, chosen so that two sets only
named alike (the summary's Processing and the PROCESSING bucket, the Apply Now list and the APPLY_NOW bucket, and so
on) hold different numbers of waiting jobs, so a mark taken from the wrong set shows a different number.
"""

import pytest

import test_streamlit_closing_date_counts as base

WAITING = {
    "apply-1",
    "apply-2",
    "proc-1",
    "proc-2",
    "skip-1",
    "skip-2",
    "error-1",
    "applied-1",
    "interview-1",
    "intent-1",
    "other-1",
    "rejected-1",
    "removed-1",
    "archived-1",
}
WAITING_IDS_TEXT = "SELECT canonical_job_id::text AS canonical_job_id, waiting_since"
ARCHIVED = ["archived-1", "archived-2", "archived-3"]
BUCKET_WAITING = sum(len(WAITING.intersection(ids)) for ids in base.BUCKETS.values())


@pytest.fixture(autouse=True)
def waiting_rows(monkeypatch):
    """Add the waiting jobs to the canned database; no job has a passed closing date."""
    plain_rows = base._rows_for

    def rows_for(query, params):
        if WAITING_IDS_TEXT in query:
            return [
                {"canonical_job_id": job_id, "waiting_since": base.LATER}
                for job_id in sorted(WAITING)
            ]
        if "GROUP BY status_bucket" in query:
            return [
                row
                | {
                    "waiting_count": len(
                        WAITING.intersection(base.BUCKETS[row["status_bucket"]])
                    )
                }
                for row in plain_rows(query, params)
            ]
        if "AS archived_count" in query:
            return [
                {
                    "archived_count": len(ARCHIVED),
                    "rematch_waiting_count": len(WAITING.intersection(ARCHIVED)),
                }
            ]
        return plain_rows(query, params)

    monkeypatch.setattr(base, "_rows_for", rows_for)
    monkeypatch.setattr(base, "PASSED", set())


def _waiting(count, waiting):
    return f"{count} ({waiting} awaiting re-match)"


def test_each_sidebar_count_is_marked_from_the_rows_it_counts(monkeypatch):
    app, _log = base._run_app(monkeypatch)

    assert base._sidebar(app) == {
        "Top 10 Ready": _waiting(2, 1),
        "Apply Now": _waiting(3, 2),
        "Applied": _waiting(2, 2),
        # Errors, not jobs: the one error of one waiting job and the two of another.
        "Technical Errors": _waiting(4, 3),
        "Review (awaiting AI)": "1",
        "Review (evaluated, not ready)": "0",
        "Track (below review threshold)": "1",
        "Needs verification": "0",
        "Skip (decided not to apply)": _waiting(2, 1),
        "Processing": _waiting(1, 1),
        "Rejected": _waiting(2, 1),
        "Unmatched": "1",
        "Removed": _waiting(1, 1),
    }


@pytest.mark.parametrize(
    ("category", "expected"),
    [
        ("Top 10", _waiting(2, 1)),
        # The Apply Now list, not the APPLY_NOW bucket.
        ("Apply Now", _waiting(3, 2)),
        ("Verify, then apply", "0"),
        ("Review", "0"),
        ("Track", "0"),
        # The summary's Processing, not the PROCESSING bucket.
        ("Processing", _waiting(4, 2)),
        ("Applied", _waiting(2, 2)),
        ("Skip", _waiting(3, 2)),
        ("Rejected", _waiting(2, 1)),
        ("Unmatched", "1"),
        ("Removed", _waiting(1, 1)),
        ("All", _waiting(base.TOTAL_JOBS, BUCKET_WAITING)),
        ("Archive", _waiting(3, 1)),
    ],
)
def test_each_category_header_is_marked_from_the_rows_it_counts(
    monkeypatch, category, expected
):
    app, _log = base._run_app(monkeypatch)

    assert (
        base._header(base._choose(app, category), category)
        == f"{category} ({expected})"
    )


def test_the_expanders_mark_their_counts_from_their_own_rows(monkeypatch):
    app, _log = base._run_app(monkeypatch)

    assert base._expander(app, "Processing automatically").label == (
        f"⚙️ Processing automatically ({_waiting(4, 2)})"
    )
    assert base._expander(app, "Closed out").label == (
        f"🔴 Closed out — Rejected {_waiting(2, 1)} · Unmatched 1 · Removed {_waiting(1, 1)}"
    )
    assert base._expander(app, "Technical errors requiring support").label == (
        f"🛠️ Technical errors requiring support ({_waiting(2, 1)})"
    )
    assert base._expander(app, "View Rejected/Discarded Listings").label == (
        f"🔴 View Rejected/Discarded Listings ({_waiting(2, 1)} jobs)"
    )


def test_the_waiting_counts_add_no_second_read_of_the_status_buckets(monkeypatch):
    _app, log = base._run_app(monkeypatch)

    assert sum("v_job_status_buckets_scoped" in query for query in log) == 1


def test_counts_stay_unmarked_with_an_error_when_the_waiting_jobs_cannot_be_read(
    monkeypatch,
):
    app, _log = base._run_app(monkeypatch, fail=WAITING_IDS_TEXT)

    assert any(
        "awaiting re-match mark is unavailable" in item.value for item in app.error
    )
    # Counts of loaded lists lose the mark; the bucket counts carry theirs from their own read.
    assert base._sidebar(app)["Apply Now"] == "3"
    assert base._sidebar(app)["Processing"] == "1 (1 awaiting re-match)"
    assert base._header(app, "Apply Now") == "Apply Now (3)"


def test_a_job_with_both_marks_shows_both_beside_the_count(monkeypatch):
    monkeypatch.setattr(base, "PASSED", {"apply-1"})

    app, _log = base._run_app(monkeypatch)

    assert (
        base._sidebar(app)["Apply Now"]
        == "3 (2 awaiting re-match) (1 past closing date)"
    )
