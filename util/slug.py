import re


def slugify(text):
    """Convert text to a lowercase, hyphen-separated slug.

    Lowercases the text, strips surrounding whitespace, replaces each run of
    non-alphanumeric characters with a single hyphen, and removes hyphens at
    both ends.
    """
    text = text.lower().strip()
    text = re.sub(r"[\W_]+", "-", text)
    return text.strip("-")
