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


def collect_images(page):
    # Scroll the complete gallery so lazy-loaded image URLs become available.
    for _ in range(24):
        page.evaluate("window.scrollBy(0, Math.max(650, window.innerHeight * 0.8))")
        page.wait_for_timeout(300)
    page.evaluate("window.scrollTo(0, 0)")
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
            categories = page.locator(".sd-card-cat").evaluate_all(
                "(nodes) => nodes.map(node => node.getAttribute('href') || '')"
            )
            category_text = " ".join(categories).lower()
            if "/animation/" in category_text:
                content_type = "animation"
            elif "/comic/" in category_text:
                content_type = "comic"
            elif "/pictures/" in category_text:
                content_type = "pictures"
            else:
                raise RuntimeError("Could not identify the page type from .sd-card-cat (Animation, Comic, or Pictures).")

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

                filename = base if base.lower().endswith(".mp4") else base + ".mp4"
                output = output_dir / filename
                emit("Direct MP4 found. Downloading…")

                # Open the MP4 URL itself in Chromium. This reproduces the
                # native HTML5 media-player navigation shown in the user's
                # screenshot, rather than trying to impersonate it with requests.
                emit("Opening the direct MP4 in Chromium's native media player…")
                media_response = page.goto(video_url, wait_until="domcontentloaded", timeout=90000)
                if media_response is None:
                    raise RuntimeError("Chromium did not receive a response for the direct MP4 URL.")
                if media_response.status not in (200, 206):
                    raise RuntimeError(
                        f"Chromium's direct MP4 navigation returned HTTP {media_response.status}."
                    )

                try:
                    page.wait_for_function(
                        """() => {
                            const video = document.querySelector('video');
                            return !!video && video.readyState >= 1 &&
                                   Number.isFinite(video.duration) && video.duration > 0;
                        }""",
                        timeout=60000
                    )
                except Exception:
                    state = page.evaluate("""() => {
                        const v = document.querySelector('video');
                        return v ? {
                            readyState: v.readyState,
                            networkState: v.networkState,
                            duration: v.duration,
                            error: v.error ? v.error.code : null
                        } : null;
                    }""")
                    raise RuntimeError(
                        "Chromium opened the MP4 URL but the native player did not load video metadata. "
                        f"Player state: {state}"
                    )

                metadata = page.evaluate("""() => {
                    const v = document.querySelector('video');
                    return {duration: v.duration, currentSrc: v.currentSrc};
                }""")
                emit(f"Native player loaded ({metadata['duration']:.1f}s). Downloading through the same browser origin…")

                # Fetch byte ranges from the MP4's own origin inside Chromium.
                # This keeps the CDN request in the browser session and avoids
                # Python requests being rejected by hotlink protection.
                chunk_size = 4 * 1024 * 1024
                offset = 0
                total = 0
                file_size = None
                try:
                    with output.open("wb") as handle:
                        while file_size is None or offset < file_size:
                            result = page.evaluate("""async ({start, size}) => {
                                const end = start + size - 1;
                                const response = await fetch(location.href, {
                                    method: 'GET',
                                    headers: {Range: 'bytes=' + start + '-' + end},
                                    cache: 'no-store'
                                });
                                const contentRange = response.headers.get('content-range') || '';
                                const contentType = response.headers.get('content-type') || '';
                                if (!response.ok && response.status !== 206) {
                                    return {error: 'HTTP ' + response.status, status: response.status};
                                }
                                if (contentType.includes('text/html')) {
                                    return {error: 'CDN returned HTML instead of video', status: response.status};
                                }
                                const match = contentRange.match(/bytes\s+(\d+)-(\d+)\/(\d+|\*)/i);
                                if (response.status === 206 && !match) {
                                    return {error: 'Invalid Content-Range: ' + contentRange, status: response.status};
                                }
                                const bytes = new Uint8Array(await response.arrayBuffer());
                                let binary = '';
                                const step = 0x8000;
                                for (let i = 0; i < bytes.length; i += step) {
                                    binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + step, bytes.length)));
                                }
                                return {
                                    status: response.status,
                                    start: match ? Number(match[1]) : 0,
                                    end: match ? Number(match[2]) : bytes.length - 1,
                                    size: match && match[3] !== '*' ? Number(match[3]) : null,
                                    length: bytes.length,
                                    base64: btoa(binary)
                                };
                            }""", {"start": offset, "size": chunk_size})

                            if result.get("error"):
                                raise RuntimeError(result["error"])
                            import base64
                            data = base64.b64decode(result["base64"])
                            if result["status"] == 200:
                                handle.write(data)
                                total += len(data)
                                file_size = total
                                break
                            if result["start"] != offset:
                                raise RuntimeError(
                                    f"Browser returned an unexpected byte range starting at {result['start']} (wanted {offset})."
                                )
                            if len(data) != result["length"] or not data:
                                raise RuntimeError("Browser returned an empty or incomplete MP4 range.")
                            handle.write(data)
                            total += len(data)
                            file_size = result["size"]
                            offset = result["end"] + 1
                            emit(f"Downloaded {total / (1024 * 1024):.1f} MiB…")
                            if file_size is None and len(data) < chunk_size:
                                break
                except Exception:
                    output.unlink(missing_ok=True)
                    raise

                if total == 0:
                    output.unlink(missing_ok=True)
                    raise RuntimeError("Chromium returned an empty MP4 download.")
                emit(f"MP4 download complete ({total / (1024 * 1024):.1f} MiB).")
                print("RESULT:" + str(output), flush=True)
                emit("Animation MP4 downloaded successfully.")
                return

            # Comic and picture pages are galleries: download their images and ZIP them.
            emit("Collecting " + content_type + " images…")
            image_urls = collect_images(page)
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
