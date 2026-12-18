#!/usr/bin/env python3
"""Search Eporner tags, capture #vidresults, and return numbered video metadata."""
import argparse
import json
import sys
from pathlib import Path
from urllib.parse import quote

from playwright.sync_api import sync_playwright

BASE_URL = "https://www.eporner.com"


def search_url(query):
    slug = "-".join(query.strip().split())
    if not slug:
        raise ValueError("Search query cannot be empty.")
    return BASE_URL + "/tag/" + quote(slug, safe="-_") + "/"


def extract_results(page):
    return page.evaluate("""() => {
        const root = document.querySelector('#vidresults');
        if (!root) return [];
        const seen = new Set();
        const results = [];
        for (const card of root.querySelectorAll('.mb')) {
            const anchor = card.querySelector('.mbtit a[href]');
            if (!anchor) continue;
            const title = (anchor.innerText || anchor.textContent || '').trim();
            const durationNode = card.querySelector('.mbtim');
            const duration = (durationNode?.innerText || durationNode?.textContent || '').trim();
            let parsed;
            try { parsed = new URL(anchor.getAttribute('href'), location.href); }
            catch { continue; }
            if (parsed.protocol !== 'https:' ||
                !['eporner.com', 'www.eporner.com'].includes(parsed.hostname)) continue;
            const url = parsed.href;
            if (!title || seen.has(url)) continue;
            seen.add(url);
            results.push({ title, duration, url });
        }
        return results;
    }""")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("query")
    parser.add_argument("--screenshot", required=True)
    args = parser.parse_args()
    screenshot = Path(args.screenshot).resolve()
    screenshot.parent.mkdir(parents=True, exist_ok=True)

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            headless=True,
            args=["--no-sandbox", "--disable-dev-shm-usage"]
        )
        context = browser.new_context(
            user_agent=("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
                        "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"),
            viewport={"width": 1365, "height": 900},
            device_scale_factor=1
        )
        page = context.new_page()
        page.set_default_timeout(20000)
        try:
            page.goto(search_url(args.query), wait_until="domcontentloaded", timeout=60000)
            results_root = page.locator("#vidresults")
            results_root.wait_for(state="attached", timeout=30000)
            results_root.scroll_into_view_if_needed(timeout=10000)
            page.locator("#vidresults img").evaluate_all("""images => {
                for (const image of images) {
                    const lazy = image.getAttribute('data-src') || image.getAttribute('data-original');
                    if (lazy && (!image.getAttribute('src') || image.getAttribute('src').startsWith('data:'))) {
                        image.setAttribute('src', lazy);
                    }
                    image.loading = 'eager';
                }
            }""")
            page.wait_for_timeout(5000)
            try:
                page.wait_for_function("""() => {
                    const images = [...(document.querySelector('#vidresults')?.querySelectorAll('img') || [])];
                    return images.every(image => image.complete || !image.getAttribute('src'));
                }""", timeout=5000)
            except Exception:
                pass
            results = extract_results(page)
            results_root.screenshot(path=str(screenshot), animations="disabled", timeout=30000)
            print(json.dumps({
                "query": args.query,
                "final_url": page.url,
                "results": results,
                "screenshot": str(screenshot)
            }, ensure_ascii=False), flush=True)
        finally:
            context.close()
            browser.close()


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print("ERROR: " + str(error), file=sys.stderr, flush=True)
        sys.exit(1)
