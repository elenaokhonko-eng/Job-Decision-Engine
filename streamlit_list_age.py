"""Posting age on the lists: the older-postings group (ADR 0002 decision 12). Read only, no clock.

The age comes from the read model (v_job_posting_age, migration 131), computed at read time on the basis shown:
the later of the posting date and the repost date, else first seen. Posting age never rejects a job. Past the
list age limit a job moves from the top lists and the apply-now list to the older-postings group; a repost brings
it back (the age is then counted from the repost date). The limit has no default: with no value nothing moves.
The same rule is src/modules/decision/domain/postingAge.ts.
"""

LIST_AGE_LIMIT_NOT_SET_NOTICE = "list age limit not set"

_BASIS_LABELS = {
    "REPOSTED_AT": "since the repost date",
    "POSTED_AT": "since the posting date",
    "FIRST_SEEN": "since first seen (no posting date)",
}


def read_list_age_limit_days(active_lists: dict | None = None) -> int | None:
    """The one place the limit is read. `active_lists` is the active `lists` revision value, None until published."""
    value = (active_lists or {}).get("list_age_limit_days")
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise ValueError("lists.list_age_limit_days must be a whole number of days, 1 or more.")
    return value


def list_age_limit_notice(limit_days: int | None) -> str | None:
    return LIST_AGE_LIMIT_NOT_SET_NOTICE if limit_days is None else None


def posting_age_label(row: dict) -> str:
    """Age with its basis, or a plain statement that the age is unknown."""
    days = row.get("posting_age_days")
    basis = _BASIS_LABELS.get(row.get("posting_age_basis"))
    if days is None or basis is None:
        return "Posting age unknown"
    return f"{days} day{'s' if days != 1 else ''} {basis}"


def split_older_postings(rows: list[dict] | None, limit_days: int | None) -> tuple[list[dict] | None, list[dict]]:
    """(listed, older postings). Order is kept. No limit, or an unknown age, moves nothing."""
    if rows is None:
        return None, []
    if limit_days is None:
        return list(rows), []
    listed: list[dict] = []
    older: list[dict] = []
    for row in rows:
        days = row.get("posting_age_days")
        (older if isinstance(days, int) and not isinstance(days, bool) and days > limit_days else listed).append(row)
    return listed, older


def remove_closed(rows: list[dict] | None) -> list[dict] | None:
    """A closed availability re-check removes a job from apply-now whatever its age."""
    if rows is None:
        return None
    return [row for row in rows if row.get("availability_status") != "CLOSED"]
