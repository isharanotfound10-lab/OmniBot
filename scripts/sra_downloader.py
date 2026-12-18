import argparse
import sys
from pathlib import Path
from urllib.parse import urlparse, unquote

import requests
from playwright.sync_api import sync_playwright

UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
ALLOWED_HOSTS = {"saradahentai.com", "www.saradahentai.com"}


def emit(message):
    print("STATUS:" + message, flush=True)


def safe_name(value):
    value = "".join(ch if ch.isalnum() or ch in " ._'-()&" else " " for ch in (value or ""))
    value = " ".join(value.split()).strip(" ._-")
    return value[:170] or "sarada-video"

def main():
    parser = argparse.ArgumentParser(description="Download the MP4 source from a SaradaHentai video page.")
    parser.add_argument("url")
    parser.add_argument("output_dir")
    args = parser.parse_args()

    parsed = urlparse(args.url)
    if parsed.scheme != "https" or parsed.hostname not in ALLOWED_HOSTS:
        raise ValueError("Only HTTPS SaradaHentai page URLs are supported.")

    output_dir = Path(args.output_dir).resolve()
    output_dir.mkdir(parents=True, exist_ok=True)

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        context = browser.new_context(user_agent=UA, accept_downloads=False)
        page = context.new_page()
        page.set_default_timeout(15000)
        try:
            emit("Opening SaradaHentai page…")
            page.goto(args.url, wait_until="domcontentloaded", timeout=60000)

            age_gate = page.locator("#age-enter")
            try:
                if age_gate.count() and age_gate.is_visible():
                    emit("Confirming age gate…")
                    age_gate.click()
            except Exception:
                pass

            emit("Reading the video source…")
            source = page.locator("video.js-fluid-player source[src], video[id^='sarada-video'] source[src]").first
            source.wait_for(state="attached", timeout=30000)
            data = page.evaluate("""() => {
                const video = document.querySelector('video.js-fluid-player, video[id^="sarada-video"]');
                const source = video?.querySelector('source[src]');
                const url = source?.src || source?.getAttribute('src') || video?.getAttribute('src') || '';
                const title = document.querySelector('meta[property="og:title"]')?.content
                    || document.querySelector('h1')?.innerText
                    || document.title
                    || '';
                return {url, title: title.trim()};
            }""")

            video_url = data.get("url", "").strip()
            media = urlparse(video_url)
            if media.scheme != "https" or media.hostname not in {"cdn.saradahentai.com"} or not media.path.lower().endswith(".mp4"):
                raise RuntimeError("The page did not expose a direct SaradaHentai CDN MP4 source.")

            filename = safe_name(data.get("title") or Path(unquote(media.path)).stem)
            if not filename.lower().endswith(".mp4"):
                filename += ".mp4"
            output = output_dir / filename

            emit("Downloading MP4…")
            session = requests.Session()
            session.headers.update({
                "User-Agent": UA,
                "Referer": page.url,
                "Accept": "video/mp4,video/*;q=0.9,*/*;q=0.8",
            })
            for cookie in context.cookies([video_url]):
                session.cookies.set(cookie["name"], cookie["value"], domain=cookie.get("domain"), path=cookie.get("path", "/"))

            with session.get(video_url, stream=True, timeout=(30, 180)) as response:
                response.raise_for_status()
                content_type = response.headers.get("content-type", "").lower()
                if "text/html" in content_type:
                    raise RuntimeError("The CDN returned an HTML page instead of the MP4.")
                total = 0
                with output.open("wb") as file:
                    for chunk in response.iter_content(chunk_size=1024 * 1024):
                        if chunk:
                            file.write(chunk)
                            total += len(chunk)
                if total == 0:
                    raise RuntimeError("The MP4 download was empty.")

            print("RESULT:" + str(output), flush=True)
            emit("Download complete.")
        finally:
            context.close()
            browser.close()


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print("ERROR:" + str(error), file=sys.stderr, flush=True)
        sys.exit(1)
