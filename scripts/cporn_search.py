import argparse
import json
import re
import sys
from pathlib import Path
from urllib.parse import quote, urlparse
from playwright.sync_api import sync_playwright

UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
BASE = "https://www.cartoonporn.com"
ALLOWED_HOSTS = {"www.cartoonporn.com", "cartoonporn.com"}
CONTAINER = "#list_videos_videos_list_search_result_items"
CARD = ".item.thumb"

def slugify(value):
    normalized = " ".join(value.lower().split())
    if normalized == "step sis":
        return "step-sister"
    return re.sub(r"-+", "-", re.sub(r"[^a-z0-9]+", "-", normalized)).strip("-")

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("query")
    parser.add_argument("screenshot")
    args = parser.parse_args()
    shot = Path(args.screenshot).resolve()
    shot.parent.mkdir(parents=True, exist_ok=True)
    search_url = BASE + "/search/" + quote(slugify(args.query), safe="-") + "/"

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        context = browser.new_context(user_agent=UA, viewport={"width": 1365, "height": 950}, device_scale_factor=1)
        page = context.new_page()
        page.set_default_timeout(25000)
        try:
            page.goto(search_url, wait_until="domcontentloaded", timeout=60000)
            container = page.locator(CONTAINER)
            container.wait_for(state="visible", timeout=45000)
            page.wait_for_function("""selector => {
                const root = document.querySelector(selector);
                return !!root && root.querySelectorAll('.item.thumb').length > 0;
            }""", arg=CONTAINER, timeout=45000)
            page.wait_for_timeout(1200)
            # Force lazy thumbnails to load before capturing the complete results element.
            await_images = container.locator("img").evaluate_all("""imgs => Promise.all(imgs.map(img => {
                if (!img.getAttribute('src') && img.getAttribute('data-src')) img.src = img.getAttribute('data-src');
                return img.complete ? Promise.resolve() : new Promise(resolve => {
                    img.addEventListener('load', resolve, {once:true});
                    img.addEventListener('error', resolve, {once:true});
                    setTimeout(resolve, 5000);
                });
            }))""")
            rows = container.locator(CARD).evaluate_all("""cards => cards.map(card => {
                const anchor = card.querySelector('a.th') || card.querySelector('a[href]');
                const image = card.querySelector('img');
                return {
                    title: (card.querySelector('.tools .title')?.innerText || anchor?.getAttribute('title') || image?.alt || '').trim(),
                    url: anchor?.href || '',
                    image: image?.currentSrc || image?.getAttribute('data-src') || image?.src || '',
                    duration: (card.querySelector('.sticky .time')?.innerText || '').trim()
                };
            }).filter(item => item.title && item.url)""")
            results, seen = [], set()
            for item in rows:
                parsed = urlparse(item["url"])
                if parsed.scheme == "https" and parsed.hostname in ALLOWED_HOSTS and item["url"] not in seen:
                    seen.add(item["url"])
                    results.append(item)
            container.screenshot(path=str(shot), animations="disabled", timeout=30000)
            print(json.dumps({"screenshot": str(shot), "search_url": search_url, "results": results}, ensure_ascii=False))
        finally:
            context.close()
            browser.close()

if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print("CPORN search failed: " + str(exc), file=sys.stderr)
        sys.exit(1)
