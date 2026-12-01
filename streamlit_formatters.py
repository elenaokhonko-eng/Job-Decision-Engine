"""Format database-backed numeric values in Streamlit without losing valid scores.

Usage:
    from streamlit_formatters import format_percent, format_score

    format_score(Decimal("82.45"))
"""

from decimal import Decimal
from numbers import Real
from urllib.parse import urlsplit

MISSING_VALUE = "N/A"


def as_number(value: object) -> Decimal | None:
    """Convert a supported finite number to Decimal.

    Args:
        value: A Python integer, float, Decimal, or None.

    Returns:
        The finite numeric value as Decimal, or None for missing or invalid input.

    Example:
        >>> as_number(82.5)
        Decimal('82.5')
    """
    if value is None or isinstance(value, bool):
        return None

    if isinstance(value, Decimal):
        number = value
    elif isinstance(value, Real):
        number = Decimal(str(value))
    else:
        return None

    return number if number.is_finite() else None


def format_score(value: object, *, decimals: int = 1) -> str:
    """Format a score on a 100-point scale.

    Args:
        value: The score to format.
        decimals: Number of digits after the decimal point.

    Returns:
        A formatted score or ``N/A`` when the value is missing or invalid.

    Example:
        >>> format_score(Decimal("82.456"))
        '82.5/100'
    """
    number = as_number(value)
    if number is None:
        return MISSING_VALUE
    return f"{number:.{decimals}f}/100"


def format_signal(value: object, *, decimals: int = 1) -> str:
    """Format an optional culture signal, preserving UNKNOWN when evidence is absent.

    Args:
        value: The 0–100 culture signal.
        decimals: Number of digits after the decimal point.

    Returns:
        A percentage or ``UNKNOWN`` when no valid signal is available.

    Example:
        >>> format_signal(None)
        'UNKNOWN'
    """
    if as_number(value) is None:
        return "UNKNOWN"
    return format_percent(value, decimals=decimals)


def format_percent(value: object, *, fraction: bool = False, decimals: int = 1) -> str:
    """Format a percentage, optionally converting a unit interval to percent.

    Args:
        value: A percentage value, or a fraction when ``fraction`` is true.
        fraction: Whether to multiply the value by 100 before formatting.
        decimals: Number of digits after the decimal point.

    Returns:
        A formatted percentage or ``N/A`` when the value is missing or invalid.

    Example:
        >>> format_percent(Decimal("0.875"), fraction=True)
        '87.5%'
    """
    number = as_number(value)
    if number is None:
        return MISSING_VALUE
    if fraction:
        number *= 100
    return f"{number:.{decimals}f}%"


CAREER_TRACK_LABELS = {
    "DATA_MANAGEMENT": "Data management",
    "ARCHITECTURE": "Architecture",
    "PRODUCT": "Product",
    "PROGRAM_MANAGEMENT": "Programme management",
    "HANDS_ON_AI_DATA": "Hands-on AI / data",
    "AI_BRIDGE": "AI bridge",
    "GENERIC_SOFTWARE": "Generic software",
    "UNCLASSIFIED": "Unclassified",
}
CAREER_TRACK_TAG_LABELS = {
    "BRIDGE": "bridge",
    "TRANSITION": "transition",
    "STRETCH": "stretch",
    "STEP_DOWN": "step down",
    "OFF_TRACK": "off track",
    "TRACK_UNCLASSIFIED": "no matching track",
    "TRACK_EXPERIENCE_MISSING": "no profile years for this track",
}


def format_career_track(track: object, level: object, tags: object) -> str | None:
    """Format the track-aware seniority result for a job card.

    Args:
        track: The career_track code from the read model.
        level: The career_track_level code (ENTRY, MID, SENIOR, LEADERSHIP).
        tags: The career_track_tags list.

    Returns:
        A plain-text label such as ``Hands-on AI / data · mid · transition``, or
        ``None`` when the job has no track assessment. Unknown codes are dropped,
        so only known labels are ever rendered.

    Example:
        >>> format_career_track("HANDS_ON_AI_DATA", "MID", ["TRANSITION"])
        'Hands-on AI / data · mid · transition'
    """
    label = CAREER_TRACK_LABELS.get(track) if isinstance(track, str) else None
    if label is None:
        return None
    parts = [label]
    if isinstance(level, str) and level in {"ENTRY", "MID", "SENIOR", "LEADERSHIP"}:
        parts.append(level.lower())
    if isinstance(tags, list):
        parts.extend(
            CAREER_TRACK_TAG_LABELS[tag]
            for tag in tags
            if isinstance(tag, str) and tag in CAREER_TRACK_TAG_LABELS
        )
    return " · ".join(parts)


_URL_FORBIDDEN_CHARACTERS = frozenset("()<>[]{}\"'`\\^|")


def safe_http_url(value: object) -> str | None:
    """Return ``value`` when it is a well-formed http(s) link, otherwise None.

    The URL must parse, use the http or https scheme, name a host, and contain
    no whitespace, control characters or characters that could break out of a
    markdown link. Other schemes (javascript:, data:, file:, ...) are refused.
    """
    if not isinstance(value, str):
        return None
    url = value.strip()
    if not url or len(url) > 2048:
        return None
    if any(
        character.isspace()
        or ord(character) < 0x20
        or 0x7F <= ord(character) <= 0x9F
        or character in _URL_FORBIDDEN_CHARACTERS
        for character in url
    ):
        return None
    try:
        parts = urlsplit(url)
        hostname = parts.hostname
        parts.port  # noqa: B018 - raises ValueError for an invalid port
    except ValueError:
        return None
    if (
        parts.scheme.lower() not in {"http", "https"}
        or not parts.netloc
        or not hostname
    ):
        return None
    if parts.username is not None or parts.password is not None:
        return None
    return url


def awaiting_rematch_label(waiting: bool, waiting_since: object = None) -> str:
    """Mark for a job that keeps its stored score and outcome while it waits for a re-match.

    Args:
        waiting: The job is in ``v_job_awaiting_rematch``.
        waiting_since: When it began to wait, or None when that is not recorded yet.

    Returns:
        The mark, or an empty string for a job that is not waiting.

    Example:
        >>> awaiting_rematch_label(False)
        ''
    """
    if not waiting:
        return ""
    if waiting_since is None:
        return "Awaiting re-match (stored score and outcome)"
    day = (
        waiting_since.date().isoformat()
        if hasattr(waiting_since, "date")
        else str(waiting_since)[:10]
    )
    return f"Awaiting re-match since {day} (stored score and outcome)"


def count_with_waiting(count: object, waiting: int) -> object:
    """A count that says how many of the counted jobs wait for a re-match.

    Args:
        count: The count to show, or a placeholder such as "Unavailable".
        waiting: How many of the counted jobs are in ``v_job_awaiting_rematch``.

    Returns:
        The count unchanged when none waits or the count itself is unavailable,
        else the count with that number.

    Example:
        >>> count_with_waiting(4, 1)
        '4 (1 awaiting re-match)'
    """
    if not waiting or str(count).lower() == "unavailable":
        return count
    return f"{count} ({waiting} awaiting re-match)"


def with_waiting_mark(label: str, mark: str) -> str:
    """A one-line label followed by the waiting mark, when there is one.

    Example:
        >>> with_waiting_mark("Synthetic role", "")
        'Synthetic role'
    """
    return f"{label} - {mark}" if mark else label


CLOSING_DATE_MARK = "Closing date passed"


def closing_date_passed_label(passed: bool) -> str:
    """Mark for a job whose closing date has passed with no re-check confirming it open since.

    Args:
        passed: ``availability_closing_date_passed`` is true for the job.

    Returns:
        The mark, or an empty string.

    Example:
        >>> closing_date_passed_label(False)
        ''
    """
    if not passed:
        return ""
    return f"{CLOSING_DATE_MARK}, not re-checked as open since (stored outcome)"


def count_past_closing_date(value: object, passed: int) -> object:
    """A count that also says how many of the counted jobs have a passed closing date.

    Args:
        value: The count as shown (a number or "Unavailable").
        passed: How many of those jobs have a passed closing date.

    Returns:
        ``value`` unchanged when none has or the count itself is unavailable,
        otherwise a text naming both numbers.

    Example:
        >>> count_past_closing_date(7, 2)
        '7 (2 past closing date)'
    """
    if not passed or str(value).lower() == "unavailable":
        return value
    return f"{value} ({passed} past closing date)"
