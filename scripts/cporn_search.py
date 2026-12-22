import argparse
import json
import re
import sys
import time
from pathlib import Path
from urllib.parse import quote, urlparse
from playwright.sync_api import sync_playwright

UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
BASE = "https://www.cartoonporn.com"
ALLOWED_HOSTS = {"www.cartoonporn.com", "cartoonporn.com"}
CONTAINER = "#list_videos_videos_list_search_result_items"
CARD = ".item.thumb"

# Detect the exact age-verification control in the main document or any iframe.
AGE_VERIFY_SELECTOR = "button#agego-cta-verify"


def click_age_verification_if_present(page):
    clicked = False
    for frame in list(page.frames):
        try:
            buttons = frame.locator(AGE_VERIFY_SELECTOR)
            for index in range(buttons.count()):
                button = buttons.nth(index)
                if button.is_visible() and button.is_enabled():
                    button.click(timeout=2500)
                    clicked = True
                    page.wait_for_timeout(500)
        except Exception:
            # Frames can detach or navigate while the age gate is being handled.
            continue
    return clicked


def wait_for_results_and_age_gate(page, timeout_ms=45000):
    deadline = time.monotonic() + timeout_ms / 1000
    while time.monotonic() < deadline:
        click_age_verification_if_present(page)
        try:
            if page.locator(CONTAINER + " " + CARD).count() > 0:
                return
        except Exception:
            pass
        page.wait_for_timeout(300)
    raise TimeoutError("CartoonPorn search results did not appear after checking for the age-verification button.")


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
        try:
            page.goto(search_url, wait_until="domcontentloaded", timeout=60000)
            # Poll both the result list and the exact age-gate button. The button
            # may live in a cross-origin iframe, so inspect each Playwright frame.
            wait_for_results_and_age_gate(page, timeout_ms=45000)
            container = page.locator(CONTAINER)
            container.wait_for(state="visible", timeout=15000)
            page.wait_for_timeout(1200)

            # Trigger lazy loading all the way to the bottom before reading or
            # screenshotting the results, then capture the fully populated list.
            load_lazy_results(page, container)
            click_age_verification_if_present(page)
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
