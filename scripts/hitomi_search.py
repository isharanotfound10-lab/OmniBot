#!/usr/bin/env python3
"""Search one Hitomi.la results page and capture its complete results element."""
import argparse
import json
import re
import sys
from pathlib import Path
from urllib.parse import quote

from playwright.sync_api import sync_playwright, TimeoutError as PlaywrightTimeoutError

BASE = "https://hitomi.la"
UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"


def clean(value):
    return re.sub(r"\s+", " ", value or "").strip()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("query")
    parser.add_argument("--page", type=int, default=1)
    parser.add_argument("--screenshot", required=True)
    args = parser.parse_args()

    query = args.query.strip()
    if not query:
        raise ValueError("Enter a search query.")
    if args.page < 1 or args.page > 100:
        raise ValueError("Invalid Hitomi search page.")

    url = f"{BASE}/search.html?{quote(query, safe='')}#{args.page}"
    screenshot = Path(args.screenshot).expanduser().resolve()
    screenshot.parent.mkdir(parents=True, exist_ok=True)

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        try:
            page = browser.new_page(
                viewport={"width": 1440, "height": 1100},
                device_scale_factor=1,
                user_agent=UA,
            )
            page.goto(url, wait_until="domcontentloaded", timeout=60000)

            # Hitomi builds its search cards client-side inside .gallery-content.
            try:
                page.wait_for_selector(".gallery-content", timeout=25000)
            except PlaywrightTimeoutError:
                pass
            try:
                page.wait_for_function(
                    "() => document.querySelectorAll('.gallery-content h1 a[href], .gallery-content a[href]').length > 0",
                    timeout=20000,
                )
            except PlaywrightTimeoutError:
                pass
            page.wait_for_timeout(1000)

            data = page.evaluate("""() => {
              const root = document.querySelector('.gallery-content') ||
                           document.querySelector('#galleries') ||
                           document.querySelector('main') ||
                           document.querySelector('#content');
              if (!root) return {results: [], containerFound: false};

              const clean = value => (value || '').replace(/\\s+/g, ' ').trim();
              const seen = new Set();
              const results = [];
              const cards = [...root.children].length ? [...root.children] :
                [...root.querySelectorAll('.gallery, .gallery-card, article')];

              for (const card of cards) {
                const titleLink = card.querySelector('h1 a[href], h2 a[href], a[href]');
                if (!titleLink) continue;
                const href = new URL(titleLink.getAttribute('href'), location.href);
                if (!/(?:galleries|reader|manga|doujinshi|cg|gamecg|anime|imageset)/i.test(href.pathname) ||
                    !/\\d+\\.html$/i.test(href.pathname)) continue;
                const idMatch = href.pathname.match(/(\\d+)\\.html$/);
                if (!idMatch || seen.has(idMatch[1])) continue;
                const heading = card.querySelector('h1, h2');
                const image = card.querySelector('img');
                const title = clean(heading?.innerText || titleLink.innerText ||
                  titleLink.getAttribute('title') || image?.alt || image?.title);
                if (!title) continue;
                seen.add(idMatch[1]);
                results.push({id: idMatch[1], url: href.href, title});
              }

              if (!results.length) {
                for (const a of root.querySelectorAll('a[href]')) {
                  const href = new URL(a.getAttribute('href'), location.href);
                  if (!/(?:galleries|reader|manga|doujinshi|cg|gamecg|anime|imageset)/i.test(href.pathname) ||
                      !/\\d+\\.html$/i.test(href.pathname)) continue;
                  const idMatch = href.pathname.match(/(\\d+)\\.html$/);
                  if (!idMatch || seen.has(idMatch[1])) continue;
                  const card = a.closest('.gallery, .gallery-card, article, li, div') || a.parentElement;
                  const heading = card?.querySelector('h1, h2');
                  const image = card?.querySelector('img');
                  const title = clean(heading?.innerText || a.innerText || a.title || image?.alt || image?.title);
                  if (!title) continue;
                  seen.add(idMatch[1]);
                  results.push({id: idMatch[1], url: href.href, title});
                }
              }
              return {results, containerFound: true};
            }""")

            root = page.locator(".gallery-content").first
            if root.count() == 0:
                root = page.locator("#galleries, main, #content").first
            if root.count() and root.is_visible():
                # Hitomi lazy-loads gallery thumbnails as they enter the viewport.
                # Visit each image before capturing the whole results container.
                page.evaluate("""async (selector) => {
                  const root = document.querySelector(selector);
                  if (!root) return;
                  const images = [...root.querySelectorAll('img')];
                  for (const img of images) {
                    img.loading = 'eager';
                    img.scrollIntoView({block: 'center', inline: 'nearest'});
                    await Promise.race([
                      new Promise(resolve => {
                        if (img.complete && img.naturalWidth > 0) return resolve();
                        img.addEventListener('load', resolve, {once: true});
                        img.addEventListener('error', resolve, {once: true});
                      }),
                      new Promise(resolve => setTimeout(resolve, 4000))
                    ]);
                  }
                  window.scrollTo(0, 0);
                  await new Promise(resolve => setTimeout(resolve, 900));
                }""", ".gallery-content" if page.locator(".gallery-content").count() else "#galleries, main, #content")
                # Wait briefly for any remaining image requests before screenshot.
                page.wait_for_timeout(1200)
                root.screenshot(path=str(screenshot), animations="disabled")
            else:
                page.screenshot(path=str(screenshot), full_page=True)

            diagnostic = None
            if not data["results"]:
                try:
                    body_text = page.locator("body").inner_text(timeout=5000)
                except Exception:
                    body_text = ""
                diagnostic = {
                    "title": page.title(),
                    "final_url": page.url,
                    "body": clean(body_text[:700]),
                    "container_found": data["containerFound"],
                }
        finally:
            browser.close()

    print(json.dumps({
        "query": query,
        "page": args.page,
        "url": url,
        "results": data["results"],
        "diagnostic": diagnostic,
        "screenshot": str(screenshot),
    }, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print("ERROR: " + str(exc), file=sys.stderr)
        sys.exit(1)
