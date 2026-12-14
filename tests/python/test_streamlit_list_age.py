"""Older postings on the lists (ADR 0002 decision 12). Invented rows only."""

import pytest

from streamlit_list_age import (
    LIST_AGE_LIMIT_NOT_SET_NOTICE,
    list_age_limit_notice,
    posting_age_label,
    read_list_age_limit_days,
    remove_closed,
    split_older_postings,
)


def row(job, days, basis="POSTED_AT", availability="OPEN"):
    return {"canonical_job_id": job, "posting_age_days": days, "posting_age_basis": basis, "availability_status": availability}


def test_the_limit_has_no_default():
    for lists in (None, {}, {"list_age_limit_days": None}):
        assert read_list_age_limit_days(lists) is None
    assert list_age_limit_notice(None) == LIST_AGE_LIMIT_NOT_SET_NOTICE == "list age limit not set"
    assert list_age_limit_notice(45) is None
    assert read_list_age_limit_days({"list_age_limit_days": 45}) == 45


@pytest.mark.parametrize("bad", [0, -1, 2.5, "45", True])
def test_an_invalid_limit_is_an_error_not_a_silent_default(bad):
    with pytest.raises(ValueError):
        read_list_age_limit_days({"list_age_limit_days": bad})


def test_nothing_moves_without_a_limit():
    rows = [row("a", 400), row("b", 2)]
    assert split_older_postings(rows, None) == (rows, [])


def test_a_job_past_the_limit_moves_to_older_postings_and_the_order_is_kept():
    rows = [row("a", 3), row("b", 46), row("c", 45), row("d", None, "UNKNOWN"), row("e", 90)]
    listed, older = split_older_postings(rows, 45)
    assert [r["canonical_job_id"] for r in listed] == ["a", "c", "d"]
    assert [r["canonical_job_id"] for r in older] == ["b", "e"]


def test_a_repost_brings_the_job_back():
    before = row("a", 80, "POSTED_AT")
    assert split_older_postings([before], 45)[1] == [before]
    after = row("a", 3, "REPOSTED_AT")  # the read model counts from the repost date
    assert split_older_postings([after], 45) == ([after], [])


def test_a_closed_recheck_removes_the_job_whatever_its_age():
    rows = [row("fresh-closed", 1, availability="CLOSED"), row("old-closed", 400, availability="CLOSED"), row("open", 1)]
    assert [r["canonical_job_id"] for r in remove_closed(rows)] == ["open"]
    assert remove_closed(None) is None


def test_the_label_shows_the_basis():
    assert posting_age_label(row("a", 1, "REPOSTED_AT")) == "1 day since the repost date"
    assert posting_age_label(row("a", 30, "FIRST_SEEN")) == "30 days since first seen (no posting date)"
    assert posting_age_label(row("a", None, "UNKNOWN")) == "Posting age unknown"


def test_a_missing_list_stays_missing():
    assert split_older_postings(None, 45) == (None, [])
