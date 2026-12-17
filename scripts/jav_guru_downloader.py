#!/usr/bin/env python3
"""Resolve an accessible JAV.GURU embedded media stream and save it with ffmpeg.

The browser only follows the site's normal visible provider/player flow. It does
not bypass DRM, authentication, paywalls, or other access controls.
"""
import argparse
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path
from urllib.parse import urlparse, urlsplit, urlunsplit

from playwright.sync_api import sync_playwright


def emit(message):
    print(message, flush=True)


def validate_url(value):
    parsed = urlparse(value)
    if parsed.scheme != "https" or parsed.hostname not in {"jav.guru", "www.jav.guru"}:
        raise ValueError("Only HTTPS JAV.GURU video-page URLs are supported.")
    if not parsed.path or parsed.path == "/":
        raise ValueError("That does not look like a JAV.GURU video page.")
    return parsed


def safe_url(value):
    """Keep diagnostic URLs useful without exposing signed query parameters."""
    parsed = urlsplit(value)
    return urlunsplit((parsed.scheme, parsed.netloc, parsed.path, "", ""))


def safe_filename(title):
    """Turn the page title into a portable filename."""
    title = re.sub(r"\\s*[-|–—:]\\s*JAV\\.?GURU.*$", "", title, flags=re.I)
    title = re.sub(r'[<>:"/\\\\|?*\\x00-\\x1f]', "", title)
    title = re.sub(r"\\s+", " ", title).strip(" .-_")
    if not title or title.lower() in {"jav guru", "jav.guru", "video"}:
        title = "jav-guru-video"
    return title[:160].rstrip(" .") + ".mp4"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("url")
    parser.add_argument("output_dir")
    args = parser.parse_args()

    validate_url(args.url)
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("ffmpeg is not installed on this runner.")

    output_dir = Path(args.output_dir).resolve()
    output_dir.mkdir(parents=True, exist_ok=True)
    output_path = output_dir / "jav-guru-video.mp4"

    # Keep the first accessible media manifest/file seen after provider selection.
    media_candidates = []
    pages = []
    browser_cookies = []
    request_count = 0
    user_agent = (
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
        "Chrome/131.0.0.0 Safari/537.36"
    )

    def capture_request(request):
        nonlocal request_count
        request_count += 1
        request_url = request.url
        lowered = request_url.lower()
        resource_type = request.resource_type
        kind = None
        if ".m3u8" in lowered:
            kind = "hls"
        elif ".mpd" in lowered:
            kind = "dash"
        elif resource_type == "media" and any(ext in lowered for ext in (".mp4", ".webm")):
            kind = "file"

        if kind and all(item["url"] != request_url for item in media_candidates):
            media_candidates.append({"url": request_url, "kind": kind})
            emit(f"STATUS:Detected accessible media request ({kind}).")

    def attach_page(new_page):
        if new_page in pages:
            return
        pages.append(new_page)
        new_page.on("popup", attach_page)

    def click_player_controls(active_page):
        """Click known play surfaces in the page and its embedded frames."""
        selectors = (
            "div.large-screenshot",
            ".vjs-big-play-button",
            ".plyr__control--overlaid",
            ".jw-icon-display",
            'button[aria-label*="play" i]',
            'button[title*="play" i]',
        )
        for frame in list(active_page.frames):
            for selector in selectors:
                try:
                    locator = frame.locator(selector).first
                    if locator.is_visible(timeout=400):
                        locator.click(timeout=1200)
                        emit("DEBUG:Clicked a visible player control.")
                        return True
                except Exception:
                    continue
        return False

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        context = browser.new_context(
            user_agent=user_agent,
            ignore_https_errors=False,
            viewport={"width": 1365, "height": 900},
        )
        # Context-level listeners observe requests from every frame and popup.
        context.on("request", capture_request)
        context.on("page", attach_page)

        page = context.new_page()
        attach_page(page)

        emit("STATUS:Opening JAV.GURU page…")
        page.goto(args.url, wait_until="domcontentloaded", timeout=60000)
        page.wait_for_timeout(2500)

        # Prefer the actual video heading/Open Graph title over the generic tab title.
        page_title = ""
        for title_source in (
            lambda: page.locator('meta[property="og:title"]').get_attribute("content", timeout=1000),
            lambda: page.locator("h1").first.inner_text(timeout=1000),
            lambda: page.title(),
        ):
            try:
                candidate = (title_source() or "").strip()
                if candidate:
                    page_title = candidate
                    break
            except Exception:
                continue
        output_path = output_dir / safe_filename(page_title)
        emit("DEBUG:Resolved video filename: " + output_path.name)

        providers = page.locator("ul#section-li > li")
        count = providers.count()
        emit(f"DEBUG:Found {count} stream provider entries.")
        if count < 2:
            browser.close()
            raise RuntimeError(
                f"Expected at least two stream providers, but found {count}. "
                "The page layout may have changed."
            )

        emit("STATUS:Selecting the second stream provider…")
        provider_link = providers.nth(1).locator("a.wp-btn-iframe__shortcode").first
        provider_link.click(timeout=15000)
        page.wait_for_timeout(2500)

        # Provider pages can use nested frames, a popup, or an in-page player.
        for attempt in range(8):
            for active_page in list(pages):
                click_player_controls(active_page)
            page.wait_for_timeout(1500)
            if media_candidates:
                break

        # Give delayed player scripts time to issue their media requests.
        deadline = time.time() + 10
        while not media_candidates and time.time() < deadline:
            page.wait_for_timeout(500)

        emit(f"DEBUG:Observed {request_count} browser requests across {len(pages)} page(s).")
        for index, active_page in enumerate(pages, start=1):
            try:
                emit(f"DEBUG:Page {index}: {safe_url(active_page.url)}")
                for frame in active_page.frames:
                    emit(f"DEBUG:Frame: {safe_url(frame.url)}")
            except Exception:
                pass

        if media_candidates:
            try:
                browser_cookies = context.cookies()
            except Exception:
                browser_cookies = []
        browser.close()

    if not media_candidates:
        raise RuntimeError(
            "No playable media request was observed after selecting provider 2. "
            "Check the DEBUG page/frame URLs above. The provider may require a "
            "different visible interaction, may be blocked in headless Chromium, "
            "or may use an unsupported/DRM-protected playback method."
        )

    selected = media_candidates[0]
    media_url = selected["url"]
    cookie_header = "; ".join(
        f"{item['name']}={item['value']}" for item in browser_cookies
        if item.get("name") and item.get("value")
    )
    headers = f"Referer: {args.url}\r\nUser-Agent: {user_agent}\r\n"
    if cookie_header:
        headers += f"Cookie: {cookie_header}\r\n"

    emit(f"STATUS:Downloading the detected {selected['kind']} stream…")
    command = [ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
               "-headers", headers]
    if selected["kind"] == "hls":
        # Reuse HTTP connections and allow concurrent HLS segment requests.
        command += ["-http_persistent", "1", "-http_multiple", "1"]
    command += ["-i", media_url, "-c", "copy", "-movflags", "+faststart", str(output_path)]
    result = subprocess.run(command, capture_output=True, text=True, timeout=60 * 60)
    if result.returncode != 0:
        detail = (result.stderr or "ffmpeg failed without an error message").strip()
        raise RuntimeError("Stream download failed: " + detail[-900:])
    if not output_path.is_file() or output_path.stat().st_size == 0:
        raise RuntimeError("ffmpeg completed without producing a video file.")

    emit("Saved:" + str(output_path))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        emit("ERROR:" + str(error))
        sys.exit(1)
