#!/usr/bin/env python3
"""Rule34Video search and filter-suggestion client."""
import argparse
import json
import re
import sys
from pathlib import Path
from urllib.parse import quote, urljoin, urlparse

from playwright.sync_api import sync_playwright, TimeoutError as PlaywrightTimeoutError

import requests
from bs4 import BeautifulSoup

BASE = "https://rule34video.com"
UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
ENDPOINTS = {
    "tag": "/tags_json.php",
    "category": "/categories_json.php",
    "artist": "/models_json.php",
}


def clean(value):
    return re.sub(r"\s+", " ", value or "").strip()


def session():
    client = requests.Session()
    client.headers.update({
        "User-Agent": UA,
        "Accept": "application/json,text/html, */*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        "Referer": BASE + "/",
    })
    return client


def suggestions(kind, query):
    if kind not in ENDPOINTS:
        raise ValueError("Unknown filter type.")
    params = {"q": query}
    if kind == "tag":
        params["id"] = "true"
    response = session().get(BASE + ENDPOINTS[kind], params=params, timeout=(15, 30))
    response.raise_for_status()
    payload = response.json()
    if isinstance(payload, dict):
        payload = payload.get("items") or payload.get("results") or payload.get("data") or []
    if not isinstance(payload, list):
        raise ValueError("Unexpected Rule34Video suggestion response.")
    items = []
    for item in payload:
        if not isinstance(item, dict):
            continue
        item_id = str(item.get("id", "")).strip()
        title = clean(str(item.get("title", "")))
        if not item_id or not title:
            continue
        items.append({
            "id": item_id,
            "title": title,
            "total": str(item.get("total", "")),
            "dir": str(item.get("dir", "")),
        })
    return items[:20]


def capture_results_element(url, screenshot_path):
    """Capture only Rule34Video's actual video-results grid."""
    screenshot = Path(screenshot_path).expanduser().resolve()
    screenshot.parent.mkdir(parents=True, exist_ok=True)
    selector = "#custom_list_videos_videos_list_search_items"

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        try:
            page = browser.new_page(viewport={"width": 1440, "height": 1200}, device_scale_factor=1, user_agent=UA)
            page.goto(url, wait_until="domcontentloaded", timeout=60000)
            try:
                page.wait_for_selector(selector, state="attached", timeout=30000)
            except PlaywrightTimeoutError as exc:
                raise RuntimeError("Rule34Video video-results element " + selector + " was not found for the screenshot.") from exc
            element = page.locator(selector)
            page.evaluate("""async (selector) => {
              const root = document.querySelector(selector);
              if (!root) return;
              root.querySelectorAll('img').forEach(img => { img.loading = 'eager'; });
              const images = [...root.querySelectorAll('img')];
              for (const img of images) {
                img.scrollIntoView({block: 'center'});
                await Promise.race([
                  new Promise(resolve => {
                    if (img.complete) return resolve();
                    img.addEventListener('load', resolve, {once: true});
                    img.addEventListener('error', resolve, {once: true});
                  }),
                  new Promise(resolve => setTimeout(resolve, 2500))
                ]);
              }
              window.scrollTo(0, 0);
              await new Promise(resolve => setTimeout(resolve, 400));
            }""", selector)
            element.screenshot(path=str(screenshot), animations="disabled", timeout=30000)
        finally:
            browser.close()
    return str(screenshot)


def search(query, page, tag_ids, category_ids, model_ids, sort, screenshot_path=None):
    if not 1 <= page <= 100:
        raise ValueError("Invalid Rule34Video search page.")
    if query:
        url = f"{BASE}/search/{quote(query, safe='')}/"
    else:
        url = BASE + "/"
    params = {}
    if tag_ids:
        params["tag_ids"] = "all," + ",".join(tag_ids)
    if category_ids:
        params["category_ids"] = "all," + ",".join(category_ids)
    if model_ids:
        params["model_ids"] = ",".join(model_ids)
    if sort and sort != "post_date":
        params["sort_by"] = sort
    if page > 1:
        params["from_videos"] = str(page)
    response = session().get(url, params=params, timeout=(20, 45))
    response.raise_for_status()
    soup = BeautifulSoup(response.text, "html.parser")
    results = []
    seen = set()
    # Search pages and homepage/filter-only pages can wrap video cards in
    # different containers. Prefer the known search container, then fall back
    # to the card class across the page.
    cards = soup.select("#custom_list_videos_videos_list_search_items .item.thumb")
    if not cards:
        cards = soup.select(".item.thumb")
    if not cards:
        cards = soup.select("[class*='list_videos'] .item")
    for card in cards:
        link = (card.select_one("a.th.js-open-popup[href]") or
                card.select_one("a[href*='/video/']") or
                card.select_one("a[href*='/videos/']"))
        if not link:
            continue
        href = urljoin(BASE, link.get("href", "").strip())
        parsed = urlparse(href)
        if parsed.hostname not in {"rule34video.com", "www.rule34video.com"} or not re.match(r"^/videos?/\d+", parsed.path) or href in seen:
            continue
        img = card.select_one("img.thumb")
        title = clean(link.get("title") or link.get_text(" ", strip=True) or (img.get("alt") if img else ""))
        if not title:
            continue
        seen.add(href)
        thumb = (img.get("data-src") or img.get("data-original") or img.get("src") or "") if img else ""
        time_node = card.select_one(".time")
        results.append({
            "title": title,
            "url": href,
            "thumbnail": urljoin(BASE, thumb) if thumb else "",
            "duration": clean(time_node.get_text(" ", strip=True)) if time_node else "",
        })
    pages = [int(node["data-page"]) for node in soup.select("nav.fs-ui.fs-pages [data-page]") if str(node.get("data-page", "")).isdigit()]
    screenshot = None
    if results and screenshot_path:
        screenshot = capture_results_element(response.url, screenshot_path)
    return {
        "query": query,
        "page": page,
        "total_pages": max(pages, default=page),
        "results": results,
        "screenshot": screenshot,
        "diagnostic": None if results else {
            "title": clean(soup.title.get_text(" ", strip=True)) if soup.title else "",
            "body": clean(soup.get_text(" ", strip=True)[:500]),
        },
    }


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="mode", required=True)
    suggest_parser = sub.add_parser("suggest")
    suggest_parser.add_argument("--kind", choices=ENDPOINTS, required=True)
    suggest_parser.add_argument("--query", required=True)
    search_parser = sub.add_parser("search")
    search_parser.add_argument("--query", default="")
    search_parser.add_argument("--page", type=int, default=1)
    search_parser.add_argument("--tag-ids", default="")
    search_parser.add_argument("--category-ids", default="")
    search_parser.add_argument("--model-ids", default="")
    search_parser.add_argument("--sort", default="post_date")
    search_parser.add_argument("--screenshot")
    args = parser.parse_args()
    if args.mode == "suggest":
        result = {"kind": args.kind, "query": args.query, "items": suggestions(args.kind, args.query)}
    else:
        split = lambda value: [part for part in value.split(",") if part]
        result = search(args.query.strip(), args.page, split(args.tag_ids), split(args.category_ids), split(args.model_ids), args.sort, args.screenshot)
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print("ERROR: " + str(exc), file=sys.stderr)
        sys.exit(1)
