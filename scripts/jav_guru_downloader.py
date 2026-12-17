#!/usr/bin/env python3
"""Resolve the selected JAV.GURU embedded HLS stream and save it with ffmpeg.

This uses the site's visible provider/player flow; it does not bypass DRM or access
streams that the browser cannot legitimately play.
"""
import argparse
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path
from urllib.parse import urlparse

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
    streams = []
    pages = []
    browser_cookies = []
    user_agent = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36"

    def attach_page(page):
        if page in pages:
            return
        pages.append(page)
        page.on("request", capture_request)

    def capture_request(request):
        request_url = request.url
        if ".m3u8" in request_url.lower() and request_url not in streams:
            streams.append(request_url)
            emit("STATUS:Found an HLS stream.")

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        context = browser.new_context(user_agent=user_agent, ignore_https_errors=False)
        page = context.new_page()
        attach_page(page)
        page.on("popup", attach_page)

        emit("STATUS:Opening JAV.GURU page…")
        page.goto(args.url, wait_until="domcontentloaded", timeout=60000)
        page.wait_for_timeout(1500)

        providers = page.locator("ul#section-li > li")
        count = providers.count()
        if count < 2:
            raise RuntimeError(f"Expected at least two stream providers, but found {count}.")

        emit("STATUS:Selecting the second stream provider…")
        provider_link = providers.nth(1).locator("a.wp-btn-iframe__shortcode").first
        provider_link.click(timeout=15000)
        page.wait_for_timeout(2000)

        # The embedded player may be in the top page, a child frame, or a popup.
        for attempt in range(4):
            for active_page in list(pages):
                try:
                    active_page.locator("div.large-screenshot").first.click(timeout=2500)
                except Exception:
                    pass
            page.wait_for_timeout(1500)
            if streams:
                break

        # Some providers only request the playlist after their iframe is interacted with.
        deadline = time.time() + 8
        while not streams and time.time() < deadline:
            page.wait_for_timeout(500)

        if streams:
            try:
                browser_cookies = context.cookies()
            except Exception:
                browser_cookies = []
        browser.close()

    if not streams:
        raise RuntimeError(
            "No .m3u8 playlist was observed. The selected provider may have changed, "
            "requires a manual interaction, or does not expose an HLS stream."
        )

    stream_url = streams[0]
    cookie_header = "; ".join(
        f"{item['name']}={item['value']}" for item in browser_cookies
        if item.get("name") and item.get("value")
    )
    headers = f"Referer: {args.url}\r\nUser-Agent: {user_agent}\r\n"
    if cookie_header:
        headers += f"Cookie: {cookie_header}\r\n"

    emit("STATUS:Downloading the stream…")
    command = [
        ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
        "-headers", headers, "-i", stream_url,
        "-c", "copy", "-bsf:a", "aac_adtstoasc",
        "-movflags", "+faststart", str(output_path)
    ]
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
