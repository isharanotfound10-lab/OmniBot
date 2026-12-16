#!/usr/bin/env python3
"""Search HentaiGasm, enumerate a series' episodes, and resolve episode download links."""
from __future__ import annotations

import argparse
import json
import re
import sys
from urllib.parse import quote_plus, urljoin, urlparse

import requests
from bs4 import BeautifulSoup
from playwright.sync_api import sync_playwright

BASE = "https://hentaigasm.com"
USER_AGENT = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
TIMEOUT = (20, 45)
MAX_PAGES = 50


def clean(value: str | None) -> str:
    return re.sub(r"\s+", " ", value or "").strip()


def same_site_url(value: str, base: str = BASE) -> str:
    url = urljoin(base, value)
    parsed = urlparse(url)
    if parsed.scheme != "https" or parsed.hostname not in {"hentaigasm.com", "www.hentaigasm.com"}:
        raise ValueError("The page link is not on the supported HentaiGasm website.")
    return url


def build_search_url(query: str) -> str:
    query = clean(query)
    if not query:
        raise ValueError("Enter a search query.")
    return BASE + "/s=" + quote_plus(query)


def extract_cards(html: str, page_url: str) -> list[dict]:
    soup = BeautifulSoup(html, "html.parser")
    container = soup.select_one(".loop-content.switchable-view.grid-small") or soup.select_one(".loop-content")
    if not container:
        return []
    results, seen = [], set()
    for card in container.select(".item"):
        anchor = card.select_one(".thumb a.clip-link[href]") or card.select_one("a.clip-link[href]")
        if not anchor:
            continue
        try:
            url = same_site_url(anchor.get("href", ""), page_url)
        except ValueError:
            continue
        if url in seen:
            continue
        seen.add(url)
        title_link = card.select_one(".data h2.title a, h2.title a, h2 a")
        image = card.select_one(".thumb img, img")
        title = clean(
            (title_link.get("title") if title_link else "")
            or (title_link.get_text(" ", strip=True) if title_link else "")
            or anchor.get("title")
            or (image.get("alt") if image else "")
        )
        if not title:
            continue
        thumbnail = ""
        if image:
            thumbnail = image.get("data-src") or image.get("data-lazy-src") or image.get("src") or ""
            if thumbnail:
                thumbnail = urljoin(page_url, thumbnail)
        results.append({"title": title, "url": url, "thumbnail": thumbnail})
    return results


def next_page_url(html: str, page_url: str) -> str | None:
    soup = BeautifulSoup(html, "html.parser")
    candidates = soup.select(
        'a[rel="next"][href], a.next[href], .pagination a.next[href], '
        '.wp-pagenavi a.nextpostslink[href], .page-numbers.next[href]'
    )
    for anchor in candidates:
        try:
            return same_site_url(anchor.get("href", ""), page_url)
        except ValueError:
            continue
    return None


def _session() -> requests.Session:
    session = requests.Session()
    session.headers.update({
        "User-Agent": USER_AGENT,
        "Accept-Language": "en-US,en;q=0.9",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    })
    return session


def search(query: str, screenshot_path: str) -> dict:
    first_url = build_search_url(query)
    results, seen_pages = [], set()
    screenshot_saved = False
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            headless=True, args=["--no-sandbox", "--disable-dev-shm-usage"]
        )
        try:
            page = browser.new_page(user_agent=USER_AGENT, viewport={"width": 1440, "height": 1100})
            current = first_url
            while current and current not in seen_pages and len(seen_pages) < MAX_PAGES:
                current = same_site_url(current)
                seen_pages.add(current)
                response = page.goto(current, wait_until="domcontentloaded", timeout=60000)
                if response and response.status >= 400:
                    if response.status == 404 and results:
                        break
                    raise RuntimeError(f"HentaiGasm search returned HTTP {response.status}.")
                try:
                    page.locator(".loop-content.switchable-view.grid-small").first.wait_for(
                        state="visible", timeout=20000
                    )
                except Exception:
                    if not results:
                        raise RuntimeError("The HentaiGasm search results container was not found.")
                if not screenshot_saved:
                    page.locator(".loop-content.switchable-view.grid-small").first.screenshot(
                        path=screenshot_path, timeout=30000
                    )
                    screenshot_saved = True
                page_html = page.content()
                for item in extract_cards(page_html, current):
                    if item["url"] not in {entry["url"] for entry in results}:
                        results.append(item)
                current = next_page_url(page_html, current)
            return {
                "query": clean(query),
                "count": len(results),
                "pages": len(seen_pages),
                "results": results,
                "screenshot": screenshot_path if screenshot_saved else "",
            }
        finally:
            browser.close()


def extract_series_url(episode_html: str, episode_url: str) -> str:
    soup = BeautifulSoup(episode_html, "html.parser")
    for heading in soup.select("h4"):
        if not re.search(r"\bHentai\s*:", clean(heading.get_text(" ", strip=True)), re.I):
            continue
        anchor = heading.select_one("a[href]")
        if anchor:
            return same_site_url(anchor.get("href", ""), episode_url)
    raise RuntimeError("The selected video page does not contain its Hentai series link.")


def list_episodes(series_url: str) -> dict:
    series_url = same_site_url(series_url)
    session = _session()
    results, seen_pages, seen_episodes = [], set(), set()
    try:
        current = series_url
        while current and current not in seen_pages and len(seen_pages) < MAX_PAGES:
            current = same_site_url(current)
            seen_pages.add(current)
            response = session.get(current, timeout=TIMEOUT)
            response.raise_for_status()
            page_html = response.text
            for item in extract_cards(page_html, current):
                if item["url"] not in seen_episodes:
                    seen_episodes.add(item["url"])
                    results.append(item)
            current = next_page_url(page_html, current)
        return {"series_url": series_url, "count": len(results), "pages": len(seen_pages), "episodes": results}
    finally:
        session.close()


def extract_download_url(episode_url: str) -> dict:
    episode_url = same_site_url(episode_url)
    session = _session()
    try:
        response = session.get(episode_url, timeout=TIMEOUT)
        response.raise_for_status()
        soup = BeautifulSoup(response.text, "html.parser")
        button = soup.select_one("a.btn.btn-pink[href][download]") or soup.select_one("a.btn.btn-pink[href]")
        if not button:
            raise RuntimeError("The episode page does not contain the DOWNLOAD button.")
        media_url = urljoin(response.url, button.get("href", "").strip())
        parsed = urlparse(media_url)
        if parsed.scheme != "https" or not re.fullmatch(r"(?:www\.)?hentaigasm\.com|hgasm\d+\.com", parsed.hostname or "", re.I):
            raise RuntimeError("The DOWNLOAD button points to an unsupported media host.")
        return {"episode_url": episode_url, "download_url": media_url, "title": clean(soup.title.get_text(" ", strip=True) if soup.title else "")}
    finally:
        session.close()


def main() -> int:
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="action", required=True)
    search_parser = sub.add_parser("search")
    search_parser.add_argument("query")
    search_parser.add_argument("--screenshot", required=True)
    episodes_parser = sub.add_parser("episodes")
    episodes_parser.add_argument("episode_url")
    media_parser = sub.add_parser("media")
    media_parser.add_argument("episode_url")
    args = parser.parse_args()
    try:
        if args.action == "search":
            result = search(args.query, args.screenshot)
        elif args.action == "episodes":
            session = _session()
            try:
                episode_url = same_site_url(args.episode_url)
                response = session.get(episode_url, timeout=TIMEOUT)
                response.raise_for_status()
                series_url = extract_series_url(response.text, response.url)
            finally:
                session.close()
            result = list_episodes(series_url)
            result["selected_episode_url"] = episode_url
        else:
            result = extract_download_url(args.episode_url)
        print(json.dumps(result, ensure_ascii=False))
        return 0
    except Exception as exc:
        print("ERROR: " + str(exc), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
