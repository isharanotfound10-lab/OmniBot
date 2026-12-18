#!/usr/bin/env python3
"""JavLeak video downloader using the site's normal player/download controls.

The script does not solve CAPTCHAs, bypass DRM, or circumvent access controls.
"""
from __future__ import annotations

import argparse
import concurrent.futures
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import urlparse, urlsplit, urlunsplit

import requests
from playwright.sync_api import sync_playwright

UA = ("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
HEADERS = {"User-Agent": UA, "Accept": "*/*"}


def emit_status(value):
    print("STATUS:" + value, flush=True)


def safe_name(value):
    value = re.sub(r"\s*[-|–—:]?\s*(?:JavLeak|Jav Leak).*?$", "", value or "", flags=re.I)
    value = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "", value)
    value = re.sub(r"\s+", " ", value).strip(" .-_")
    if not value:
        value = "javleak-video"
    return value[:145].rstrip(" .") + ".mp4"


def validate_url(value):
    p = urlparse(value)
    host = (p.hostname or "").lower()
    if p.scheme != "https" or not (host == "javleak.com" or host.endswith(".javleak.com")):
        raise ValueError("Only HTTPS javleak.com video-page URLs are supported.")
    if p.path == "/" or not p.path:
        raise ValueError("Please provide a JavLeak video page, not the homepage.")
    return value


def page_title(page):
    try:
        return page.locator('meta[property="og:title"]').get_attribute("content", timeout=1000) or page.title()
    except Exception:
        try:
            return page.title()
        except Exception:
            return "javleak-video"


def wait_for_new_or_same_url(page, before, pages, timeout=12):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        for candidate in list(pages):
            try:
                if candidate.url and candidate.url != "about:blank" and candidate.url != before:
                    return candidate
            except Exception:
                pass
        try:
            if page.url != before:
                return page
        except Exception:
            pass
        page.wait_for_timeout(200)
    return page


def discover(page_url, selected_quality=None):
    candidates = []
    pages = []
    requests_seen = set()
    user_cookies = []
    user_agent = UA

    def capture_request(request):
        u = request.url
        low = u.lower()
        kind = "hls" if ".m3u8" in low else ("dash" if ".mpd" in low else
               ("file" if request.resource_type == "media" and any(x in low for x in (".mp4", ".webm")) else None))
        if kind and u not in requests_seen:
            requests_seen.add(u)
            try:
                # Preserve the headers used by Chromium for this exact media request.
                # Some media hosts reject a generic requests.get() without the
                # originating player frame's Referer/Origin.
                request_headers = request.all_headers()
            except Exception:
                request_headers = dict(request.headers)
            safe_request_headers = {
                key: value for key, value in request_headers.items()
                if key.lower() in {
                    "user-agent", "accept", "accept-language", "referer",
                    "origin", "authorization", "x-requested-with"
                }
            }
            candidates.append({
                "url": u,
                "kind": kind,
                "request_headers": safe_request_headers
            })

    def attach(p):
        if p not in pages:
            pages.append(p)
            p.on("popup", attach)

    def frame_with(active_page, selector):
        for frame in reversed(active_page.frames):
            try:
                if frame.locator(selector).count():
                    return frame
            except Exception:
                continue
        return active_page.main_frame

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(user_agent=user_agent, viewport={"width": 1365, "height": 900})
        context.on("request", capture_request)
        context.on("page", attach)
        page = context.new_page()
        attach(page)
        emit_status("Opening JavLeak video page…")
        page.goto(page_url, wait_until="domcontentloaded", timeout=60000)
        page.wait_for_timeout(1200)
        title = page_title(page)

        # Route 1: Player 2 opens a separate download host.
        player2 = page.locator('li a[href="#div3"]').first
        if player2.count() and player2.is_visible():
            emit_status("Selecting Player 2…")
            player2.click(timeout=10000)
            page.wait_for_timeout(700)
            overlay_frame = frame_with(page, 'div[style*="position:fixed"][style*="z-index:2147483647"]')
            overlay = overlay_frame.locator('div[style*="position:fixed"][style*="z-index:2147483647"]').first
            if overlay.count():
                try:
                    overlay.click(timeout=4000)
                except Exception:
                    pass
            else:
                # A transparent player surface may be inserted with equivalent inline styles.
                try:
                    frame_with(page, 'div[style*="position:fixed"][style*="cursor:pointer"]').locator('div[style*="position:fixed"][style*="cursor:pointer"]').first.click(timeout=2500)
                except Exception:
                    pass
            page.wait_for_timeout(1200)

            # The blue download SVG is inside the player overlay's outbound anchor.
            icon_selector = 'a:has(svg path[fill="#1db0ef"]), a:has(svg path[fill="#1DB0EF"]), a:has(svg path[style*="1db0ef"])'
            icon_frame = frame_with(page, icon_selector)
            outbound = icon_frame.locator(icon_selector).first
            if not outbound.count():
                outbound = icon_frame.locator('svg path[fill="#1db0ef"], svg path[fill="#1DB0EF"], svg path[style*="1db0ef"]').first.locator("xpath=ancestor::a[1]")
            if outbound.count():
                before = page.url
                try:
                    with page.expect_popup(timeout=2500) as pop:
                        outbound.click(timeout=5000)
                    dest = pop.value
                    attach(dest)
                except Exception:
                    outbound.click(timeout=5000)
                    dest = wait_for_new_or_same_url(page, before, pages)
                if dest and dest.url != page_url:
                    page = dest
                    page.wait_for_load_state("domcontentloaded", timeout=30000)
                    page.wait_for_timeout(500)
            else:
                emit_status("Player 2 download icon was not found; checking the Watch Movie player.")

        # Download host: quality options are explicit and include size.
        if "downloadv" in page.content().lower() or page.locator(".downloadv-item").count():
            options = []
            for a in page.locator(".downloadv a.downloadv-item").all():
                href = a.get_attribute("href") or ""
                text = re.sub(r"\s+", " ", a.inner_text()).strip()
                quality_match = re.search(r"(4k|2160p|1440p|1080p|720p|480p|360p)", text, re.I)
                size_match = re.search(r"\b\d+(?:\.\d+)?\s*(?:B|KB|MB|GB)\b", text, re.I)
                if href and quality_match:
                    quality = quality_match.group(1).lower()
                    if quality == "4k":
                        quality = "2160p"
                    options.append({"quality": quality, "size": size_match.group(0) if size_match else "size not shown",
                                    "label": text, "url": page.urljoin(href) if hasattr(page, "urljoin") else href})
            if selected_quality is None:
                browser.close()
                return {"mode": "downloadv", "title": title, "options": options}
            wanted = selected_quality.lower().replace(" ", "")
            chosen = next((o for o in options if o["quality"] == wanted), None)
            if not chosen:
                browser.close()
                raise RuntimeError("Selected quality is no longer available.")
            from urllib.parse import urljoin
            target = urljoin(page.url, chosen["url"])
            emit_status("Opening selected " + chosen["quality"] + " download…")
            page.goto(target, wait_until="domcontentloaded", timeout=30000)
            page.wait_for_timeout(500)
            button = page.locator("button.g-recaptcha, button.submit-btn").first
            if button.count():
                before = page.url
                try:
                    button.click(timeout=8000)
                except Exception:
                    pass
                page.wait_for_timeout(1200)
                # Do not solve or work around an actual Google challenge.
                challenge = page.locator('iframe[src*="recaptcha/api2/bframe"], iframe[src*="recaptcha/enterprise/bframe"], iframe[title*="challenge" i]').count()
                if challenge:
                    browser.close()
                    raise RuntimeError("The download host presented a reCAPTCHA challenge. OmniBot will not solve or bypass it; complete the challenge manually in a browser.")
                download_anchor = page.locator('a.submit-btn[href^="http"], a[href*=".mp4"]').first
                if download_anchor.count():
                    direct = download_anchor.get_attribute("href")
                    if direct:
                        candidates.append({"url": direct, "kind": "file"})
                if not candidates:
                    # Some providers navigate directly after a successful normal click.
                    for candidate in pages:
                        if candidate.url != before and candidate.url.startswith(("http://", "https://")):
                            if re.search(r"\.(?:mp4|m3u8)(?:\?|$)", candidate.url, re.I):
                                candidates.append({"url": candidate.url, "kind": "file" if ".mp4" in candidate.url.lower() else "hls"})
            try:
                user_cookies = context.cookies()
            except Exception:
                pass
            browser.close()
            return {"mode": "resolved", "title": title, "options": [chosen], "candidates": candidates,
                    "cookies": user_cookies, "user_agent": user_agent, "referer": page.url}

        # Route 2: Watch Movie Video.js player with its quality menu.
        watch = page.locator('li a[href="#div2"]').first
        if watch.count():
            watch.click(timeout=10000)
            page.wait_for_timeout(500)
        player_frame = frame_with(page, "button.vjs-title-strip__badge[data-role='quality']")
        quality_button = player_frame.locator("button.vjs-title-strip__badge[data-role='quality']").first
        if quality_button.count():
            quality_button.click(timeout=5000)
            menu_items = player_frame.locator(".vjs-qbadge-menu__item")
            options = []
            for item in menu_items.all():
                label = re.sub(r"\s+", " ", item.locator(".vjs-qbadge-menu__label").inner_text()).strip()
                if label:
                    options.append({"quality": label.lower(), "size": "size not shown", "label": label})
            if selected_quality is None:
                browser.close()
                return {"mode": "videojs", "title": title, "options": options}
            wanted = selected_quality.lower().replace(" ", "")
            chosen = next((o for o in options if o["quality"].replace(" ", "") == wanted), None)
            if not chosen:
                browser.close()
                raise RuntimeError("Selected player quality is no longer available.")
            item = player_frame.locator(".vjs-qbadge-menu__item").filter(has_text=re.compile("^" + re.escape(chosen["label"]) + "$", re.I)).first
            item.click(timeout=5000)
            page.wait_for_timeout(400)
            play = player_frame.locator("button.vjs-big-play-button").first
            if play.count() and play.is_visible():
                play.click(timeout=5000)
            emit_status("Starting " + chosen["label"] + " playback and capturing its media stream…")
            deadline = time.monotonic() + 35
            while time.monotonic() < deadline and not candidates:
                page.wait_for_timeout(300)
            try:
                user_cookies = context.cookies()
            except Exception:
                pass
            browser.close()
            return {"mode": "resolved", "title": title, "options": [chosen], "candidates": candidates,
                    "cookies": user_cookies, "user_agent": user_agent, "referer": page_url}

        browser.close()
        raise RuntimeError("Neither the Player 2 download route nor the Watch Movie Video.js player was found.")


def cookie_header(cookies, url):
    parsed = urlsplit(url)
    host = (parsed.hostname or "").lower()
    path = parsed.path or "/"
    values = []
    for c in cookies:
        domain = (c.get("domain") or "").lstrip(".").lower()
        cpath = c.get("path") or "/"
        if (host == domain or host.endswith("." + domain)) and path.startswith(cpath):
            if not c.get("secure") or parsed.scheme == "https":
                values.append(c["name"] + "=" + c["value"])
    return "; ".join(values)


def download_ranges(url, output, referer, cookies, request_headers=None, connections=16):
    # Start with the actual Chromium media-request headers when available.
    # Retain safe defaults for fields that were not exposed by Playwright.
    headers = dict(HEADERS)
    for key, value in (request_headers or {}).items():
        if key.lower() in {
            "user-agent", "accept", "accept-language", "referer",
            "origin", "authorization", "x-requested-with"
        } and value:
            headers[key] = value
    if referer and not any(k.lower() == "referer" for k in headers):
        headers["Referer"] = referer
    cookie = cookie_header(cookies, url)
    if cookie:
        headers["Cookie"] = cookie
    with requests.get(url, headers=headers, stream=True, timeout=(30, 90), allow_redirects=True) as r:
        if r.status_code == 403:
            raise RuntimeError(
                "The media host returned HTTP 403 even with Chromium's captured request headers. "
                "The host may require a fresh player-generated URL or may deny this runner. "
                "Check whether the browser's own media request succeeded."
            )
        r.raise_for_status()
        total = int(r.headers.get("Content-Length", "0") or 0)
        final_url = r.url
        cd = r.headers.get("Content-Disposition", "")
        match = re.search(r'filename\*?=(?:UTF-8\'\')?["\']?([^;"\']+)', cd, re.I)
        name = Path(match.group(1)).name if match else Path(urlsplit(final_url).path).name
        if not name or "." not in name:
            name = output.name
        if total <= 0 or total < 8 * 1024 * 1024 or r.status_code == 206:
            with requests.get(final_url, headers=headers, stream=True, timeout=(30, 180)) as full:
                full.raise_for_status()
                with output.open("wb") as f:
                    for chunk in full.iter_content(1024 * 1024):
                        if chunk:
                            f.write(chunk)
            return name
    chunk = (total + connections - 1) // connections
    spans = [(i, i * chunk, min(total - 1, (i + 1) * chunk - 1)) for i in range(connections) if i * chunk < total]
    with tempfile.TemporaryDirectory(prefix="javleak-parts-", dir=str(output.parent)) as td:
        def fetch(span):
            i, start, end = span
            h = dict(headers)
            h["Range"] = f"bytes={start}-{end}"
            with requests.get(final_url, headers=h, stream=True, timeout=(30, 180)) as r:
                if r.status_code != 206 or not r.headers.get("Content-Range", "").startswith(f"bytes {start}-{end}/"):
                    raise RuntimeError("The file host does not support reliable parallel byte-range downloads.")
                part = Path(td) / f"{i:03d}.part"
                with part.open("wb") as f:
                    for data in r.iter_content(1024 * 1024):
                        if data:
                            f.write(data)
            if part.stat().st_size != end - start + 1:
                raise RuntimeError("A parallel download chunk was incomplete.")
            return i, part
        with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, min(32, connections))) as pool:
            parts = sorted(pool.map(fetch, spans))
        with output.open("wb") as f:
            for _, part in parts:
                with part.open("rb") as src:
                    shutil.copyfileobj(src, f, 1024 * 1024)
    if output.stat().st_size != total:
        raise RuntimeError("Final file size did not match the server's Content-Length.")
    return name


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("url")
    ap.add_argument("output_dir")
    ap.add_argument("--list", action="store_true")
    ap.add_argument("--quality")
    args = ap.parse_args()
    validate_url(args.url)
    outdir = Path(args.output_dir).resolve()
    outdir.mkdir(parents=True, exist_ok=True)

    try:
        result = discover(args.url, args.quality)
        if args.list:
            print("OPTIONS:" + json.dumps({"mode": result["mode"], "title": result["title"], "options": result["options"]}), flush=True)
            return 0
        if result["mode"] != "resolved":
            raise RuntimeError("No quality was selected.")
        candidates = result["candidates"]
        if not candidates:
            raise RuntimeError("No downloadable media request was observed after starting the selected player.")
        media = candidates[-1] if result["mode"] == "resolved" else candidates[0]
        title = safe_name(result["title"])
        target = outdir / title
        emit_status("Downloading " + result["options"][0]["quality"] + "…")
        if media["kind"] in ("hls", "dash"):
            tool = shutil.which("N_m3u8DL-RE")
            if not tool:
                raise RuntimeError("N_m3u8DL-RE is not installed.")
            header_lines = ["User-Agent: " + result["user_agent"], "Referer: " + result["referer"]]
            ck = cookie_header(result["cookies"], media["url"])
            if ck:
                header_lines.append("Cookie: " + ck)
            with tempfile.TemporaryDirectory(prefix="javleak-hls-", dir=str(outdir)) as td:
                cmd = [tool, media["url"], "--save-dir", td, "--save-name", target.stem,
                       "--thread-count", str(max(1, min(32, int(os.environ.get("JAVLEAK_HLS_THREADS", "16"))))),
                       "--download-retry-count", "5", "--auto-select", "--no-log", "--no-date-info",
                       "--ui-language", "en-US", "--ffmpeg-binary-path", shutil.which("ffmpeg") or "ffmpeg",
                       "-M", "format=mp4"]
                for h in header_lines:
                    cmd.extend(["-H", h])
                completed = subprocess.run(cmd, capture_output=True, text=True, timeout=3600)
                if completed.returncode:
                    raise RuntimeError((completed.stderr or completed.stdout or "HLS download failed")[-1200:])
                files = sorted(Path(td).glob("*.mp4"), key=lambda x: x.stat().st_size, reverse=True)
                if not files:
                    raise RuntimeError("HLS downloader did not produce an MP4.")
                shutil.move(str(files[0]), str(target))
        else:
            name = download_ranges(
                media["url"], target, result["referer"], result["cookies"],
                request_headers=media.get("request_headers")
            )
            if name and name.lower().endswith(".mp4") and name != target.name:
                # Prefer the server's original filename when it is meaningful.
                safe = safe_name(Path(name).stem)
                renamed = outdir / safe
                if target.exists():
                    target.rename(renamed)
                    target = renamed
        print("Saved:" + str(target), flush=True)
        return 0
    except Exception as exc:
        print("ERROR:" + str(exc), file=sys.stderr, flush=True)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
