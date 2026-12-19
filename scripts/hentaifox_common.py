#!/usr/bin/env python3
"""Shared HentaiFox gallery URL validation."""
import re
from urllib.parse import urlparse

HOST = "hentaifox.com"


def validate_gallery_url(value):
    parsed = urlparse(value)
    host = (parsed.hostname or "").lower()
    if (
        parsed.scheme not in ("http", "https")
        or not (host == HOST or host.endswith("." + HOST))
        or parsed.username
        or parsed.password
        or parsed.port not in (None, 80, 443)
    ):
        raise ValueError("Only public HentaiFox gallery links are supported.")
    match = re.fullmatch(r"/gallery/(\d+)/?", parsed.path)
    if not match:
        raise ValueError("Use a direct HentaiFox /gallery/ID/ link.")
    return "https://hentaifox.com/gallery/" + match.group(1) + "/"
