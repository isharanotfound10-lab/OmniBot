#!/usr/bin/env python3
"""Search XAnimePorn and group episode results by their series title."""
import argparse
import html
import json
import re
import sys
from urllib.parse import quote
import requests
from bs4 import BeautifulSoup

BASE = "https://xanimeporn.com"
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36"

def clean(value):
    return re.sub(r"\s+", " ", html.unescape(value or "")).strip()

def series_name(title):
    value = re.sub(r"\s*\[(?:sub[- ]?eng|eng sub|subbed)\]\s*$", "", title, flags=re.I)
    value = re.sub(r"\s*[-–—:]?\s*episode\s*[-:#]?\s*\d+(?:[.\-]\d+)?\s*$", "", value, flags=re.I)
    value = re.sub(r"\s*[-–—:]?\s*ep\.?\s*\d+\s*$", "", value, flags=re.I)
    return value.strip(" -–—:|") or title

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("query")
    parser.add_argument("--page", type=int, default=1)
    args = parser.parse_args()
    query = args.query.strip()
    if not query:
        raise ValueError("Enter a search query.")
    if not 1 <= args.page <= 100:
        raise ValueError("Invalid XAnime search page.")
    session = requests.Session()
    session.headers.update({"User-Agent": UA, "Accept-Language": "en-US,en;q=0.9"})
    grouped = {}
    url = BASE + f"/page/{args.page}/?s=" + quote(query)
    response = session.get(url, timeout=(20, 35))
    if response.status_code == 404:
        print(json.dumps({"query": query, "page": args.page, "count": 0, "results": []}, ensure_ascii=False))
        return
    response.raise_for_status()
    soup = BeautifulSoup(response.text, "html.parser")
    items = soup.select("ul.listing-videos.listing-tube li")
    for item in items:
        anchor = item.select_one("a[href][title]") or item.select_one("a[href]")
        if not anchor:
            continue
        href = anchor.get("href", "").strip()
        if not href.startswith(("http://", "https://")):
            href = BASE + (href if href.startswith("/") else "/" + href)
        title = clean(anchor.get("title") or (item.select_one("span") or anchor).get_text(" ", strip=True))
        if not title or "xanimeporn.com" not in href:
            continue
        name = series_name(title)
        key = re.sub(r"[^a-z0-9]+", " ", name.lower()).strip()
        if not key:
            continue
        group = grouped.setdefault(key, {"title": name, "url": href, "episodes": [], "thumbnail": ""})
        if len(name) > len(group["title"]):
            group["title"] = name
        if href not in group["episodes"]:
            group["episodes"].append(href)
        image = item.select_one("img")
        if image and not group["thumbnail"]:
            group["thumbnail"] = image.get("data-src") or image.get("src") or ""
    results = list(grouped.values())  # Preserve the site search relevance order.
    print(json.dumps({"query": query, "page": args.page, "count": len(results), "results": results}, ensure_ascii=False))

if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print("ERROR: " + str(exc), file=sys.stderr)
        sys.exit(1)
