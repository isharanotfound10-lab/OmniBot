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
from universal_site_engine import (
    clean_text, collect_paginated_pages, extract_grid_items, find_next_page,
    make_search_url, validate_site_url,
)

BASE = "https://hentaigasm.com"
USER_AGENT = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
TIMEOUT = (20, 45)
MAX_PAGES = 50


def clean(value: str | None) -> str:
    return clean_text(value)


def same_site_url(value: str, base: str = BASE) -> str:
    return validate_site_url(
        value, base_url=base, allowed_hosts={"hentaigasm.com", "www.hentaigasm.com"}
    )


def build_search_url(query: str) -> str:
    return make_search_url(BASE, query, "/?s={query}")


GRID_SELECTORS = {
    "container": ".loop-content.switchable-view.grid-small",
    "card": ".item",
    "link": ".thumb a.clip-link[href], a.clip-link[href]",
    "title": ".data h2.title a, h2.title a, h2 a",
    "image": ".thumb img, img",
}
NEXT_SELECTORS = (
    'a[rel="next"][href]', "a.next[href]", ".pagination a.next[href]",
    ".wp-pagenavi a.nextpostslink[href]", ".page-numbers.next[href]",
)


def diagnose_grid(html: str, page_url: str = BASE) -> dict:
    """Return selector and URL-validation counts only; never expose page content."""
    soup = BeautifulSoup(html, "html.parser")
    container = soup.select_one(
        ".loop-content.switchable-view.grid-small, .loop-content, "
        ".switchable-view.grid-small, .switchable-view, main"
    ) or soup
    cards = container.select(".item, article, .video, [class*='video-item'], [class*='loop-item']")
    counts = {
        "container_found": container is not soup,
        "card_count": len(cards),
        "cards_with_clip_link": 0,
        "cards_with_any_link": 0,
        "cards_with_title": 0,
        "https_site_links": 0,
        "http_site_links": 0,
        "relative_links": 0,
        "offsite_or_invalid_links": 0,
    }
    for card in cards:
        clip = card.select_one("a.clip-link[href]")
        anchors = card.select("a[href]")
        if clip:
            counts["cards_with_clip_link"] += 1
        if anchors:
            counts["cards_with_any_link"] += 1
        title = card.select_one(
            ".data h2.title a, h2.title a, h2 a, h3 a, "
            ".title a, [class*='title'] a"
        )
        image = card.select_one("img")
        if ((title and (title.get("title") or title.get_text(" ", strip=True)))
                or (clip and clip.get("title"))
                or (image and image.get("alt"))):
            counts["cards_with_title"] += 1
        anchor = clip or (anchors[0] if anchors else None)
        if not anchor:
            continue
        raw = (anchor.get("href") or "").strip()
        parsed_raw = urlparse(raw)
        if not parsed_raw.scheme and not parsed_raw.netloc:
            counts["relative_links"] += 1
        absolute = urljoin(page_url, raw)
        parsed = urlparse(absolute)
        host = (parsed.hostname or "").lower()
        if host in {"hentaigasm.com", "www.hentaigasm.com"} and parsed.scheme == "https":
            counts["https_site_links"] += 1
        elif host in {"hentaigasm.com", "www.hentaigasm.com"} and parsed.scheme == "http":
            counts["http_site_links"] += 1
        else:
            counts["offsite_or_invalid_links"] += 1
    return counts


def extract_cards(html: str, page_url: str, diagnostics: dict | None = None) -> list[dict]:
    soup = BeautifulSoup(html, "html.parser")
    container = soup.select_one(
        ".loop-content.switchable-view.grid-small, .loop-content, "
        ".switchable-view.grid-small, .switchable-view"
    )
    stats = {
        "parser_container_found": bool(container),
        "parser_cards": 0,
        "parser_clip_links": 0,
        "parser_links_selected": 0,
        "parser_allowed_site_urls": 0,
        "parser_titles_found": 0,
        "parser_duplicates": 0,
        "parser_results": 0,
    }
    if not container:
        if diagnostics is not None:
            diagnostics.update(stats)
        return []

    cards = container.select(
        ".item, article, .video, [class*='video-item'], [class*='loop-item']"
    )
    if not cards:
        cards = container.select(".thumb")
    stats["parser_cards"] = len(cards)
    results, seen = [], set()
    for card in cards:
        anchor = card.select_one("a.clip-link[href]")
        if anchor:
            stats["parser_clip_links"] += 1
        if not anchor:
            anchor = next(
                (a for a in card.select("a[href]")
                 if a.get("href") and
                 not a.get("href", "").strip().lower().startswith(("#", "javascript:", "mailto:"))),
                None,
            )
        if not anchor:
            continue
        stats["parser_links_selected"] += 1
        try:
            url = urljoin(page_url or BASE, anchor.get("href", "").strip())
            parsed = urlparse(url)
            host = (parsed.hostname or "").lower()
            if host not in {"hentaigasm.com", "www.hentaigasm.com"} or parsed.scheme not in {"http", "https"}:
                continue
            stats["parser_allowed_site_urls"] += 1
            if parsed.scheme == "http":
                url = parsed._replace(scheme="https").geturl()
        except (TypeError, ValueError):
            continue
        if url in seen:
            stats["parser_duplicates"] += 1
            continue
        title_node = card.select_one(
            ".data h2.title a, h2.title a, h2 a, h3 a, "
            ".title a, [class*='title'] a"
        )
        image = card.select_one("img")
        title = clean(
            (title_node.get("title") if title_node else "")
            or (title_node.get_text(" ", strip=True) if title_node else "")
            or anchor.get("title")
            or (image.get("alt") if image else "")
        )
        if not title:
            continue
        title = re.sub(r"^\s*permalink\s+to\s*", "", title, flags=re.I).strip()
        stats["parser_titles_found"] += 1
        seen.add(url)
        thumbnail = ""
        if image:
            thumbnail = (
                image.get("data-src") or image.get("data-lazy-src")
                or image.get("src") or ""
            )
            if thumbnail:
                thumbnail = urljoin(page_url, thumbnail)
        results.append({"title": title, "url": url, "thumbnail": thumbnail})
    stats["parser_results"] = len(results)
    if diagnostics is not None:
        diagnostics.update(stats)
    return results


def next_page_url(html: str, page_url: str) -> str | None:
    return find_next_page(
        html, page_url, base_url=BASE,
        allowed_hosts={"hentaigasm.com", "www.hentaigasm.com"},
        selectors=NEXT_SELECTORS,
    )


def _session() -> requests.Session:
    session = requests.Session()
    session.headers.update({
        "User-Agent": USER_AGENT,
        "Accept-Language": "en-US,en;q=0.9",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    })
    return session


def dismiss_age_gate(page) -> bool:
    # Find a visible, enabled button/link whose own label contains an age-18
    # confirmation, rather than relying on one exact phrase.
    try:
        clicked = page.evaluate("""() => {
          const visible = el => {
            const style = getComputedStyle(el);
            const rect = el.getBoundingClientRect();
            return style.display !== 'none' && style.visibility !== 'hidden' &&
              Number(style.opacity || 1) > 0 && rect.width > 0 && rect.height > 0;
          };
          const controls = [...document.querySelectorAll(
            'button, a, input[type="button"], input[type="submit"], [role="button"]'
          )];
          const button = controls.find(el => {
            if (!visible(el) || el.disabled) return false;
            const label = [
              el.innerText, el.value, el.getAttribute('aria-label'),
              el.getAttribute('title')
            ].filter(Boolean).join(' ').replace(/\\s+/g, ' ').trim();
            return /18/.test(label) &&
              /(yes|agree|accept|confirm|continue|enter|verify|over|older|adult|i am|i'm)/i.test(label);
          });
          if (!button) return false;
          button.click();
          return true;
        }""")
        if clicked:
            page.wait_for_load_state("domcontentloaded", timeout=10000)
            page.wait_for_timeout(700)
        return bool(clicked)
    except Exception:
        return False


def search(query: str, screenshot_path: str, page_number: int = 1) -> dict:
    if not 1 <= page_number <= MAX_PAGES:
        raise ValueError("Invalid HentaiGasm search page.")
    first_url = build_search_url(query)
    target_url = first_url
    screenshot_saved = False
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            headless=True, args=["--no-sandbox", "--disable-dev-shm-usage"]
        )
        try:
            page = browser.new_page(
                user_agent=USER_AGENT, viewport={"width": 1440, "height": 1100}
            )
            # Establish the adult-confirmation session before searching.
            page.goto(BASE, wait_until="domcontentloaded", timeout=60000)
            dismiss_age_gate(page)

            def fetch_html(url: str) -> str:
                nonlocal screenshot_saved
                response = page.goto(url, wait_until="domcontentloaded", timeout=60000)
                if dismiss_age_gate(page):
                    response = page.goto(url, wait_until="domcontentloaded", timeout=60000)
                    dismiss_age_gate(page)
                if response and response.status >= 400:
                    if response.status == 404:
                        return ""
                    raise RuntimeError(f"HentaiGasm search returned HTTP {response.status}.")
                try:
                    page.locator(GRID_SELECTORS["container"]).first.wait_for(
                        state="visible", timeout=20000
                    )
                except Exception:
                    raise RuntimeError(
                        "The HentaiGasm search results container was not found after checking the 18+ confirmation. The age-gate wording may differ or the site layout may have changed."
                    )
                # Some result grids hydrate after DOMContentLoaded. Give their
                # cards a short chance to appear before parsing the final DOM.
                page.wait_for_timeout(1500)
                return page.content()

            parser_diagnostics = {}

            def extract_search_cards(html: str, page_url: str) -> list[dict]:
                return extract_cards(html, page_url, parser_diagnostics)

            pages = []
            html = ""
            for index in range(page_number):
                html = fetch_html(target_url)
                if not html:
                    break
                pages.append(target_url)
                if index < page_number - 1:
                    following = next_page_url(html, target_url)
                    if not following:
                        html = ""
                        break
                    target_url = following
            results = extract_search_cards(html, target_url) if html else []
            if html and results:
                page.locator(GRID_SELECTORS["container"]).first.screenshot(
                    path=screenshot_path, timeout=30000
                )
                screenshot_saved = True
            output = {
                "query": clean(query),
                "page": page_number,
                "count": len(results),
                "pages": pages,
                "results": results,
                "screenshot": screenshot_path if screenshot_saved else "",
            }
            if not results:
                # Safe diagnostics: structural counts/classes only. No page
                # text, titles, thumbnail URLs, or media content are logged.
                output["diagnostics"] = diagnose_grid(page.content(), page.url)
                output["diagnostics"].update(parser_diagnostics)
            return output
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
    try:
        def fetch_html(url: str) -> str:
            response = session.get(url, timeout=TIMEOUT)
            response.raise_for_status()
            return response.text

        episodes, pages = collect_paginated_pages(
            series_url,
            fetch_html=fetch_html,
            extract_items=extract_cards,
            extract_next=next_page_url,
            max_pages=MAX_PAGES,
        )
        return {"series_url": series_url, "count": len(episodes), "pages": pages, "episodes": episodes}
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
    search_parser.add_argument("--page", type=int, default=1)
    episodes_parser = sub.add_parser("episodes")
    episodes_parser.add_argument("episode_url")
    media_parser = sub.add_parser("media")
    media_parser.add_argument("episode_url")
    args = parser.parse_args()
    try:
        if args.action == "search":
            result = search(args.query, args.screenshot, args.page)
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
