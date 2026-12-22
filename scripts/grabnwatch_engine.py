#!/usr/bin/env python3
"""DOM-only GrabnWatch adapter. It never clicks the Grab or ad buttons."""
from __future__ import annotations

import argparse
import json
import re
import sys
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("video_url")
    args = parser.parse_args()
    parsed = urlparse(args.video_url)
    if parsed.scheme != "https" or not parsed.hostname:
        raise ValueError("Only HTTPS video-page URLs are supported.")

    entry = "https://grabnwatch.com/" + parsed.hostname.removeprefix("www.")
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        context = browser.new_context()
        page = context.new_page()
        page.set_default_timeout(15000)
        page.on("popup", lambda popup: popup.close())
        try:
            page.goto(entry, wait_until="domcontentloaded", timeout=60000)
            field = page.locator("#video_url")
            field.wait_for(state="visible")
            field.fill(args.video_url)
            # Submit the form through the DOM; no physical mouse interaction.
            page.locator("#downloadForm").evaluate("(form) => form.requestSubmit()")
            page.locator(".result-links.media-download-controls").wait_for(
                state="attached", timeout=15000
            )
            page.wait_for_function(
                "() => document.querySelectorAll('.media-quality-control').length > 0",
                timeout=15000,
            )

            qualities = page.locator(".media-quality-control").evaluate_all("""groups => groups.map(group => {
                const link = group.querySelector('a.media-quality-button');
                const button = group.querySelector('button.media-quality-action');
                const target = button?.getAttribute('data-bs-target');
                const panel = target ? document.querySelector(target) : null;
                // Expanding the manual panel is a DOM action; never activate its ad button.
                if (button) button.click();
                const commands = panel ? [...panel.querySelectorAll('pre code')].map(node => node.innerText || node.textContent || '') : [];
                return {
                    label: (link?.querySelector('.media-quality-label')?.innerText || group.getAttribute('aria-label') || '').trim(),
                    size: (link?.querySelector('.media-size-label')?.innerText || '').trim(),
                    command: commands.find(value => /ffmpeg\s/i.test(value)) || '',
                    panelPresent: !!panel
                };
            }).filter(item => item.label)""")

            for item in qualities:
                command = item["command"]
                url_match = re.search(r'-i\s+["\'](https?://[^"\']+)["\']', command)
                headers_match = re.search(r"-headers\s+\$?'((?:\\.|[^'])*)'", command)
                item["direct_url"] = url_match.group(1) if url_match else ""
                raw_headers = headers_match.group(1) if headers_match else ""
                item["headers"] = raw_headers.replace(r"\r", "\r").replace(r"\n", "\n")
                item.pop("command", None)
                item.pop("panelPresent", None)
                media = urlparse(item["direct_url"]) if item["direct_url"] else None
                if not media or media.scheme != "https":
                    item["direct_url"] = ""
            print(json.dumps({"entry": entry, "qualities": qualities}, ensure_ascii=False))
        finally:
            context.close()
            browser.close()


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print("Video source extraction failed: " + str(exc), file=sys.stderr)
        sys.exit(1)
