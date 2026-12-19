import argparse
import json
import re
from urllib.parse import quote, urljoin
from playwright.sync_api import sync_playwright

BASE = "https://javhd.today"

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("query")
    parser.add_argument("--page", type=int, default=1)
    parser.add_argument("--screenshot", required=True)
    args = parser.parse_args()

    search_url = f"{BASE}/search/video/?s={quote(args.query)}&page={max(1, args.page)}"
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1440, "height": 1100})
        page = context.new_page()
        try:
            page.goto(search_url, wait_until="domcontentloaded", timeout=60000)
            page.locator("#search-results li").first.wait_for(state="attached", timeout=25000)
            results = page.locator("#search-results li").evaluate_all("""els => els.map(li => {
                const a = li.querySelector('a.thumbnail');
                const img = li.querySelector('.video-thumb img');
                const duration = li.querySelector('.video-overlay.badge.transparent');
                return {
                    title: (li.querySelector('.video-title')?.innerText || a?.getAttribute('title') || '').trim(),
                    url: a?.href || '',
                    thumbnail: img?.src || '',
                    duration: (duration?.innerText || '').replace(/^HD\\s*/i, '').trim()
                };
            }).filter(x => x.title && x.url)""")
            clean = []
            for item in results:
                if not item["url"].startswith(BASE + "/"):
                    continue
                item["title"] = re.sub(r"\\s+", " ", item["title"])
                item["thumbnail"] = item["thumbnail"] if item["thumbnail"].startswith("https://") else ""
                clean.append(item)
            # Scroll through the result list so lazy-loaded thumbnails are requested.
            page.evaluate("""async () => {
                const root = document.querySelector('#search-results');
                if (root) {
                    const step = Math.max(500, Math.floor(window.innerHeight * 0.75));
                    for (let y = 0; y < root.scrollHeight; y += step) {
                        window.scrollTo(0, root.offsetTop + y);
                        await new Promise(resolve => setTimeout(resolve, 120));
                    }
                    window.scrollTo(0, root.offsetTop + root.scrollHeight);
                }
            }""")
            page.wait_for_timeout(5000)
            page.locator("#search-results").screenshot(path=args.screenshot, timeout=30000)
            print(json.dumps({"query": args.query, "page": args.page, "results": clean, "screenshot": args.screenshot}))
        finally:
            context.close()
            browser.close()

if __name__ == "__main__":
    main()
