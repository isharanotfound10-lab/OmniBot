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
    return re.sub(r"\\s+", " ", value or "").strip()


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
        page = browser.new_page(
            viewport={"width": 1440, "height": 1100},
            device_scale_factor=1,
            user_agent=UA,
        )
        page.goto(url, wait_until="domcontentloaded", timeout=60000)
        try:
            page.wait_for_selector('a[href*="/galleries/"][href$=".html"]', timeout=35000)
        except PlaywrightTimeoutError:
            page.screenshot(path=str(screenshot), full_page=True)
            browser.close()
            print(json.dumps({"query": query, "page": args.page, "url": url, "results": [], "screenshot": str(screenshot)}))
            return

        page.wait_for_timeout(1200)
        links = page.locator('a[href*="/galleries/"][href$=".html"]').evaluate_all("""els => {
          const seen = new Set();
          return els.map(a => {
            const href = new URL(a.getAttribute('href'), location.href).href;
            const id = (href.match(/(\\d+)\\.html(?:$|[?#])/) || [])[1];
            if (!id || seen.has(id)) return null;
            seen.add(id);
            const card = a.closest('.gallery, .gallery-content, .gallery-card, article, li') || a.parentElement;
            const image = card?.querySelector('img');
            const title = (a.getAttribute('title') || a.innerText || image?.getAttribute('alt') || image?.getAttribute('title') || card?.innerText || '').trim();
            return {id, url: href, title: title.replace(/\\s+/g, ' ')};
          }).filter(x => x && x.title);
        }""")

        # Capture the lowest common ancestor that contains all gallery links,
        # which keeps the screenshot focused on the results rather than the page chrome.
        element = page.evaluate_handle("""() => {
          const links = [...document.querySelectorAll('a[href*="/galleries/"][href$=".html"]')];
          if (!links.length) return document.querySelector('main') || document.querySelector('#content') || document.body;
          let node = links[0];
          while (node && !links.every(link => node.contains(link))) node = node.parentElement;
          if (!node || node === document.body || node === document.documentElement) {
            node = document.querySelector('#galleries, #content, main, .content') || document.body;
          }
          return node;
        }""").as_element()
        if element:
            element.screenshot(path=str(screenshot), animations="disabled")
        else:
            page.screenshot(path=str(screenshot), full_page=True)

        browser.close()
    print(json.dumps({
        "query": query,
        "page": args.page,
        "url": url,
        "results": links,
        "screenshot": str(screenshot),
    }, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print("ERROR: " + str(exc), file=sys.stderr)
        sys.exit(1)
