#!/usr/bin/env python3
"""Shared HentaiFox filtering and URL validation."""
import re
from pathlib import Path
from urllib.parse import urlparse

HOST = "hentaifox.com"
BUILTIN_BLOCKLIST = (
    "loli", "lolicon", "shota", "shotacon", "underage", "minor",
    "child", "children", "kid", "young girl", "young boy",
    "little girl", "little boy", "schoolgirl", "school boy",
    "kindergarten", "elementary school", "middle school",
    "preteen", "toddler", "baby", "infant",
)

def load_user_blocklist(path=None):
    candidate = Path(path) if path else Path(__file__).resolve().parents[1] / "settings" / "hentaifox-blacklist.txt"
    if not candidate.is_file():
        return []
    terms = []
    for line in candidate.read_text(encoding="utf-8").splitlines():
        value = line.strip().casefold()
        if value and not value.startswith("#"):
            terms.append(value)
    return terms

def is_blocked(*values, user_terms=None):
    text = " ".join(str(value or "") for value in values).casefold()
    return any(term in text for term in BUILTIN_BLOCKLIST) or any(str(term).casefold() in text for term in (user_terms or []))

def validate_gallery_url(value):
    parsed = urlparse(value)
    host = (parsed.hostname or "").lower()
    if parsed.scheme not in ("http", "https") or not (host == HOST or host.endswith("." + HOST)):
        raise ValueError("Only HentaiFox gallery links are supported.")
    match = re.fullmatch(r"/gallery/(\d+)/?", parsed.path)
    if not match:
        raise ValueError("Use a direct HentaiFox /gallery/ID/ link.")
    return "https://hentaifox.com/gallery/" + match.group(1) + "/"
