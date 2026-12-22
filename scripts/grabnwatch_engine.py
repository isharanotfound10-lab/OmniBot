#!/usr/bin/env python3
"""DOM-only GrabnWatch adapter. It never clicks the Grab or ad buttons."""
from __future__ import annotations

import argparse
import json
import re
import sys
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright


UA = ("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("video_url")
    args = parser.parse_args()
    parsed = urlparse(args.video_url)
    if parsed.scheme != "https" or not parsed.hostname:
        raise ValueError("Only HTTPS video-page URLs are supported.")

    entry = "https://grabnwatch.com/" + parsed.hostname.removeprefix("www.")
    with sync_playwright() as pw:
        # Match the browser configuration used by .testss so differences in
        # User-Agent and Chromium launch flags do not affect this comparison.
        browser = pw.chromium.launch(
            headless=True, args=["--no-sandbox", "--disable-dev-shm-usage"]
        )
        context = browser.new_context(
            user_agent=UA,
            viewport={"width": 1440, "height": 1000},
            ignore_https_errors=False,
        )
        page = context.new_page()
        page.set_default_timeout(15000)
        page.on("popup", lambda popup: popup.close())
        try:
            page.goto(entry, wait_until="domcontentloaded", timeout=60000)
            # Use the same short settle delay as .testss before inspecting DOM.
            page.wait_for_timeout(3000)
            # Give the page up to 15 seconds for its URL field to become visible.
            # This waits for the real form; it does not attempt to solve or bypass
            # any browser-verification or access challenge.
            input_selector = (
                'input#video_url, input[name="video_url"], input[name="url"], '
                'input[type="url"], input[type="text"]'
            )
            page.wait_for_function("""selector => [...document.querySelectorAll(selector)].some(node =>
                !!(node.offsetWidth || node.offsetHeight || node.getClientRects().length) &&
                !node.disabled
            )""", arg=input_selector, timeout=15000)
            # The service has changed its form markup before; discover the URL
            # field by stable attributes instead of relying on one generated ID.
            candidates = page.locator(input_selector)
            field = None
            for candidate in candidates.all():
                try:
                    if candidate.is_visible() and candidate.is_enabled():
                        field = candidate
                        if candidate.get_attribute("id") == "video_url" or candidate.get_attribute("name") == "video_url":
                            break
                except Exception:
                    continue
            if field is None:
                details = page.locator("input").evaluate_all("""nodes => nodes.map(node => ({
                    id: node.id, name: node.name, type: node.type,
                    visible: !!(node.offsetWidth || node.offsetHeight || node.getClientRects().length)
                }))""")
                raise RuntimeError(
                    "The video URL form was not found on the processing page "
                    f"(page title: {page.title()!r}, URL: {page.url!r}, inputs: {details!r})."
                )
            field.fill(args.video_url)
            # Submit the form through its owning form in the DOM.
            submitted = field.evaluate("""input => {
                const form = input.form || input.closest('form');
                if (!form) return false;
                form.requestSubmit();
                return true;
            }""")
            if not submitted:
                raise RuntimeError("The video URL field is not inside a submit form.")
            try:
                page.wait_for_function(
                    "() => document.querySelector('.result-links.media-download-controls') "
                    "|| document.querySelector('.media-quality-control')",
                    timeout=60000,
                )
            except Exception as wait_error:
                diagnostics = page.evaluate("""() => ({
                    title: document.title,
                    url: location.href,
                    body: (document.body?.innerText || '').slice(0, 1800),
                    forms: [...document.forms].map(form => ({
                        action: form.action, method: form.method,
                        inputs: [...form.querySelectorAll('input')].map(input => ({
                            name: input.name, id: input.id, type: input.type,
                            value: input.type === 'password' ? '[redacted]' : input.value
                        }))
                    }))
                })""")
                raise RuntimeError(
                    "The processing page did not expose download results within 60 seconds. "
                    f"Page diagnostics: {diagnostics!r}"
                ) from wait_error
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
                    command: commands.find(value => /ffmpeg\\s/i.test(value)) || '',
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
