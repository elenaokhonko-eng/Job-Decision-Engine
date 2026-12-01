"""The lapsed-LinkedIn caption of the real dashboard script, on canned rows."""

import test_streamlit_closing_date_counts as dashboard

CAPTION_START = (
    "LinkedIn jobs hidden from Top 10, Apply Now, Review and Track "
    "until your next saved-jobs export: "
)
UNAVAILABLE = "The count of lapsed LinkedIn jobs is unavailable"


def _run_with(monkeypatch, row):
    other_rows = dashboard._rows_for

    def rows_for(query, params):
        if "JOIN v_job_recheck_link" in query:
            return [row]
        return other_rows(query, params)

    monkeypatch.setattr(dashboard, "_rows_for", rows_for)
    return dashboard._run_app(monkeypatch)


def _caption(app):
    found = [item.value for item in app.caption if item.value.startswith(CAPTION_START)]
    assert len(found) == 1, found
    return found[0][len(CAPTION_START) :]


def test_both_numbers_of_the_caption_come_from_one_read(monkeypatch):
    app, log = _run_with(monkeypatch, {"awaiting_count": 7, "closing_date_count": 3})

    assert _caption(app).startswith(
        "7. 3 more have a passed closing date and stay hidden even after an export."
    )
    assert sum("v_job_recheck_link" in query for query in log) == 1
    assert not any(UNAVAILABLE in item.value for item in app.error)


def test_no_closing_date_note_without_such_a_job(monkeypatch):
    app, _log = _run_with(monkeypatch, {"awaiting_count": 7, "closing_date_count": 0})

    assert _caption(app).startswith("7. LinkedIn is never requested automatically")


def test_a_failed_read_shows_an_error_and_no_number(monkeypatch):
    app, _log = dashboard._run_app(monkeypatch, fail="JOIN v_job_recheck_link")

    assert any(UNAVAILABLE in item.value for item in app.error)
    assert not any(item.value.startswith(CAPTION_START) for item in app.caption)
