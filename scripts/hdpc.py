import concurrent.futures
import json
import re
import sys
import zipfile
from pathlib import Path
from urllib.parse import quote_plus, urlparse, urlsplit
import requests
from playwright.sync_api import sync_playwright

UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
SITE_HOSTS = {"hdporncomics.com", "www.hdporncomics.com"}
IMAGE_HOSTS = {"im.hdporncomics.com", "l.hdporncomics.com", "hdporncomics.com", "www.hdporncomics.com"}
IMAGE_SUFFIXES = {".jpg", ".jpeg", ".png", ".webp", ".gif"}

def safe_name(value):
    value = re.sub(r"\s*[-|–—:]\s*HDPornComics.*$", "", value or "", flags=re.I)
    value = "".join(ch if ch.isalnum() or ch in " ._'-()&" else " " for ch in value)
    return " ".join(value.split()).strip(" ._-")[:150] or "hdpc-comic"

def search(query, screenshot):
    shot = Path(screenshot).resolve()
    shot.parent.mkdir(parents=True, exist_ok=True)
    url = "https://hdporncomics.com/?s=" + quote_plus(query)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        context = browser.new_context(user_agent=UA, viewport={"width": 1365, "height": 950})
        page = context.new_page()
        try:
            response = page.goto(url, wait_until="domcontentloaded", timeout=60000)
            # The site can attach its results grid before it becomes visible.
            # Waiting for Playwright's default visible state caused false timeouts.
            try:
                page.wait_for_selector("#all-posts", state="attached", timeout=30000)
            except Exception as exc:
                debug_path = shot.with_name("hdpc-search-debug.png")
                page.screenshot(path=str(debug_path), full_page=True)
                title = page.title()
                body = re.sub(r"\s+", " ", page.locator("body").inner_text(timeout=5000) if page.locator("body").count() else "")[:1200]
                status = response.status if response else "no response"
                raise RuntimeError(f"Search page did not contain #all-posts (HTTP {status}, title={title!r}, url={page.url!r}, body={body!r}, screenshot={debug_path})") from exc
            page.wait_for_timeout(1200)
            rows = page.locator("#all-posts .post").evaluate_all("""cards => cards.map(card => {
              const a = card.querySelector('.comic-image a[href]');
              const title = card.querySelector('h2')?.innerText?.trim() || a?.getAttribute('title') || '';
              const img = card.querySelector('.comic-image img');
              return {title, url: a?.href || '', image: img?.currentSrc || img?.src || ''};
            }).filter(x => x.title && x.url)""")
            results, seen = [], set()
            for item in rows:
                parsed = urlparse(item["url"])
                if parsed.scheme == "https" and parsed.hostname in SITE_HOSTS and item["url"] not in seen:
                    seen.add(item["url"])
                    results.append(item)
            grid = page.locator("#all-posts")
            if grid.is_visible():
                grid.screenshot(path=str(shot), animations="disabled")
            else:
                # Keep a useful capture even if the grid is attached but CSS-hidden.
                page.screenshot(path=str(shot), full_page=True)
            print(json.dumps({"screenshot": str(shot), "results": results[:15]}, ensure_ascii=False))
        finally:
            context.close()
            browser.close()

def download(url, output_dir):
    parsed = urlparse(url)
    if parsed.scheme != "https" or parsed.hostname not in SITE_HOSTS or parsed.path in ("", "/"):
        raise ValueError("Only HTTPS HDPornComics comic-page URLs are supported.")
    out = Path(output_dir).resolve()
    out.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        context = browser.new_context(user_agent=UA, viewport={"width": 1365, "height": 950})
        page = context.new_page()
        page.set_default_timeout(20000)
        try:
            gallery_url = url.split("#", 1)[0] + "#&gid=1&pid=1"
            page.goto(gallery_url, wait_until="domcontentloaded", timeout=60000)
            image = page.locator(".pswp__item .pswp__img[src]").first
            image.wait_for(state="attached", timeout=30000)
            page.wait_for_timeout(1000)
            title = page.locator("h1").first.inner_text() if page.locator("h1").count() else page.title()
            base = safe_name(title)
            counter = page.locator(".pswp__counter")
            try:
                count_text = counter.inner_text(timeout=5000)
                match = re.search(r"/\s*(\d+)", count_text)
                total = int(match.group(1)) if match else 0
            except Exception:
                total = 0
            images, seen = [], set()
            current = image.get_attribute("src")
            if current:
                images.append(current); seen.add(current)
            next_button = page.locator(".pswp__button--arrow--right").first
            max_pages = min(total or 250, 250)
            for _ in range(1, max_pages):
                if not next_button.count() or not next_button.is_visible():
                    break
                previous = images[-1] if images else ""
                next_button.click()
                try:
                    page.wait_for_function("""prev => {
                      const img = document.querySelector('.pswp__item .pswp__img[src]');
                      return img && img.getAttribute('src') && img.getAttribute('src') !== prev;
                    }""", arg=previous, timeout=12000)
                except Exception:
                    break
                page.wait_for_timeout(150)
                value = page.locator(".pswp__item .pswp__img[src]").first.get_attribute("src")
                if value and value not in seen:
                    images.append(value); seen.add(value)
                try:
                    if total and len(images) >= total: break
                except Exception: pass
            if not images:
                raise RuntimeError("No gallery image URLs were found.")
            cookies = context.cookies()
        finally:
            context.close()
            browser.close()

    session = requests.Session()
    session.headers.update({"User-Agent": UA, "Referer": url})
    for cookie in cookies:
        try: session.cookies.set(cookie["name"], cookie["value"], domain=cookie.get("domain"), path=cookie.get("path", "/"))
        except Exception: pass
    image_dir = out / (base + "_pages")
    image_dir.mkdir(exist_ok=True)
    failures = []
    def fetch_one(item):
        index, image_url = item
        try:
            parsed_image = urlparse(image_url)
            if parsed_image.scheme != "https" or parsed_image.hostname not in IMAGE_HOSTS:
                raise RuntimeError("Image URL host is not an approved HDPornComics image host.")
            response = session.get(image_url, timeout=(20, 90))
            response.raise_for_status()
            suffix = Path(urlsplit(image_url).path).suffix.lower()
            if suffix not in IMAGE_SUFFIXES:
                ctype = response.headers.get("content-type", "").lower()
                suffix = ".png" if "png" in ctype else ".webp" if "webp" in ctype else ".gif" if "gif" in ctype else ".jpg"
            target = image_dir / f"{index:04d}{suffix}"
            target.write_bytes(response.content)
            if not target.stat().st_size:
                target.unlink(missing_ok=True)
                raise RuntimeError("empty image response")
            return index, target, None
        except Exception as exc:
            return index, None, str(exc)
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        for index, target, error in pool.map(fetch_one, enumerate(images, 1)):
            if error: failures.append(f"{index}: {error}")
    downloaded = sorted(image_dir.glob("*"))
    if not downloaded:
        first_error = failures[0] if failures else "No image URLs were returned by the gallery."
        hosts = sorted({urlparse(value).hostname or "invalid-url" for value in images})
        raise RuntimeError(
            f"No gallery images could be downloaded (found {len(images)} image URLs; "
            f"hosts={hosts}; first error: {first_error})"
        )
    archive = out / (base + ".zip")
    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for image in downloaded: zf.write(image, image.name)
    if failures and len(downloaded) != len(images):
        raise RuntimeError(f"Only {len(downloaded)} of {len(images)} gallery images downloaded. First error: {failures[0]}")
    print(json.dumps({"zip": str(archive), "images": len(downloaded)}, ensure_ascii=False))

def main():
    mode = sys.argv[1]
    if mode == "search": search(sys.argv[2], sys.argv[3])
    elif mode == "download": download(sys.argv[2], sys.argv[3])
    else: raise ValueError("Unknown mode")

if __name__ == "__main__":
    try: main()
    except Exception as exc:
        print("HDPornComics helper failed: " + str(exc), file=sys.stderr)
        sys.exit(1)
