#!/usr/bin/env python3
"""Shared HentaiFox filtering and URL validation."""
import re
from pathlib import Path
from urllib.parse import urlparse

HOST = "hentaifox.com"
def validate_gallery_url(value):
    parsed = urlparse(value)
    host = (parsed.hostname or "").lower()
    if parsed.scheme not in ("http", "https") or not (host == HOST or host.endswith("." + HOST)):
        raise ValueError("Only HentaiFox gallery links are supported.")
    match = re.fullmatch(r"/gallery/(\d+)/?", parsed.path)
    if not match:
        raise ValueError("Use a direct HentaiFox /gallery/ID/ link.")
    return "https://hentaifox.com/gallery/" + match.group(1) + "/"
