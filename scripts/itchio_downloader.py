#!/usr/bin/env python3
"""Inspect public itch.io game pages and download their publicly exposed builds."""
import argparse
import json
import os
import re
import sys
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urljoin, urlparse

import requests

USER_AGENT = "Mozilla/5.0 (compatible; OmniBot/1.0; +https://itch.io)"
TIMEOUT = (20, 60)


def allowed_host(url, game_host=None):
    parsed = urlparse(url)
    host = (parsed.hostname or "").lower()
    if parsed.scheme != "https":
        return False
    if host == "itch.io" or host.endswith(".itch.io") or host == "itch.zone" or host.endswith(".itch.zone"):
        return True
    return bool(game_host and host == game_host)


class UploadParser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.stack = []
        self.anchor = None
        self.items = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        classes = set((attrs.get("class") or "").split())
        context = self.stack[-1] if self.stack else {"text": "", "anchors": []}
        if tag == "tr" or "upload" in classes or "upload" in (attrs.get("id") or ""):
            context = {"text": "", "anchors": []}
        self.stack.append(context)
        if tag == "a" and attrs.get("href"):
            self.anchor = {"href": attrs["href"], "text": "", "context": context}
            context["anchors"].append(self.anchor)

    def handle_endtag(self, tag):
        if tag == "a" and self.anchor:
            self.anchor = None
        if self.stack:
            self.stack.pop()

    def handle_data(self, data):
        text = " ".join(data.split())
        if not text:
            return
        if self.stack:
            self.stack[-1]["text"] += " " + text
        if self.anchor:
            self.anchor["text"] += " " + text

    def uploads(self, base_url):
        seen = set()
        found = []
        for context in self.stack:
            pass
        # Context objects are retained by anchors even after their tags close.
        contexts = []
        for item in self.items:
            contexts.append(item)
        # Collect contexts from a separate parse record populated below.
        for context in getattr(self, "contexts", []):
            for anchor in context["anchors"]:
                href = urljoin(base_url, anchor["href"])
                if "/file/" not in urlparse(href).path or href in seen:
                    continue
                seen.add(href)
                found.append((href, (context["text"] + " " + anchor["text"]).strip()))
        return found


def inspect_page(url):
    parsed = urlparse(url)
    if parsed.scheme != "https" or not (parsed.hostname == "itch.io" or parsed.hostname.endswith(".itch.io")):
        raise ValueError("The game page must be hosted on itch.io.")
    response = requests.get(url, headers={"User-Agent": USER_AGENT}, timeout=TIMEOUT)
    response.raise_for_status()
    if not allowed_host(response.url, parsed.hostname):
        raise ValueError("itch.io redirected to an unsupported host.")
    html = response.text
    title_match = re.search(r"<title[^>]*>(.*?)</title>", html, re.I | re.S)
    title = re.sub(r"\s+", " ", title_match.group(1)).strip() if title_match else parsed.path.strip("/") or parsed.hostname
    title = re.sub(r"<[^>]+>", "", title)
    parser = UploadParser()
    parser.contexts = []
    # The upload rows are parsed as retained contexts; the stack shares context
    # dictionaries for descendants and each upload block gets its own record.
    original_start = parser.handle_starttag
    def start(tag, attrs):
        attrs_dict = dict(attrs)
        classes = set((attrs_dict.get("class") or "").split())
        is_context = tag == "tr" or "upload" in classes or "upload" in (attrs_dict.get("id") or "")
        original_start(tag, attrs)
        if is_context:
            parser.contexts.append(parser.stack[-1])
    parser.handle_starttag = start
    parser.feed(html)
    files = []
    for href, context in parser.uploads(response.url):
        combined = context.lower()
        if re.search(r"\b(android|apk)\b", combined):
            platform = "android"
        elif re.search(r"\b(linux|ubuntu|debian|appimage)\b", combined):
            platform = "linux"
        elif re.search(r"\b(windows|win32|win64|\.exe)\b", combined):
            platform = "windows"
        else:
            continue
        if not allowed_host(href, parsed.hostname):
            continue
        name_match = re.search(r"(?:filename=|/)([^/?#]+?)(?:\?|$)", href)
        filename_match = re.search(r"([A-Za-z0-9_. -]+\\.(?:zip|rar|7z|exe|apk|appimage|deb|rpm|tar\\.gz))", context, re.I)
        filename = filename_match.group(1).strip() if filename_match else (requests.utils.unquote(name_match.group(1)) if name_match else platform + "-download")
        if filename in ("file", "download") or filename.isdigit() or len(filename) > 180:
            filename = platform + "-download"
        files.append({
            "platform": platform,
            "url": href,
            "filename": filename,
            "size_label": "size listed on itch.io" if not re.search(r"\b\d+(?:\.\d+)?\s*(?:mb|gb|kb)\b", context, re.I) else re.search(r"\b\d+(?:\.\d+)?\s*(?:mb|gb|kb)\b", context, re.I).group(0),
            "mimetype": "application/octet-stream"
        })
    if not files:
        raise ValueError("No public Windows, Android, or Linux file links were detected. The page may require a purchase, login, or a browser-only download flow.")
    return {"game": {"title": title}, "files": files}


def download_file(url, output):
    if not allowed_host(url):
        raise ValueError("The download link is not on itch.io or itch.zone.")
    output = Path(output)
    output.parent.mkdir(parents=True, exist_ok=True)
    with requests.get(url, headers={"User-Agent": USER_AGENT, "Referer": url}, stream=True, allow_redirects=True, timeout=TIMEOUT) as response:
        response.raise_for_status()
        if not allowed_host(response.url):
            raise ValueError("The download redirected to an unsupported host.")
        content_type = response.headers.get("Content-Type", "").split(";", 1)[0].lower()
        if "text/html" in content_type:
            raise ValueError("itch.io returned a webpage instead of a public file download.")
        temporary = output.with_name(output.name + ".part")
        try:
            with open(temporary, "wb") as target:
                for chunk in response.iter_content(chunk_size=1024 * 1024):
                    if chunk:
                        target.write(chunk)
            if not temporary.exists() or temporary.stat().st_size == 0:
                raise ValueError("The download was empty.")
            os.replace(temporary, output)
        finally:
            temporary.unlink(missing_ok=True)
    return {"path": str(output), "size": output.stat().st_size}


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)
    listing = sub.add_parser("list")
    listing.add_argument("url")
    download = sub.add_parser("download")
    download.add_argument("url")
    download.add_argument("output")
    args = parser.parse_args()
    try:
        if args.command == "list":
            result = inspect_page(args.url)
        else:
            result = download_file(args.url, args.output)
        print(json.dumps(result, ensure_ascii=False))
        return 0
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
