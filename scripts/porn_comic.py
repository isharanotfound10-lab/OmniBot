#!/usr/bin/env python3
import json
import re
import sys
import time
import zipfile
from pathlib import Path
from urllib.parse import urljoin, urlparse
from playwright.sync_api import sync_playwright

BASE = "https://www.porn-comic.com/"
ALLOWED_IMAGE_ROOT = "acgnngca.com"

def clean_name(value):
    value = re.sub(r'[<>:"/\\\\|?*\x00-\x1f]+', " ", value or "")
    value = re.sub(r"\\s+", " ", value).strip(" .")
    return (value[:150] or "porn-comic-gallery")

def valid_site_url(value):
    parsed = urlparse(value)
    return parsed.scheme == "https" and parsed.hostname in {"porn-comic.com", "www.porn-comic.com"}

def accept_gate(page):
    button = page.locator('button.btn.btn-primary[onclick="set_agree_cover(1)"]')
    try:
        if button.is_visible(timeout=1200):
            button.click()
            page.wait_for_timeout(900)
    except Exception:
        pass

def search(query, screenshot_path):
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1440, "height": 1100}, device_scale_factor=1)
        page = context.new_page()
        try:
            page.goto(BASE, wait_until="domcontentloaded", timeout=60000)
            accept_gate(page)
            field = page.locator('form#search input[name="q"]')
            field.wait_for(state="visible", timeout=30000)
            field.fill(query)
            page.locator('form#search button.search-btn[type="submit"]').click()
            page.wait_for_selector("#list", state="attached", timeout=45000)
            try:
                page.locator("#list li").first.wait_for(state="visible", timeout=15000)
            except Exception:
                pass
            page.wait_for_timeout(1000)
            Path(screenshot_path).parent.mkdir(parents=True, exist_ok=True)
            page.locator("#list").screenshot(path=screenshot_path)
            results = []
            for li in page.locator("#list > li").all():
                anchor = li.locator('span a[href]').first
                if anchor.count() == 0:
                    anchor = li.locator('a.thumb[href]').first
                if anchor.count() == 0:
                    continue
                title = (anchor.inner_text() or anchor.get_attribute("title") or "").strip()
                href = urljoin(page.url, anchor.get_attribute("href") or "")
                if title and valid_site_url(href):
                    results.append({"title": title, "url": href})
            print(json.dumps({"results": results, "screenshot": screenshot_path, "search_url": page.url}, ensure_ascii=False))
        finally:
            browser.close()

def download_gallery(url, output_dir):
    if not valid_site_url(url):
        raise RuntimeError("Only HTTPS porn-comic.com content URLs are supported.")
    output = Path(output_dir).resolve()
    output.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context()
        page = context.new_page()
        try:
            page.goto(url, wait_until="domcontentloaded", timeout=60000)
            accept_gate(page)
            page.locator("#pages").wait_for(state="attached", timeout=30000)
            title = (page.title() or "").split(" - ")[0].strip()
            if not title:
                title = (page.locator("h1").first.inner_text() if page.locator("h1").count() else "porn-comic-gallery")
            page_links = page.locator("#pages a[href]").evaluate_all("(els) => els.map(a => a.href)")
            page_numbers = [1]
            for href in page_links:
                match = re.search(r"-(\\d+)\\.html(?:$|[?#])", href)
                if match:
                    page_numbers.append(int(match.group(1)))
                elif re.search(r"/(?:h|hentai|gif)/\\d+\\.html(?:$|[?#])", href):
                    page_numbers.append(1)
            total = max(page_numbers)
            if total < 1 or total > 500:
                raise RuntimeError("The page count is invalid or exceeds the 500-page safety limit.")
            images = []
            seen = set()
            for number in range(1, total + 1):
                page_url = url if number == 1 else re.sub(r"-(?:\\d+)\\.html$", "", url) .replace(".html", f"-{number}.html")
                if number == 1:
                    page_url = url
                page.goto(page_url, wait_until="domcontentloaded", timeout=60000)
                image = page.locator("p.manga-picture img[src]").first
                image.wait_for(state="attached", timeout=30000)
                src = image.get_attribute("src") or image.get_attribute("data-src") or ""
                if not src:
                    raise RuntimeError(f"Page {number}: manga image has no source URL.")
                image_url = urljoin(page.url, src)
                parsed = urlparse(image_url)
                host = (parsed.hostname or "").lower()
                if parsed.scheme != "https" or not (host == ALLOWED_IMAGE_ROOT or host.endswith("." + ALLOWED_IMAGE_ROOT)):
                    raise RuntimeError(f"Page {number}: image host is not an approved porn-comic image host ({host}).")
                if image_url not in seen:
                    seen.add(image_url)
                    images.append((number, image_url))
                print(f"PAGE {number}/{total}", flush=True)

            if not images:
                raise RuntimeError("No manga page images were found.")
            safe_title = clean_name(title)
            zip_path = output / f"{safe_title}.zip"
            with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_STORED) as archive:
                for index, (number, image_url) in enumerate(images, 1):
                    response = context.request.get(image_url, timeout=90000)
                    if not response.ok:
                        raise RuntimeError(f"Image {number} download failed: HTTP {response.status}")
                    data = response.body()
                    if not data:
                        raise RuntimeError(f"Image {number} downloaded empty.")
                    ext = Path(urlparse(image_url).path).suffix.lower()
                    if ext not in {".jpg", ".jpeg", ".png", ".webp", ".gif"}:
                        ext = ".webp"
                    archive.writestr(f"{index:03d}{ext}", data)
                    print(f"DOWNLOADED {index}/{len(images)}", flush=True)
            print("ZIP:" + str(zip_path), flush=True)
        finally:
            browser.close()

if __name__ == "__main__":
    if len(sys.argv) >= 2 and sys.argv[1] == "search" and len(sys.argv) == 4:
        search(sys.argv[2], sys.argv[3])
    elif len(sys.argv) >= 3 and len(sys.argv) == 3:
        download_gallery(sys.argv[1], sys.argv[2])
    else:
        raise SystemExit("Usage: porn_comic.py search <query> <screenshot> OR <url> <output_dir>")
