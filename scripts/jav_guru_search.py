#!/usr/bin/env python3
"""Search JAV.GURU and capture the results grid."""
import argparse
import json
import re
import sys
from urllib.parse import quote_plus, urljoin, urlparse
from bs4 import BeautifulSoup
from playwright.sync_api import sync_playwright

BASE = "https://jav.guru"
ALLOWED = {"jav.guru", "www.jav.guru"}
UA = ("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")

def parse_results(html, page_url):
    soup = BeautifulSoup(html, "html.parser")
    root = soup.select_one("main#main") or soup.select_one("main.site-main") or soup
    results, seen = [], set()
    for card in root.select(".row .inside-article"):
        anchor = card.select_one(".grid1 h2 a[href]") or card.select_one(".imgg a[href]")
        if not anchor:
            continue
        url = urljoin(page_url, anchor.get("href", "").strip())
        parsed = urlparse(url)
        if parsed.scheme != "https" or parsed.hostname not in ALLOWED or url in seen:
            continue
        title_node = card.select_one(".grid1 h2 a[title]") or anchor
        title = re.sub(r"\s+", " ", (title_node.get("title") or title_node.get_text(" ", strip=True))).strip()
        image = card.select_one(".imgg img")
        thumbnail = ""
        if image:
            thumbnail = urljoin(page_url, (image.get("data-src") or image.get("data-lazy-src") or image.get("src") or "").strip())
        if title:
            seen.add(url)
            results.append({"title": title, "url": url, "thumbnail": thumbnail})
    return results

def search(query, page_number, screenshot_path):
    if not 1 <= page_number <= 100:
        raise ValueError("Invalid JAV.GURU search page.")
    encoded = quote_plus(query.strip())
    url = BASE + (f"/?s={encoded}" if page_number == 1 else f"/page/{page_number}/?s={encoded}")
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, args=["--no-sandbox", "--disable-dev-shm-usage"])
        try:
            page = browser.new_page(user_agent=UA, viewport={"width": 1440, "height": 1200}, device_scale_factor=1)
            response = page.goto(url, wait_until="domcontentloaded", timeout=60000)
            if response and response.status >= 400:
                raise RuntimeError(f"JAV.GURU returned HTTP {response.status}.")
            page.wait_for_timeout(3000)
            # Trigger lazy-loaded thumbnails before capturing the complete results grid.
            page.evaluate("""async () => {
              const root = document.querySelector("main#main") ||
                           document.querySelector("main.site-main");
              if (!root) return;
              const images = [...root.querySelectorAll(".inside-article img")];
              for (const img of images) {
                img.loading = "eager";
                img.scrollIntoView({block: "center", inline: "nearest"});
                await Promise.race([
                  new Promise(resolve => {
                    if (img.complete && img.naturalWidth > 0) return resolve();
                    img.addEventListener("load", resolve, {once: true});
                    img.addEventListener("error", resolve, {once: true});
                  }),
                  new Promise(resolve => setTimeout(resolve, 3500))
                ]);
              }
              window.scrollTo(0, 0);
              await new Promise(resolve => setTimeout(resolve, 500));
            }""")
            html = page.content()
            results = parse_results(html, page.url)
            screenshot = ""
            if results:
                target = page.locator("main#main").first
                if target.count():
                    target.screenshot(path=screenshot_path, timeout=60000)
                else:
                    page.screenshot(path=screenshot_path, full_page=True, timeout=60000)
                screenshot = screenshot_path
            soup = BeautifulSoup(html, "html.parser")
            pages = [int(a.get_text(strip=True)) for a in soup.select(".wp-pagenavi a.page, .nav-links a.page-numbers") if a.get_text(strip=True).isdigit()]
            return {"query": query, "page": page_number, "total_pages": max(pages, default=page_number), "results": results, "screenshot": screenshot}
        finally:
            browser.close()

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("query")
    parser.add_argument("--page", type=int, default=1)
    parser.add_argument("--screenshot", required=True)
    args = parser.parse_args()
    print(json.dumps(search(args.query, args.page, args.screenshot), ensure_ascii=False))

if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print("ERROR: " + str(exc), file=sys.stderr)
        sys.exit(1)
