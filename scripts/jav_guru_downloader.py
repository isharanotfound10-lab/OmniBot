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
import tempfile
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
    """Convert the JAV.GURU page title into a portable MP4 filename."""
    title = re.sub(r"\s*[-|–—:]\s*JAV\.?GURU.*$", "", title, flags=re.I)
    title = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "", title)
    title = re.sub(r"\s+", " ", title).strip(" .-_")
    if not title or title.lower() in {"jav guru", "jav.guru", "video"}:
        title = "jav-guru-video"
    # Windows reserves device names even when they have an extension.
    if title.split(".")[0].upper() in {
        "CON", "PRN", "AUX", "NUL",
        *(f"COM{i}" for i in range(1, 10)),
        *(f"LPT{i}" for i in range(1, 10)),
    }:
        title = "_" + title
    return title[:150].rstrip(" .") + ".mp4"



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
        page.set_default_timeout(5000)
        page.wait_for_selector("ul#section-li > li", timeout=15000)

        # Prefer the content title, not the generic browser title or stream filename.
        page_title = ""
        try:
            page_title = page.evaluate("""() => {
                const selectors = [
                    'meta[property="og:title"]',
                    'meta[name="twitter:title"]'
                ];
                for (const selector of selectors) {
                    const value = document.querySelector(selector)?.content?.trim();
                    if (value) return value;
                }
                const heading = document.querySelector("h1")?.innerText?.trim();
                if (heading) return heading;
                return document.title || "";
            }""")
        except Exception:
            pass
        output_path = output_dir / safe_filename(page_title or "")
        emit("DEBUG:Output filename: " + output_path.name)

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
        detection_started = time.monotonic()
        next_player_attempt = 0.0
        # Wait for the stream request instead of sleeping through fixed delays.
        # Check player controls periodically because some embeds need an explicit play.
        detection_deadline = detection_started + 18
        while not media_candidates and time.monotonic() < detection_deadline:
            now = time.monotonic()
            if now >= next_player_attempt:
                for active_page in list(pages):
                    click_player_controls(active_page)
                    if media_candidates:
                        break
                next_player_attempt = now + 0.75
            if not media_candidates:
                page.wait_for_timeout(250)
        emit(f"DEBUG:Stream detection took {time.monotonic() - detection_started:.2f}s.")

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
    # Playwright returns cookies for every origin visited. Only forward cookies
    # whose domain/path/security scope matches the actual media URL; sending the
    # entire browser jar can create oversized HTTP request headers.
    media_parts = urlsplit(media_url)
    media_host = (media_parts.hostname or "").lower()
    media_path = media_parts.path or "/"
    matching_cookies = []
    for item in browser_cookies:
        name = item.get("name")
        value = item.get("value")
        domain = (item.get("domain") or "").lstrip(".").lower()
        cookie_path = item.get("path") or "/"
        if not name or value is None or not domain:
            continue
        domain_matches = media_host == domain or media_host.endswith("." + domain)
        path_matches = media_path.startswith(cookie_path)
        secure_matches = not item.get("secure") or media_parts.scheme == "https"
        if domain_matches and path_matches and secure_matches:
            matching_cookies.append(f"{name}={value}")

    cookie_header = "; ".join(matching_cookies)
    headers = f"Referer: {args.url}\r\nUser-Agent: {user_agent}\r\n"
    if cookie_header:
        headers += f"Cookie: {cookie_header}\r\n"
    emit(
        "DEBUG:Forwarding "
        f"{len(matching_cookies)} media-host cookie(s) "
        f"({len(cookie_header.encode('utf-8'))} cookie-header bytes)."
    )

    emit(f"STATUS:Downloading the detected {selected['kind']} stream…")
    download_started = time.monotonic()

    downloaded_by_hls_tool = False
    if selected["kind"] == "hls":
        hls_downloader = shutil.which("N_m3u8DL-RE") or shutil.which("N_m3u8DL-RE.exe")
        if hls_downloader:
            try:
                thread_count = int(__import__("os").environ.get("JAV_GURU_HLS_THREADS", "16"))
            except ValueError:
                thread_count = 16
            thread_count = max(1, min(thread_count, 32))
            emit(f"DEBUG:Using N_m3u8DL-RE with {thread_count} HLS segment workers.")
            # Keep all segment requests in the same downloader session so its
            # HTTP client can reuse connections and apply the same scoped headers.
            with tempfile.TemporaryDirectory(prefix="jav-guru-hls-", dir=str(output_dir)) as temp_dir:
                hls_command = [
                    hls_downloader, media_url,
                    "--save-dir", temp_dir,
                    "--save-name", output_path.stem,
                    "--thread-count", str(thread_count),
                    "--download-retry-count", "5",
                    "--auto-select",
                    "--no-log",
                    "--no-date-info",
                    "--ui-language", "en-US",
                    "--ffmpeg-binary-path", ffmpeg,
                    "-M", "format=mp4",
                ]
                for header_line in headers.splitlines():
                    if ":" in header_line:
                        hls_command.extend(["-H", header_line.strip()])
                try:
                    hls_result = subprocess.run(
                        hls_command, capture_output=True, text=True, timeout=60 * 60
                    )
                    if hls_result.returncode == 0:
                        import os
                        produced = sorted(
                            (Path(temp_dir) / name for name in os.listdir(temp_dir)
                             if name.lower().endswith(".mp4")),
                            key=lambda item: item.stat().st_size if item.is_file() else 0,
                            reverse=True,
                        )
                        if produced and produced[0].is_file() and produced[0].stat().st_size > 0:
                            shutil.move(str(produced[0]), str(output_path))
                            downloaded_by_hls_tool = True
                            emit("DEBUG:N_m3u8DL-RE completed the HLS download and MP4 merge.")
                        else:
                            emit("WARNING:N_m3u8DL-RE exited successfully but produced no MP4; trying FFmpeg fallback.")
                    else:
                        detail = (hls_result.stderr or hls_result.stdout or "no diagnostic output").strip()
                        emit("WARNING:N_m3u8DL-RE failed; trying FFmpeg fallback: " + detail[-700:])
                except subprocess.TimeoutExpired:
                    emit("WARNING:N_m3u8DL-RE exceeded the 60-minute limit; trying FFmpeg fallback.")
        else:
            emit("WARNING:N_m3u8DL-RE is not installed; using the existing FFmpeg HLS downloader.")

    if not downloaded_by_hls_tool:
        command = [ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
                   "-headers", headers]
        if selected["kind"] == "hls":
            command += ["-http_persistent", "1", "-http_multiple", "1"]
        command += ["-i", media_url, "-c", "copy", "-movflags", "+faststart", str(output_path)]
        result = subprocess.run(command, capture_output=True, text=True, timeout=60 * 60)
        if result.returncode != 0:
            detail = (result.stderr or "ffmpeg failed without an error message").strip()
            raise RuntimeError("Stream download failed: " + detail[-900:])
    if not output_path.is_file() or output_path.stat().st_size == 0:
        raise RuntimeError("The downloader completed without producing a video file.")

    elapsed = max(time.monotonic() - download_started, 0.001)
    size_bytes = output_path.stat().st_size
    average_mib_s = size_bytes / (1024 * 1024) / elapsed
    emit(f"DEBUG:Downloaded {size_bytes / (1024 * 1024):.1f} MiB in {elapsed:.1f}s "
         f"(average {average_mib_s:.2f} MiB/s).")
    emit("Saved:" + str(output_path))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        emit("ERROR:" + str(error))
        sys.exit(1)
