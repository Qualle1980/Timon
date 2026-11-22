def truncate(text, limit):
    """Return the first ``limit`` characters of ``text``.

    If ``text`` is not longer than ``limit``, return ``text`` unchanged.

    Contract:
        - ``text`` is a string.
        - ``limit`` is a non-negative integer (``limit >= 0``).
        - Negative ``limit`` values are invalid and raise ``ValueError``;
          they are never treated as Python negative slice indices.

    Raises:
        ValueError: If ``limit`` is negative.
    """
    if limit < 0:
        raise ValueError(f"limit must be non-negative, got {limit!r}")
    if len(text) <= limit:
        return text
    return text[:limit]
