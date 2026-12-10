#!/usr/bin/env python3
"""Read-only CineSubz catalogue search and page parser.

This helper only returns CineSubz page URLs. It does not fetch, extract, or download
video files or third-party media-host links.
"""
import json
import re
import sys
from html.parser import HTMLParser
from urllib.parse import quote_plus, urljoin, urlparse
from urllib.request import Request, urlopen

BASE = "https://cinesubz.net/"
ALLOWED = {"cinesubz.net", "www.cinesubz.net"}
HEADERS = {"User-Agent": "Mozilla/5.0 (compatible; OmniBot-Catalog/1.0)"}


def fetch(url):
    parsed = urlparse(url)
    if parsed.scheme != "https" or parsed.hostname not in ALLOWED:
        raise ValueError("Only official CineSubz pages are supported.")
    request = Request(url, headers=HEADERS)
    with urlopen(request, timeout=20) as response:
        final = response.geturl()
        if urlparse(final).hostname not in ALLOWED:
            raise ValueError("CineSubz redirected outside its own domain.")
        return response.read().decode("utf-8", "replace")


class LinkParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.links = []
        self.current = None

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "a" and attrs.get("href"):
            self.current = {"href": attrs["href"], "text": []}
        elif self.current is not None and tag in ("img",):
            alt = attrs.get("alt")
            if alt:
                self.current["text"].append(alt)

    def handle_data(self, data):
        if self.current is not None:
            self.current["text"].append(data)

    def handle_endtag(self, tag):
        if tag == "a" and self.current is not None:
            text = re.sub(r"\s+", " ", " ".join(self.current["text"])).strip()
            self.links.append((self.current["href"], text))
            self.current = None


def clean_links(html, base_url):
    parser = LinkParser()
    parser.feed(html)
    output, seen = [], set()
    for href, text in parser.links:
        url = urljoin(base_url, href)
        parsed = urlparse(url)
        if parsed.scheme != "https" or parsed.hostname not in ALLOWED:
            continue
        if parsed.path in ("", "/") or not text:
            continue
        if any(x in parsed.path.lower() for x in ("/login", "/register", "/contact", "/privacy", "/terms")):
            continue
        key = (url.split("#", 1)[0], text.lower())
        if key in seen:
            continue
        seen.add(key)
        output.append({"url": url.split("#", 1)[0], "title": text[:180]})
    return output


def classify(link):
    path = urlparse(link["url"]).path.lower()
    text = link["title"].lower()
    if "/tvshows/" in path or "tv series" in text or "tv show" in text:
        kind = "series"
    elif "/movies/" in path or "/movie/" in path:
        kind = "movie"
    else:
        return None
    return {**link, "kind": kind}


def search(query):
    url = BASE + "?s=" + quote_plus(query)
    html = fetch(url)
    results = []
    for link in clean_links(html, url):
        item = classify(link)
        if item:
            results.append(item)
    # Search engines and site themes sometimes repeat cards; preserve first occurrence.
    unique, seen = [], set()
    for item in results:
        if item["url"] not in seen:
            seen.add(item["url"])
            unique.append(item)
    print(json.dumps({"results": unique[:30]}, ensure_ascii=False))


def inspect(url):
    html = fetch(url)
    links = clean_links(html, url)
    seasons, episodes = [], []
    for item in links:
        text = item["title"]
        season_match = re.search(r"\bS(?:eason\s*)?(\d{1,2})\b", text, re.I)
        episode_match = re.search(r"\bS(\d{1,2})\s*E(\d{1,3})\b|\bEP(?:isode)?\s*(\d{1,3})\b", text, re.I)
        path = urlparse(item["url"]).path.lower()
        if season_match and not episode_match and ("season" in text.lower() or re.search(r"/season[-_/]?\d+", path)):
            seasons.append({**item, "season": "S" + season_match.group(1).zfill(2)})
            continue
        if episode_match or "episode" in path or re.search(r"/ep[-_/]?\d+", path):
            season = "S" + (season_match.group(1).zfill(2) if season_match else "01")
            episodes.append({**item, "season": season})
    # If the page itself is a season page, links are typically episode links.
    print(json.dumps({"seasons": seasons[:30], "episodes": episodes[:100]}, ensure_ascii=False))


def main():
    if len(sys.argv) < 3:
        raise SystemExit("Usage: cinesubz_search.py search <query> | inspect <official-url>")
    action = sys.argv[1]
    if action == "search":
        search(" ".join(sys.argv[2:]).strip())
    elif action == "inspect":
        inspect(sys.argv[2])
    else:
        raise SystemExit("Unknown action")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        raise SystemExit(1)
