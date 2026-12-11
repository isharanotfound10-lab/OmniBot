#!/usr/bin/env python3
"""Drive YTDownloader's public browser UI with Playwright.

Only use this workflow for videos you own or are authorized to download.
The MP4 quality buttons are advertised by the site as including sound.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

from playwright.sync_api import TimeoutError as PlaywrightTimeoutError
from playwright.sync_api import sync_playwright

SITE_URL = "https://ytsdownloader.com/"


def emit_progress(received: float, total: float) -> None:
    if total > 0:
        print(f"PROGRESS|{int(received)}|{int(total)}", flush=True)


def open_preview(page, url: str, timeout_ms: int) -> dict:
    # This is a client-rendered Next.js form. Waiting only for DOMContentLoaded
    # can race hydration: Chromium then performs a native GET to "/?" instead
    # of the site's JavaScript submit handler.
    page.goto(SITE_URL, wait_until="load", timeout=timeout_ms)
    try:
        page.wait_for_load_state("networkidle", timeout=min(timeout_ms, 15000))
    except PlaywrightTimeoutError:
        # Ad/analytics requests may keep the network busy; load + hydration
        # settling below is sufficient to continue.
        pass
    page.wait_for_timeout(1800)

    form = page.locator(".hero-downloader-card form").first
    form.wait_for(state="visible", timeout=timeout_ms)
    input_box = form.locator('input[type="url"]').first
    input_box.fill(url)
    submit = form.locator('button[type="submit"]').first
    submit.click(no_wait_after=True)

    # The site keeps a hidden placeholder preview in the DOM alongside the
    # active result. Restrict the locator to visible previews to avoid strict
    # mode failures, then scope preview metadata to that active element.
    preview = page.locator(".downloader-preview:visible").last
    try:
        preview.wait_for(state="visible", timeout=timeout_ms)
    except PlaywrightTimeoutError as error:
        current_url = page.url
        page_title = page.title()
        alert = page.locator('[role="alert"]:visible').all_inner_texts()
        body_text = page.locator("body").inner_text(timeout=5000)
        excerpt = " ".join(body_text.split())[:500]
        raise RuntimeError(
            "The YTDownloader form did not return a preview. "
            f"Current page: {current_url}; title: {page_title}; "
            f"visible alerts: {alert}; page text: {excerpt}"
        ) from error

    title = preview.locator(".downloader-preview__title").first.inner_text().strip()
    sublines = preview.locator(".downloader-preview__sub").all_inner_texts()
    formats = []
    for button in page.locator(".downloader-formats .format-tile").all():
        label = (button.get_attribute("aria-label") or button.inner_text()).strip()
        match = re.search(r"(\d{3,4})p", label, re.I)
        if not match:
            continue
        formats.append({
            "height": int(match.group(1)),
            "label": f"{match.group(1)}p MP4",
            "aria_label": label,
        })
    if not formats:
        raise RuntimeError("The site did not show any downloadable MP4 quality buttons.")
    return {
        "title": title or "YouTube video",
        "details": sublines,
        "options": formats,
    }


def inspect(url: str, timeout_ms: int) -> dict:
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        try:
            page = browser.new_page(accept_downloads=True)
            data = open_preview(page, url, timeout_ms)
            return data
        finally:
            browser.close()


def download(url: str, height: int, output_dir: Path, timeout_ms: int) -> Path:
    output_dir.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        try:
            context = browser.new_context(accept_downloads=True)
            page = context.new_page()
            data = open_preview(page, url, timeout_ms)
            selected = next((item for item in data["options"] if item["height"] == height), None)
            if not selected:
                raise RuntimeError(f"The site does not offer {height}p MP4 for this video.")

            cdp = context.new_cdp_session(page)
            cdp.send("Browser.setDownloadBehavior", {
                "behavior": "allow",
                "downloadPath": str(output_dir.resolve()),
                "eventsEnabled": True,
            })
            cdp.on("Browser.downloadProgress", lambda event: (
                emit_progress(event.get("receivedBytes", 0), event.get("totalBytes", 0))
                if event.get("state") == "inProgress" else None
            ))

            button = page.locator(".downloader-formats .format-tile").filter(
                has_text=f"{height}p"
            ).first
            if button.count() == 0:
                button = page.locator(
                    ".downloader-formats .format-tile[aria-label="
                    + json.dumps(selected["aria_label"]) + "]"
                ).first

            try:
                with page.expect_download(timeout=timeout_ms) as download_info:
                    button.click()
                item = download_info.value
                suggested = Path(item.suggested_filename).name
                if not suggested:
                    suggested = f"youtube-{height}p.mp4"
                destination = output_dir / suggested
                await_path = item.path()
                if await_path is None:
                    raise RuntimeError("The browser did not produce a downloadable file.")
                item.save_as(str(destination))
            except PlaywrightTimeoutError as error:
                raise RuntimeError("The site did not start the selected MP4 download in time.") from error

            if not destination.is_file() or destination.stat().st_size == 0:
                raise RuntimeError("The site returned an empty or missing MP4 file.")
            print(f"SAVED|{destination.resolve()}", flush=True)
            return destination
        finally:
            browser.close()


def main() -> int:
    parser = argparse.ArgumentParser(description="Download an authorized YouTube video through YTDownloader.")
    parser.add_argument("url")
    parser.add_argument("--inspect", action="store_true")
    parser.add_argument("--height", type=int)
    parser.add_argument("--output-dir", default="temp/youtube")
    parser.add_argument("--timeout", type=int, default=120000)
    args = parser.parse_args()
    try:
        if args.inspect:
            print(json.dumps(inspect(args.url, args.timeout), ensure_ascii=False))
            return 0
        if not args.height or args.height < 1:
            raise ValueError("Choose one of the available video qualities.")
        saved = download(args.url, args.height, Path(args.output_dir), args.timeout)
        return 0 if saved.is_file() else 1
    except KeyboardInterrupt:
        print("Download cancelled.", file=sys.stderr)
        return 130
    except Exception as error:
        print(f"ERROR: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
