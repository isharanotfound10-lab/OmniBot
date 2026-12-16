#!/usr/bin/env python3
"""Search HentaiFox and capture the visible search results."""
import argparse
import json
import sys
from pathlib import Path
from playwright.sync_api import sync_playwright

BASE = "https://hentaifox.com/"
UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"


def extract_results(page):
    return page.evaluate("""() => {
      const clean = s => (s || '').replace(/\\s+/g, ' ').trim();
      const links = [...document.querySelectorAll('a[href*="/gallery/"]')];
      const seen = new Set(), out = [];
      for (const a of links) {
        const u = new URL(a.href, location.href);
        if (u.origin !== location.origin || !/^\\/gallery\\/\\d+\\/?$/.test(u.pathname) || seen.has(u.href)) continue;
        seen.add(u.href);
        let card = a;
        for (let n = 0; n < 5 && card.parentElement; n++) {
          if (card.querySelector('img') && (card.innerText || '').trim().length > 8) card = card.parentElement;
          else break;
        }
        const img = card.querySelector('img');
        const title = clean(a.innerText || a.getAttribute('title') || a.querySelector('img')?.alt || img?.alt);
        const metadata = clean(card.innerText);
        if (title) out.push({title, url: u.href, metadata, cover: img?.currentSrc || img?.src || ''});
      }
      return out;
    }""")


def capture_results(page, screenshot_path):
    # Prefer the actual result-card grid. If the site's markup changes, fall back
    # to a full-page capture rather than waiting on a hard-coded <main> element.
    cards = page.locator('a[href*="/gallery/"]')
    if cards.count():
        root = cards.first
        for _ in range(5):
            parent = root.locator("xpath=..")
            try:
                count = parent.locator('a[href*="/gallery/"]').count()
            except Exception:
                break
            if count >= min(2, cards.count()):
                root = parent
            else:
                break
        try:
            root.screenshot(path=str(screenshot_path), animations="disabled", timeout=12000)
            return
        except Exception:
            pass
    page.screenshot(path=str(screenshot_path), full_page=True, animations="disabled", timeout=20000)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("query")
    parser.add_argument("--page", type=int, default=1)
    parser.add_argument("--screenshot", required=True)
    args = parser.parse_args()
    query = args.query.strip()
    if not query or args.page < 1 or args.page > 50:
        raise ValueError("Enter a search query and a valid page number.")
    shot = Path(args.screenshot).resolve()
    shot.parent.mkdir(parents=True, exist_ok=True)

    with sync_playwright() as p:
        browser = p.chromium.launch()
        try:
            page = browser.new_page(viewport={"width": 1440, "height": 1100}, user_agent=UA)
            page.goto(BASE, wait_until="domcontentloaded", timeout=60000)
            fields = page.locator('input[type="search"], input[name*="search" i], input[name="q"], input[name="s"], form input[type="text"]')
            field = None
            for i in range(min(fields.count(), 12)):
                item = fields.nth(i)
                try:
                    if item.is_visible() and item.is_enabled():
                        field = item
                        break
                except Exception:
                    continue
            if field is None:
                raise RuntimeError("Could not locate HentaiFox's search box; the site layout may have changed.")
            field.fill(query)
            field.press("Enter")
            page.wait_for_load_state("domcontentloaded", timeout=30000)
            page.wait_for_timeout(1200)

            for _ in range(args.page - 1):
                next_link = page.locator('a[rel="next"]:visible').first
                if not next_link.count():
                    raise RuntimeError("No further HentaiFox search page is available.")
                next_link.click()
                page.wait_for_load_state("domcontentloaded", timeout=30000)
                page.wait_for_timeout(700)

            results = extract_results(page)
            capture_results(page, shot)
            diagnostic = None if results else {
                "title": page.title(),
                "url": page.url,
                "message": "HentaiFox returned no gallery results for this search."
            }
        finally:
            browser.close()

    print(json.dumps({
        "query": query,
        "page": args.page,
        "results": results,
        "diagnostic": diagnostic,
        "screenshot": str(shot)
    }, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print("ERROR: " + str(exc), file=sys.stderr)
        sys.exit(1)
