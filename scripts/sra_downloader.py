import argparse
import concurrent.futures
import re
import sys
import zipfile
from pathlib import Path
from urllib.parse import urlparse, urlsplit, unquote

import requests
from playwright.sync_api import sync_playwright

UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
ALLOWED_HOSTS = {"saradahentai.com", "www.saradahentai.com"}
IMAGE_SUFFIXES = {".jpg", ".jpeg", ".png", ".webp", ".gif"}


def emit(message):
    print("STATUS:" + message, flush=True)


def safe_name(value):
    value = re.sub(r"\s*[-|–—:]\s*SaradaHentai.*$", "", value or "", flags=re.I)
    value = "".join(ch if ch.isalnum() or ch in " ._'-()&" else " " for ch in value)
    value = " ".join(value.split()).strip(" ._-")
    return value[:170] or "sarada-download"


def collect_images(page, content_type):
    # Scroll the complete gallery so lazy-loaded image URLs become available.
    for _ in range(24):
        page.evaluate("window.scrollBy(0, Math.max(650, window.innerHeight * 0.8))")
        page.wait_for_timeout(300)
    page.evaluate("window.scrollTo(0, 0)")
    if content_type == "comic":
        values = page.locator(".sd-gallery-all .sd-gallery-all-item img").evaluate_all(
            """images => images.map(img =>
                img.currentSrc ||
                img.getAttribute('src') ||
                img.getAttribute('data-src') ||
                img.getAttribute('data-lazy-src') ||
                ''
            ).filter(Boolean)"""
        )
        result = []
        for value in values:
            parsed = urlsplit(value)
            if parsed.scheme in ("http", "https") and value not in result:
                result.append(value)
        if not result:
            raise RuntimeError("No images were found inside .sd-gallery-all on this comic page.")
        return result

    values = page.evaluate(r"""() => {
      const found = [];
      const add = value => {
        if (!value || typeof value !== 'string' || value.startsWith('data:')) return;
        try { found.push(new URL(value, location.href).href); } catch {}
      };
      for (const img of document.images) {
        const width = Math.max(img.naturalWidth || 0, img.width || 0);
        const height = Math.max(img.naturalHeight || 0, img.height || 0);
        if (width < 180 || height < 180) continue;
        add(img.currentSrc); add(img.src);
        add(img.getAttribute('data-src')); add(img.getAttribute('data-lazy-src'));
        add(img.getAttribute('data-original'));
        const srcset = img.getAttribute('srcset') || img.getAttribute('data-srcset') || '';
        for (const entry of srcset.split(',')) add(entry.trim().split(/\s+/)[0]);
      }
      for (const node of document.querySelectorAll('source[src], a[href]')) {
        const value = node.getAttribute('src') || node.getAttribute('href') || '';
        if (/\.(jpe?g|png|webp|gif)(?:[?#]|$)/i.test(value)) add(value);
      }
      return found;
    }""")
    result = []
    for value in values:
        parsed = urlsplit(value)
        if parsed.scheme in ("http", "https") and value not in result:
            result.append(value)
    return result


def download_gallery(image_urls, page_url, cookies, output_dir, base):
    session = requests.Session()
    session.headers.update({"User-Agent": UA, "Referer": page_url})
    for cookie in cookies:
        try:
            session.cookies.set(cookie["name"], cookie["value"], domain=cookie.get("domain"), path=cookie.get("path", "/"))
        except Exception:
            pass

    image_dir = output_dir / (base + "_pages")
    image_dir.mkdir(exist_ok=True)
    failures = []

    def fetch_one(item):
        index, image_url = item
        try:
            with session.get(image_url, timeout=(20, 60), stream=True) as response:
                response.raise_for_status()
                suffix = Path(urlsplit(image_url).path).suffix.lower()
                if suffix not in IMAGE_SUFFIXES:
                    content_type = response.headers.get("content-type", "").lower()
                    suffix = ".png" if "png" in content_type else ".webp" if "webp" in content_type else ".gif" if "gif" in content_type else ".jpg"
                target = image_dir / f"{index:04d}{suffix}"
                with target.open("wb") as handle:
                    for chunk in response.iter_content(256 * 1024):
                        if chunk:
                            handle.write(chunk)
                if not target.is_file() or not target.stat().st_size:
                    target.unlink(missing_ok=True)
                    raise RuntimeError("empty image response")
                return index, target, None
        except Exception as exc:
            return index, None, str(exc)

    emit(f"Found {len(image_urls)} image(s). Downloading in page order…")
    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        for index, target, error in pool.map(fetch_one, enumerate(image_urls, 1)):
            if error:
                failures.append(f"image {index}: {error}")
            else:
                emit(f"Downloaded {index}/{len(image_urls)} images…")

    downloaded = sorted(image_dir.glob("*"))
    if not downloaded:
        raise RuntimeError("No gallery images could be downloaded.")
    archive = output_dir / (base + ".zip")
    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for image in downloaded:
            zf.write(image, image.name)
    emit(f"DONE:{len(downloaded)}/{len(image_urls)} images downloaded.")
    if failures:
        emit("WARNING:" + str(len(failures)) + " image(s) failed: " + "; ".join(failures[:8]))
    print("ZIP:" + str(archive), flush=True)


def main():
    parser = argparse.ArgumentParser(description="Download SaradaHentai animation, comic, or picture pages.")
    parser.add_argument("url")
    parser.add_argument("output_dir")
    args = parser.parse_args()

    parsed = urlparse(args.url)
    if parsed.scheme != "https" or parsed.hostname not in ALLOWED_HOSTS or parsed.path in ("", "/"):
        raise ValueError("Only HTTPS SaradaHentai content-page URLs are supported.")

    output_dir = Path(args.output_dir).resolve()
    output_dir.mkdir(parents=True, exist_ok=True)

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        context = browser.new_context(user_agent=UA, viewport={"width": 1365, "height": 950})
        page = context.new_page()
        page.set_default_timeout(15000)
        try:
            emit("Opening SaradaHentai page…")
            page.goto(args.url, wait_until="domcontentloaded", timeout=60000)

            age_gate = page.locator("#age-enter")
            try:
                if age_gate.count() and age_gate.first.is_visible():
                    emit("Confirming age gate…")
                    age_gate.first.click()
                    page.wait_for_timeout(1000)
            except Exception:
                pass

            page.wait_for_timeout(1000)
            # Content pages do not reliably expose the search-card category
            # element (.sd-card-cat). Detect the actual page payload first:
            # animation player, single-picture lightbox image, or comic gallery.
            page.wait_for_timeout(1500)
            structure = page.evaluate("""() => {
                const categoryLinks = Array.from(document.querySelectorAll(
                    'a[href*="/category/"], a[href*="/animation/"], a[href*="/comic/"], a[href*="/pictures/"]'
                )).map(a => a.getAttribute('href') || '').join(' ').toLowerCase();
                return {
                    hasVideo: !!document.querySelector('video[id^="sarada-video-"] source[src], video source[src*=".mp4"]'),
                    hasPicture: !!document.querySelector('img.sd-single-lightbox-img'),
                    hasComicGallery: !!document.querySelector('.sd-gallery-all, .sd-gallery-all-item'),
                    categoryLinks
                };
            }""")
            category_text = structure["categoryLinks"]
            if structure["hasVideo"] or "/animation/" in category_text:
                content_type = "animation"
            elif structure["hasPicture"] or "/pictures/" in category_text:
                content_type = "pictures"
            elif structure["hasComicGallery"] or "/comic/" in category_text:
                content_type = "comic"
            else:
                raise RuntimeError(
                    "Could not identify this Sarada page. "
                    f"Detected video={structure['hasVideo']}, "
                    f"picture={structure['hasPicture']}, "
                    f"comic_gallery={structure['hasComicGallery']}, "
                    f"category_links={category_text[:300]!r}."
                )

            data = page.evaluate("""() => {
                const title = document.querySelector('meta[property="og:title"]')?.content
                    || document.querySelector('h1')?.innerText
                    || document.title
                    || '';
                return {title: title.trim()};
            }""")
            base = safe_name(data.get("title"))
            emit("Detected " + content_type.upper() + ": " + base)

            if content_type == "animation":
                # Sarada animation pages expose the direct MP4 in this exact
                # player structure:
                # <video id="sarada-video-..." class="js-fluid-player">
                #   <source src="https://cdn.saradahentai.com/...mp4" type="video/mp4">
                emit("Finding the direct MP4 in the Sarada video element…")
                video_source = page.locator('video[id^="sarada-video-"] > source[src]').first
                video_source.wait_for(state="attached", timeout=30000)
                video_url = video_source.get_attribute("src") or ""
                if video_url.startswith("//"):
                    video_url = "https:" + video_url
                elif video_url.startswith("/"):
                    video_url = "https://saradahentai.com" + video_url

                media = urlparse(video_url)
                if (
                    media.scheme != "https"
                    or media.hostname != "cdn.saradahentai.com"
                    or not media.path.lower().endswith(".mp4")
                ):
                    raise RuntimeError("The sarada-video source was found, but it is not a valid direct CDN MP4 URL.")

                # Return the direct player source for the existing .dn command.
                # No media download or progress output is performed here.
                print("DIRECT_URL:" + video_url, flush=True)
                return

                print("RESULT:" + str(output), flush=True)
                emit("Animation MP4 downloaded successfully.")
                return

            # A picture page is a single full-resolution image, not a gallery ZIP.
            if content_type == "pictures":
                picture = page.locator("img.sd-single-lightbox-img").first
                picture.wait_for(state="attached", timeout=30000)
                picture_url = (
                    picture.get_attribute("data-full")
                    or picture.get_attribute("data-fallback-src")
                    or picture.get_attribute("src")
                    or ""
                )
                if picture_url.startswith("//"):
                    picture_url = "https:" + picture_url
                elif picture_url.startswith("/"):
                    picture_url = "https://saradahentai.com" + picture_url
                media = urlparse(picture_url)
                if (
                    media.scheme != "https"
                    or media.hostname != "cdn.saradahentai.com"
                    or Path(media.path).suffix.lower() not in IMAGE_SUFFIXES
                ):
                    raise RuntimeError("The single picture image was found, but its full-resolution URL is invalid.")
                print("PICTURE_URL:" + picture_url, flush=True)
                return

            # Comic pages contain multiple images: download them and ZIP them.
            emit("Collecting comic images…")
            image_urls = collect_images(page, content_type)
            if not image_urls:
                raise RuntimeError("No gallery images were found on this " + content_type + " page.")
            cookies = context.cookies()
            download_gallery(image_urls, page.url, cookies, output_dir, base)
        finally:
            context.close()
            browser.close()


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print("ERROR:" + str(error), file=sys.stderr, flush=True)
        sys.exit(1)
