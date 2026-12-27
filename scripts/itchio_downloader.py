#!/usr/bin/env python3
"""Inspect public itch.io game pages and download their publicly exposed builds."""
import argparse
import html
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
VOID_TAGS = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"}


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
        self.contexts = []
        self.anchor_stack = []
        self.page_context = {"text": "", "anchors": []}

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        classes = set((attrs.get("class") or "").split())
        parent = self.stack[-1][1] if self.stack else self.page_context
        is_upload = tag == "tr" or "upload" in classes or "upload" in (attrs.get("id") or "")
        context = {"text": "", "anchors": []} if is_upload else parent
        if is_upload:
            self.contexts.append(context)
        if tag == "a" and attrs.get("href"):
            anchor = {"href": attrs["href"], "text": ""}
            context["anchors"].append(anchor)
            self.anchor_stack.append(anchor)
        if tag not in VOID_TAGS:
            self.stack.append((tag, context))

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        self.handle_endtag(tag)

    def handle_endtag(self, tag):
        for index in range(len(self.stack) - 1, -1, -1):
            if self.stack[index][0] == tag:
                del self.stack[index:]
                break
        if tag == "a" and self.anchor_stack:
            self.anchor_stack.pop()

    def handle_data(self, data):
        value = " ".join(data.split())
        if not value:
            return
        context = self.stack[-1][1] if self.stack else self.page_context
        context["text"] += " " + value
        if self.anchor_stack:
            self.anchor_stack[-1]["text"] += " " + value

    def uploads(self, base_url):
        seen = set()
        found = []
        for context in self.contexts:
            for anchor in context["anchors"]:
                href = urljoin(base_url, anchor["href"])
                if "/file/" not in urlparse(href).path or href in seen:
                    continue
                seen.add(href)
                label = (context["text"] + " " + anchor["text"]).strip()
                found.append((href, label))
        return found


def inspect_page(url):
    parsed = urlparse(url)
    if parsed.scheme != "https" or not parsed.hostname or not (
        parsed.hostname == "itch.io" or parsed.hostname.endswith(".itch.io")
    ):
        raise ValueError("The game page must be hosted on itch.io.")

    response = requests.get(url, headers={"User-Agent": USER_AGENT}, timeout=TIMEOUT)
    response.raise_for_status()
    if not allowed_host(response.url, parsed.hostname):
        raise ValueError("itch.io redirected to an unsupported host.")

    title_match = re.search(r"<title[^>]*>(.*?)</title>", response.text, re.I | re.S)
    title = html.unescape(re.sub(r"\s+", " ", title_match.group(1))).strip() if title_match else parsed.path.strip("/") or parsed.hostname
    title = re.sub(r"<[^>]+>", "", title)

    parser = UploadParser()
    parser.feed(response.text)
    files = []
    for href, label in parser.uploads(response.url):
        combined = label.lower()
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

        path_name = urlparse(href).path.rstrip("/").split("/")[-1]
        name_match = re.search(r"([A-Za-z0-9_. -]+\.(?:zip|rar|7z|exe|apk|appimage|deb|rpm|tar\.gz))", label, re.I)
        filename = name_match.group(1).strip() if name_match else path_name
        if filename in ("file", "download") or filename.isdigit() or len(filename) > 180:
            filename = platform + "-download"
        size_match = re.search(r"\b\d+(?:\.\d+)?\s*(?:mb|gb|kb)\b", label, re.I)
        files.append({
            "platform": platform,
            "url": href,
            "filename": filename,
            "size_label": size_match.group(0) if size_match else "size not listed",
            "mimetype": "application/octet-stream"
        })

    if not files:
        raise ValueError(
            "No public Windows, Android, or Linux file links were detected. "
            "The page may require a purchase, login, or a browser-only download flow."
        )
    return {"game": {"title": title}, "files": files}


def download_file(url, output):
    if not allowed_host(url):
        raise ValueError("The download link is not on itch.io or itch.zone.")
    output = Path(output)
    output.parent.mkdir(parents=True, exist_ok=True)
    with requests.get(
        url,
        headers={"User-Agent": USER_AGENT, "Referer": url},
        stream=True,
        allow_redirects=True,
        timeout=TIMEOUT
    ) as response:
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
        result = inspect_page(args.url) if args.command == "list" else download_file(args.url, args.output)
        print(json.dumps(result, ensure_ascii=False))
        return 0
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
