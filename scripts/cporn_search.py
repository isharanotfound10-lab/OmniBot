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

# Click only the site's explicit age-verification continuation button when it
# appears. This opens the site's age-check flow; it does not solve or bypass it.
AGE_VERIFY_CLICKER = r"""() => {
    const selector = 'button#agego-cta-verify';
    const clickIfPresent = () => {
        for (const button of document.querySelectorAll(selector)) {
            if (!(button instanceof HTMLButtonElement) || button.disabled) continue;
            if (button.dataset.omnibotAgeVerifyClicked === '1') continue;
            button.dataset.omnibotAgeVerifyClicked = '1';
            button.click();
        }
    };
    const start = () => {
        clickIfPresent();
        const observer = new MutationObserver(clickIfPresent);
        observer.observe(document.documentElement, { childList: true, subtree: true });
    };
    if (document.documentElement) start();
    else document.addEventListener('DOMContentLoaded', start, { once: true });
}"""


def slugify(value):
    normalized = " ".join(value.lower().split())
    if normalized == "step sis":
        return "step-sister"
    return re.sub(r"-+", "-", re.sub(r"[^a-z0-9]+", "-", normalized)).strip("-")


def load_lazy_results(page, container):
    # Walk down the results area in viewport-sized steps so intersection-based
    # lazy loaders activate for cards and thumbnails near the bottom.
    page.evaluate("""async selector => {
        const root = document.querySelector(selector);
        if (!root) return;
        const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
        const step = Math.max(400, Math.floor(window.innerHeight * 0.75));
        let previousHeight = 0;
        let stableRounds = 0;

        for (let pass = 0; pass < 8; pass++) {
            const height = Math.max(
                document.documentElement.scrollHeight,
                document.body ? document.body.scrollHeight : 0,
                root.scrollHeight
            );
            for (let y = 0; y < height; y += step) {
                window.scrollTo(0, y);
                await pause(250);
            }
            window.scrollTo(0, height);
            await pause(900);

            const nextHeight = Math.max(
                document.documentElement.scrollHeight,
                document.body ? document.body.scrollHeight : 0,
                root.scrollHeight
            );
            if (nextHeight === previousHeight) stableRounds++;
            else stableRounds = 0;
            previousHeight = nextHeight;
            if (stableRounds >= 2) break;
        }

        // Return to the top so the screenshot starts at the first result.
        window.scrollTo(0, 0);
        await pause(500);
    }""", CONTAINER)

    # Resolve common lazy-image attributes and wait briefly for image requests.
    container.locator("img").evaluate_all("""imgs => {
        for (const img of imgs) {
            const lazy = img.getAttribute('data-src') ||
                         img.getAttribute('data-lazy-src') ||
                         img.getAttribute('data-original');
            if (lazy && (!img.getAttribute('src') || img.getAttribute('src').startsWith('data:'))) {
                img.src = lazy;
            }
            if (img.getAttribute('data-srcset') && !img.getAttribute('srcset')) {
                img.srcset = img.getAttribute('data-srcset');
            }
            img.loading = 'eager';
        }
    }""")
    container.locator("img").evaluate_all("""imgs => Promise.all(imgs.map(img => {
        if (img.complete) return Promise.resolve();
        return new Promise(resolve => {
            img.addEventListener('load', resolve, {once:true});
            img.addEventListener('error', resolve, {once:true});
            setTimeout(resolve, 7000);
        });
    }))""")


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
        # Click the age-verification continuation button whenever the page injects it.
        page.add_init_script(AGE_VERIFY_CLICKER)
        try:
            page.goto(search_url, wait_until="domcontentloaded", timeout=60000)
            container = page.locator(CONTAINER)
            container.wait_for(state="visible", timeout=45000)
            page.wait_for_function("""selector => {
                const root = document.querySelector(selector);
                return !!root && root.querySelectorAll('.item.thumb').length > 0;
            }""", arg=CONTAINER, timeout=45000)
            page.wait_for_timeout(1200)

            # Trigger lazy loading all the way to the bottom before reading or
            # screenshotting the results, then capture the fully populated list.
            load_lazy_results(page, container)
            page.wait_for_timeout(700)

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
