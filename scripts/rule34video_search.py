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


def capture_results_element(html, screenshot_path, selector):
    """Render the same HTML used by the search parser and capture its results grid."""
    screenshot = Path(screenshot_path).expanduser().resolve()
    screenshot.parent.mkdir(parents=True, exist_ok=True)

    # Use the HTML returned to the requests session: navigating Chromium to the
    # URL separately can get a different Cloudflare/guest response or omit the
    # server-rendered search results.
    base_tag = '<base href="' + BASE + '/">'
    if re.search(r"<head[^>]*>", html, flags=re.I):
        html = re.sub(r"(<head[^>]*>)", lambda match: match.group(1) + base_tag, html, count=1, flags=re.I)
    else:
        html = base_tag + html

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        try:
            page = browser.new_page(
                viewport={"width": 1440, "height": 1200},
                device_scale_factor=1,
                user_agent=UA,
            )
            page.set_content(html, wait_until="domcontentloaded", timeout=60000)
            element = page.locator(selector).first
            if not element.count():
                raise RuntimeError(
                    "The search HTML did not contain the results container "
                    + selector + ". The page may have returned a different layout."
                )
            page.evaluate("""async (selector) => {
              const root = document.querySelector(selector);
              if (!root) return;
              root.querySelectorAll('img').forEach(img => {
                img.loading = 'eager';
                img.setAttribute('loading', 'eager');
              });

              // Scroll through the entire results grid in viewport-sized steps.
              // This triggers any remaining lazy-loaded thumbnails near the
              // bottom before taking the element screenshot.
              const step = Math.max(500, Math.floor(window.innerHeight * 0.75));
              let previousHeight = -1;
              for (let pass = 0; pass < 30; pass++) {
                const height = Math.max(
                  document.body.scrollHeight,
                  document.documentElement.scrollHeight
                );
                for (let y = 0; y < height; y += step) {
                  window.scrollTo(0, y);
                  await new Promise(resolve => setTimeout(resolve, 180));
                }
                window.scrollTo(0, height);
                await new Promise(resolve => setTimeout(resolve, 700));
                const nextHeight = Math.max(
                  document.body.scrollHeight,
                  document.documentElement.scrollHeight
                );
                if (nextHeight === previousHeight || nextHeight <= height) break;
                previousHeight = nextHeight;
              }

              // Wait for every thumbnail in the results container, including
              // those that only began loading after scrolling into view.
              const images = [...root.querySelectorAll('img')];
              for (const img of images) {
                img.scrollIntoView({block: 'center'});
                await Promise.race([
                  new Promise(resolve => {
                    if (img.complete && img.naturalWidth > 0) return resolve();
                    img.addEventListener('load', resolve, {once: true});
                    img.addEventListener('error', resolve, {once: true});
                  }),
                  new Promise(resolve => setTimeout(resolve, 2500))
                ]);
              }
              await new Promise(resolve => setTimeout(resolve, 500));
              window.scrollTo(0, 0);
              await new Promise(resolve => setTimeout(resolve, 300));
            }""", selector)
            element.screenshot(path=str(screenshot), animations="disabled", timeout=60000)
        finally:
            browser.close()
    return str(screenshot)

def search(query, page, tag_ids, category_ids, model_ids, sort, screenshot_path=None):
    if not 1 <= page <= 100:
        raise ValueError("Invalid Rule34Video search page.")
    if query:
        slug = re.sub(r"\s+", "-", query.strip())
        url = f"{BASE}/search/{quote(slug, safe='-_')}/"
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
        # Prefer the exact container the user identified. Some Rule34Video
        # result layouts omit its ID but retain the same .thumbs grid wrapper.
        results_selector = "#custom_list_videos_videos_list_search_items"
        screenshot_html = response.text
        if not soup.select_one(results_selector):
            grid = next(
                (node for node in soup.select("div.thumbs.clearfix")
                 if node.select(".item.thumb")),
                None,
            )
            if grid:
                grid["id"] = "omnibot-r34-results-grid"
                results_selector = "#omnibot-r34-results-grid"
                screenshot_html = str(soup)
            else:
                first_card = cards[0]
                parent = first_card.parent
                while parent and parent.name != "body" and len(parent.select(".item.thumb")) < 2:
                    parent = parent.parent
                if parent and parent.name != "body":
                    parent["id"] = "omnibot-r34-results-grid"
                    results_selector = "#omnibot-r34-results-grid"
                    screenshot_html = str(soup)
                else:
                    raise RuntimeError(
                        "Found video cards but could not identify their shared results-grid container."
                    )
        screenshot = capture_results_element(screenshot_html, screenshot_path, results_selector)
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


def search_all_pages(query, tag_ids, category_ids, model_ids, sort, screenshot_path=None):
    """Collect every page exposed by search pagination, keeping one screenshot."""
    first = search(query, 1, tag_ids, category_ids, model_ids, sort, screenshot_path)
    if not first["results"]:
        return first
    combined = list(first["results"])
    seen = {item["url"] for item in combined}
    total_pages = min(max(1, first["total_pages"]), 100)
    for page in range(2, total_pages + 1):
        result = search(query, page, tag_ids, category_ids, model_ids, sort)
        for item in result["results"]:
            if item["url"] not in seen:
                seen.add(item["url"])
                combined.append(item)
        if not result["results"]:
            break
    first["results"] = combined
    first["total_pages"] = total_pages
    return first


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
        if args.page != 1:
            result = search(args.query.strip(), args.page, split(args.tag_ids), split(args.category_ids), split(args.model_ids), args.sort, args.screenshot)
        else:
            result = search_all_pages(args.query.strip(), split(args.tag_ids), split(args.category_ids), split(args.model_ids), args.sort, args.screenshot)
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print("ERROR: " + str(exc), file=sys.stderr)
        sys.exit(1)
