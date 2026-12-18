#!/usr/bin/env python3
"""SaradaHentai page downloader.

Uses the site's normal age-confirmation and player controls. It does not bypass
DRM, login requirements, paywalls, or other access restrictions.
"""
from __future__ import annotations
import argparse
import concurrent.futures
import os
import re
import shutil
import subprocess
import sys
import time
import zipfile
from pathlib import Path
from urllib.parse import urlparse, urlsplit

from playwright.sync_api import sync_playwright
import requests

HOSTS = {"saradahentai.com", "www.saradahentai.com"}
UA = ("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")


def emit(value: str) -> None:
    print(value, flush=True)


def clean_name(value: str, fallback: str = "saradahentai-download") -> str:
    value = re.sub(r"\s*[-|–—:]\s*SaradaHentai.*$", "", value, flags=re.I)
    value = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "", value)
    value = re.sub(r"\s+", " ", value).strip(" .-_")
    return (value or fallback)[:140].rstrip(" .")


def validate_url(value: str) -> None:
    parsed = urlparse(value)
    if parsed.scheme != "https" or parsed.hostname not in HOSTS or parsed.path in ("", "/"):
        raise ValueError("Usage: .sara https://saradahentai.com/<video-or-gallery-page> (HTTPS page URL required).")


def scoped_headers(media_url: str, page_url: str, cookies: list[dict]) -> str:
    parsed = urlsplit(media_url)
    host = (parsed.hostname or "").lower()
    path = parsed.path or "/"
    matched = []
    for item in cookies:
        domain = (item.get("domain") or "").lstrip(".").lower()
        cookie_path = item.get("path") or "/"
        if (host == domain or host.endswith("." + domain)) and path.startswith(cookie_path):
            if item.get("secure") and parsed.scheme != "https":
                continue
            matched.append(f"{item['name']}={item['value']}")
    lines = [f"Referer: {page_url}", f"User-Agent: {UA}"]
    if matched:
        lines.append("Cookie: " + "; ".join(matched))
    return "\r\n".join(lines) + "\r\n"


def download_video(url: str, kind: str, headers: str, output: Path) -> None:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("ffmpeg is not installed on this runner.")
    if kind == "hls":
        tool = shutil.which("N_m3u8DL-RE")
        if tool:
            temp = output.parent / "hls-work"
            temp.mkdir(exist_ok=True)
            cmd = [tool, url, "--save-dir", str(temp), "--save-name", output.stem,
                   "--thread-count", "16", "--download-retry-count", "5",
                   "--auto-select", "--no-log", "--no-date-info",
                   "--ui-language", "en-US", "--ffmpeg-binary-path", ffmpeg,
                   "-M", "format=mp4"]
            for line in headers.splitlines():
                if ":" in line:
                    cmd.extend(["-H", line.strip()])
            result = subprocess.run(cmd, capture_output=True, text=True, timeout=3600)
            candidates = sorted(temp.glob("*.mp4"), key=lambda p: p.stat().st_size, reverse=True)
            if result.returncode == 0 and candidates and candidates[0].stat().st_size:
                shutil.move(str(candidates[0]), str(output))
                return
            detail = (result.stderr or result.stdout or "HLS segment downloader failed").strip()
            emit("WARNING:HLS tool failed; trying FFmpeg: " + detail[-500:])
    command = [ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-headers", headers]
    if kind == "hls":
        command += ["-http_persistent", "1", "-http_multiple", "1"]
    command += ["-i", url, "-c", "copy", "-movflags", "+faststart", str(output)]
    result = subprocess.run(command, capture_output=True, text=True, timeout=3600)
    if result.returncode:
        raise RuntimeError("Media download failed: " + (result.stderr or "FFmpeg failed")[-850:])
    if not output.is_file() or output.stat().st_size == 0:
        raise RuntimeError("The media downloader produced an empty video.")


def collect_images(page) -> list[str]:
    # Scroll through the full page to trigger lazy-loaded reader/gallery images.
    for _ in range(18):
        page.evaluate("window.scrollBy(0, Math.max(650, window.innerHeight * 0.8))")
        page.wait_for_timeout(350)
    page.evaluate("window.scrollTo(0, 0)")
    values = page.evaluate("""() => {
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
        for (const entry of srcset.split(',')) add(entry.trim().split(/\\s+/)[0]);
      }
      for (const source of document.querySelectorAll('source[src], a[href]')) {
        const value = source.getAttribute('src') || source.getAttribute('href') || '';
        if (/\\.(jpe?g|png|webp|gif)(?:[?#]|$)/i.test(value)) add(value);
      }
      return found;
    }""")
    filtered = []
    for value in values:
        parsed = urlsplit(value)
        if parsed.scheme in ("http", "https") and re.search(r"\.(?:jpe?g|png|webp|gif)(?:[?#]|$)", value, re.I):
            if value not in filtered:
                filtered.append(value)
    return filtered


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("url")
    parser.add_argument("output_dir")
    args = parser.parse_args()
    validate_url(args.url)
    output_dir = Path(args.output_dir).resolve()
    output_dir.mkdir(parents=True, exist_ok=True)

    media = []
    pages = []
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(user_agent=UA, viewport={"width": 1365, "height": 950})
        def capture(request):
            value = request.url
            lower = value.lower()
            kind = None
            if ".m3u8" in lower:
                kind = "hls"
            elif ".mpd" in lower:
                kind = "dash"
            elif request.resource_type == "media" and re.search(r"\.(mp4|webm)(?:[?#]|$)", lower):
                kind = "file"
            if kind and not any(item["url"] == value for item in media):
                media.append({"url": value, "kind": kind})
                emit("STATUS:Detected video stream (" + kind + ").")
        context.on("request", capture)
        page = context.new_page()
        pages.append(page)
        emit("STATUS:Opening SaradaHentai page…")
        page.goto(args.url, wait_until="domcontentloaded", timeout=60000)
        page.set_default_timeout(6000)
        try:
            gate = page.locator("#age-enter")
            if gate.count() and gate.first.is_visible():
                emit("STATUS:Confirming the site's 18+ age gate…")
                gate.first.click()
                page.wait_for_timeout(1200)
        except Exception:
            pass
        page.wait_for_timeout(1500)
        category = page.locator("a.sd-card-cat").evaluate_all(
            "(nodes) => nodes.map(a => a.getAttribute('href') || '')"
        )
        category_text = " ".join(category).lower()
        if "/animation/" in category_text:
            content_type = "video"
        elif "/comic/" in category_text:
            content_type = "comic"
        elif "/pictures/" in category_text:
            content_type = "pictures"
        else:
            browser.close()
            raise RuntimeError("Could not identify the page type. Expected an Animation, Comic, or Pictures category link (.sd-card-cat).")

        title = page.evaluate("""() => {
          const og = document.querySelector('meta[property="og:title"]')?.content?.trim();
          return og || document.querySelector('h1')?.innerText?.trim() || document.title || 'saradahentai-download';
        }""")
        base = clean_name(title)
        emit("STATUS:Detected " + content_type.upper() + ": " + base)

        if content_type == "video":
            deadline = time.monotonic() + 35
            next_click = 0
            while time.monotonic() < deadline and not media:
                now = time.monotonic()
                if now >= next_click:
                    try:
                        play = page.locator(".fluid_initial_play").first
                        if play.count() and play.is_visible():
                            play.click(timeout=1800)
                            emit("STATUS:Started the video player…")
                    except Exception:
                        pass
                    # If an advert exposes its normal Skip Ad control, use it.
                    try:
                        skip = page.locator(".skip_button .js-skipHref").first
                        if skip.count() and skip.is_visible():
                            skip.click(timeout=1800)
                            emit("STATUS:Skipped the available player advertisement.")
                            page.wait_for_timeout(700)
                            try:
                                play = page.locator(".fluid_initial_play").first
                                if play.count() and play.is_visible():
                                    play.click(timeout=1800)
                            except Exception:
                                pass
                    except Exception:
                        pass
                    next_click = now + 1.0
                page.wait_for_timeout(300)
            cookies = context.cookies() if media else []
            browser.close()
            if not media:
                raise RuntimeError("No playable MP4/HLS/DASH request was observed after using the visible player controls. The player may have changed or may not expose a downloadable stream.")
            selected = media[0]
            output = output_dir / (base + ".mp4")
            emit("STATUS:Downloading the detected video stream…")
            download_video(selected["url"], selected["kind"],
                           scoped_headers(selected["url"], args.url, cookies), output)
            emit("Saved:" + str(output))
            return 0

        image_urls = collect_images(page)
        cookies = context.cookies()
        browser.close()

    if not image_urls:
        raise RuntimeError("No gallery page images were found. The page may load them through a different reader or require another interaction.")
    emit(f"STATUS:Found {len(image_urls)} image(s). Downloading pages…")
    session = requests.Session()
    session.headers.update({"User-Agent": UA, "Referer": args.url})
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
            response = session.get(image_url, timeout=45, stream=True)
            response.raise_for_status()
            suffix = Path(urlsplit(image_url).path).suffix.lower()
            if suffix not in (".jpg", ".jpeg", ".png", ".webp", ".gif"):
                content_type = response.headers.get("content-type", "").lower()
                suffix = ".png" if "png" in content_type else ".webp" if "webp" in content_type else ".jpg"
            target = image_dir / f"{index:04d}{suffix}"
            with target.open("wb") as handle:
                for chunk in response.iter_content(128 * 1024):
                    if chunk:
                        handle.write(chunk)
            if not target.stat().st_size:
                target.unlink(missing_ok=True)
                raise RuntimeError("empty image response")
            return index, target.name, None
        except Exception as exc:
            return index, None, str(exc)
    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        for index, filename, error in pool.map(fetch_one, enumerate(image_urls, 1)):
            if error:
                failures.append(f"image {index}: {error}")
            else:
                emit(f"STATUS:Downloaded {index}/{len(image_urls)} images…")
    downloaded = sorted(image_dir.glob("*"))
    if not downloaded:
        raise RuntimeError("No images could be downloaded.")
    archive = output_dir / (base + ".zip")
    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for image in downloaded:
            zf.write(image, image.name)
    emit(f"DONE:{len(downloaded)}/{len(image_urls)} images downloaded.")
    if failures:
        emit("WARNING:" + str(len(failures)) + " image(s) failed: " + "; ".join(failures[:8]))
    emit("ZIP:" + str(archive))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        emit("ERROR:" + str(exc))
        raise SystemExit(1)
