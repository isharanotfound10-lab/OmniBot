"""Reusable primitives for paginated website search adapters.

A site adapter supplies its URL pattern, allowed hosts, and CSS selectors; this
module handles URL validation, result-card extraction, pagination, and page
collection without assuming a particular site's markup.
"""
from __future__ import annotations

from urllib.parse import quote_plus, urljoin, urlparse

from bs4 import BeautifulSoup


def clean_text(value: str | None) -> str:
    import re
    return re.sub(r"\s+", " ", value or "").strip()


def validate_site_url(value: str, *, base_url: str, allowed_hosts: set[str]) -> str:
    url = urljoin(base_url, value)
    parsed = urlparse(url)
    hosts = {host.lower() for host in allowed_hosts}
    if parsed.scheme != "https" or (parsed.hostname or "").lower() not in hosts:
        raise ValueError("The page link is outside this site's allowed hosts.")
    return url


def make_search_url(base_url: str, query: str, path_pattern: str) -> str:
    query = clean_text(query)
    if not query:
        raise ValueError("Enter a search query.")
    return base_url.rstrip("/") + path_pattern.format(query=quote_plus(query))


def extract_grid_items(
    html: str,
    page_url: str,
    *,
    base_url: str,
    allowed_hosts: set[str],
    selectors: dict[str, str],
) -> list[dict]:
    soup = BeautifulSoup(html, "html.parser")
    container = soup.select_one(selectors["container"])
    if not container:
        return []
    results, seen = [], set()
    for card in container.select(selectors["card"]):
        anchor = card.select_one(selectors["link"])
        if not anchor:
            continue
        try:
            url = validate_site_url(anchor.get("href", ""), base_url=page_url or base_url, allowed_hosts=allowed_hosts)
        except ValueError:
            continue
        if url in seen:
            continue
        seen.add(url)
        title_node = card.select_one(selectors["title"])
        image = card.select_one(selectors["image"])
        title = clean_text(
            (title_node.get("title") if title_node else "")
            or (title_node.get_text(" ", strip=True) if title_node else "")
            or anchor.get("title")
            or (image.get("alt") if image else "")
        )
        if not title:
            continue
        thumbnail = ""
        if image:
            thumbnail = (
                image.get("data-src") or image.get("data-lazy-src")
                or image.get("src") or ""
            )
            if thumbnail:
                thumbnail = urljoin(page_url, thumbnail)
        results.append({"title": title, "url": url, "thumbnail": thumbnail})
    return results


def find_next_page(
    html: str,
    page_url: str,
    *,
    base_url: str,
    allowed_hosts: set[str],
    selectors: tuple[str, ...],
) -> str | None:
    soup = BeautifulSoup(html, "html.parser")
    for selector in selectors:
        for anchor in soup.select(selector):
            try:
                return validate_site_url(
                    anchor.get("href", ""), base_url=page_url or base_url,
                    allowed_hosts=allowed_hosts
                )
            except ValueError:
                continue
    return None


def collect_paginated_pages(
    start_url: str,
    *,
    fetch_html,
    extract_items,
    extract_next,
    max_pages: int = 50,
) -> tuple[list[dict], int]:
    """Collect deduplicated items in relevance order until pagination ends."""
    current = start_url
    seen_pages: set[str] = set()
    seen_items: set[str] = set()
    items: list[dict] = []
    while current and current not in seen_pages and len(seen_pages) < max_pages:
        seen_pages.add(current)
        html = fetch_html(current)
        for item in extract_items(html, current):
            if item["url"] not in seen_items:
                seen_items.add(item["url"])
                items.append(item)
        current = extract_next(html, current)
    return items, len(seen_pages)
