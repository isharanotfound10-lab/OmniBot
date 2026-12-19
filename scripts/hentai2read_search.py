#!/usr/bin/env python3
"""Search Hentai2Read and capture only the genuine comic-result grid."""
import argparse
import json
import re
import sys
from pathlib import Path
from urllib.parse import urlencode

from playwright.sync_api import sync_playwright, TimeoutError as PlaywrightTimeoutError

BASE = "https://hentai2read.com"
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
        raise ValueError("Invalid Hentai2Read search page.")

    params = {"q": query}
    if args.page > 1:
        params["page"] = str(args.page)
    url = f"{BASE}/search?{urlencode(params)}"
    screenshot = Path(args.screenshot).expanduser().resolve()
    screenshot.parent.mkdir(parents=True, exist_ok=True)

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        try:
            page = browser.new_page(
                viewport={"width": 1440, "height": 1200},
                device_scale_factor=1,
                user_agent=UA,
            )
            page.goto(url, wait_until="domcontentloaded", timeout=60000)

            # Hentai2Read may show an age-confirmation overlay before results.
            age_button = page.get_by_role("button", name=re.compile(r"I am 18 or older", re.I))
            try:
                if age_button.count() and age_button.first.is_visible():
                    age_button.first.click(timeout=5000)
            except Exception:
                pass

            try:
                page.wait_for_selector('article[data-card="true"]', timeout=30000)
            except PlaywrightTimeoutError:
                pass
            page.wait_for_timeout(900)

            data = page.evaluate("""() => {
              const clean = value => (value || '').replace(/\s+/g, ' ').trim();
              // Remove sponsored/native promotion cards before extracting or capturing.
              document.querySelectorAll('article[data-promo-slot], article[rel~="sponsored"], [data-native]').forEach(node => node.remove());
              const cards = [...document.querySelectorAll('article[data-card="true"]')];
              const seen = new Set();
              const results = [];
              for (const card of cards) {
                // The first link in a card is the cover link; its visible text is
                // page count, rating and view count. The actual title is the h3 link.
                const titleLink = card.querySelector('h3 a[href], h2 a[href]');
                const coverLink = card.querySelector('a[href^="/original/"], a[href^="/doujinshi/"], a[href^="/imageset/"]');
                const resultLink = titleLink || coverLink;
                if (!resultLink) continue;
                const href = new URL(resultLink.getAttribute('href'), location.origin);
                if (href.origin !== location.origin) continue;
                const title = clean(
                  titleLink?.innerText ||
                  titleLink?.getAttribute('title') ||
                  card.querySelector('img[alt]')?.alt ||
                  resultLink.getAttribute('title')
                );
                if (!title || seen.has(href.href)) continue;
                seen.add(href.href);
                const image = card.querySelector('img');
                const text = clean(card.innerText);
                const pages = text.match(/\b(\d+)\s+pages?\b/i);
                const artist = card.querySelector('p a[href*="/artist/"]');
                results.push({
                  title,
                  url: href.href,
                  cover: image?.currentSrc || image?.src || '',
                  pages: pages ? Number(pages[1]) : null,
                  artist: clean(artist?.innerText || '')
                });
              }
              const root = cards[0]?.parentElement || null;
              return {
                results,
                containerFound: Boolean(root),
                count: cards.length,
                screenshotSelector: root ? 'article[data-card="true"]' : null
              };
            }""")

            # Capture only the result grid. Never screenshot the full page, which may
            # contain ad placements outside the grid.
            if data["results"]:
                root = page.locator('article[data-card="true"]').first.locator("xpath=..")
                try:
                    page.evaluate("""async () => {
                      const root = document.querySelector('article[data-card="true"]')?.parentElement;
                      if (!root) return;
                      root.querySelectorAll('article[data-promo-slot], [data-native], [rel~="sponsored"]').forEach(n => n.remove());
                      const images = [...root.querySelectorAll('article[data-card="true"] img')];
                      for (const img of images) {
                        img.loading = 'eager';
                        img.scrollIntoView({block: 'center'});
                        await Promise.race([
                          new Promise(resolve => {
                            if (img.complete && img.naturalWidth > 0) return resolve();
                            img.addEventListener('load', resolve, {once:true});
                            img.addEventListener('error', resolve, {once:true});
                          }),
                          new Promise(resolve => setTimeout(resolve, 3500))
                        ]);
                      }
                      window.scrollTo(0, 0);
                      await new Promise(resolve => setTimeout(resolve, 500));
                    }""")
                    root.screenshot(path=str(screenshot), animations="disabled")
                except Exception:
                    page.locator('article[data-card="true"]').first.screenshot(path=str(screenshot), animations="disabled")
            else:
                # Diagnostic screenshot is limited to the page content, not a full-page capture.
                main = page.locator("main").first
                if main.count():
                    main.screenshot(path=str(screenshot), animations="disabled")
                else:
                    page.screenshot(path=str(screenshot), animations="disabled")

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
