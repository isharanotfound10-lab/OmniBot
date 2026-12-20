#!/usr/bin/env python3
"""Export the complete rendered DOM tree for browser DevTools Elements inspection."""
import argparse
import ipaddress
import json
import socket
import sys
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright

UA = ("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")


def normalize_url(value):
    value = value.strip()
    if not value:
        raise ValueError("Provide a URL, e.g. .copyelemets https://example.com")
    if "://" not in value:
        value = "https://" + value
    parsed = urlparse(value)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise ValueError("Only public HTTP and HTTPS websites are supported.")
    if parsed.username or parsed.password:
        raise ValueError("URLs containing embedded credentials are not supported.")
    return value


def is_public_host(host):
    try:
        addresses = {ipaddress.ip_address(host)}
    except ValueError:
        try:
            addresses = {ipaddress.ip_address(item[4][0])
                         for item in socket.getaddrinfo(host, None, type=socket.SOCK_STREAM)}
        except OSError:
            return False
    return bool(addresses) and all(address.is_global for address in addresses)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("website")
    parser.add_argument("--output", required=True)
    args = parser.parse_args()
    url = normalize_url(args.website)
    if not is_public_host(urlparse(url).hostname):
        raise ValueError("That host does not resolve to a public IP address.")

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            headless=True, args=["--no-sandbox", "--disable-dev-shm-usage"]
        )
        try:
            page = browser.new_page(
                user_agent=UA, viewport={"width": 1440, "height": 1000},
                ignore_https_errors=False
            )

            def guard_request(route):
                parsed = urlparse(route.request.url)
                if parsed.scheme not in ("http", "https") or not parsed.hostname:
                    return route.abort()
                if not is_public_host(parsed.hostname):
                    return route.abort()
                return route.continue_()

            # Block popups so advertising clicks cannot navigate the inspector away.
            page.on("popup", lambda popup: popup.close())
            page.route("**/*", guard_request)
            response = page.goto(url, wait_until="domcontentloaded", timeout=60000)
            page.wait_for_timeout(3000)

            # Export the actual rendered document tree, not a shortened element inventory.
            # Keep the browser's live DOM structure and redact form values before writing.
            frames = []
            total_elements = 0
            for index, frame in enumerate(page.frames, start=1):
                try:
                    data = frame.evaluate("""() => {
                        const root = document.documentElement;
                        if (!root) return { html: '', title: document.title, url: location.href,
                                            count: 0, shadows: [] };
                        const clone = root.cloneNode(true);
                        clone.querySelectorAll('input, textarea, select').forEach(el => {
                            el.removeAttribute('value');
                            if (el.tagName === 'INPUT') {
                                el.setAttribute('value', '[REDACTED]');
                                if ('value' in el) el.value = '';
                            }
                            if (el.tagName === 'TEXTAREA') el.textContent = '[REDACTED]';
                            if (el.tagName === 'SELECT') {
                                el.querySelectorAll('option').forEach(option =>
                                    option.removeAttribute('selected'));
                            }
                        });
                        clone.querySelectorAll('[contenteditable="true"]').forEach(el => {
                            el.textContent = '[EDITABLE CONTENT REDACTED]';
                        });
                        const shadows = [];
                        document.querySelectorAll('*').forEach((el, i) => {
                            if (el.shadowRoot) {
                                const shadow = el.shadowRoot.cloneNode(true);
                                shadow.querySelectorAll('input, textarea, select').forEach(control => {
                                    control.removeAttribute('value');
                                    if (control.tagName === 'TEXTAREA') control.textContent = '[REDACTED]';
                                });
                                shadows.push({
                                    host: el.tagName.toLowerCase() +
                                        (el.id ? '#' + el.id : '') +
                                        (typeof el.className === 'string' && el.className
                                            ? '.' + el.className.trim().split(/\\s+/).join('.') : ''),
                                    html: shadow.innerHTML
                                });
                            }
                        });
                        return {
                            html: '<!DOCTYPE html>\\n' + clone.outerHTML,
                            title: document.title,
                            url: location.href,
                            count: document.querySelectorAll('*').length,
                            shadows
                        };
                    }""")
                    frames.append({"index": index, **data})
                    total_elements += data.get("count", 0)
                except Exception as exc:
                    frames.append({"index": index, "url": frame.url,
                                   "error": str(exc), "html": "", "shadows": []})

            with open(args.output, "w", encoding="utf-8") as output:
                output.write("<!-- Complete rendered DOM export for DevTools Elements inspection. -->\\n")
                output.write("<!-- Form values and editable field contents are redacted. -->\\n")
                for frame in frames:
                    output.write("\\n<!-- FRAME " + str(frame["index"]) + ": " +
                                 frame.get("url", "") + " -->\\n")
                    if frame.get("error"):
                        output.write("<!-- Frame capture error: " +
                                     frame["error"].replace("--", "—") + " -->\\n")
                    output.write(frame.get("html", ""))
                    for shadow_index, shadow in enumerate(frame.get("shadows", []), start=1):
                        output.write("\\n<!-- SHADOW ROOT " + str(shadow_index) +
                                     " hosted by " + shadow["host"] + " -->\\n")
                        output.write("<template shadowrootmode=\"open\">" +
                                     shadow["html"] + "</template>\\n")

            print(json.dumps({
                "title": frames[0].get("title", "") if frames else "",
                "final_url": frames[0].get("url", url) if frames else url,
                "status": response.status if response else None,
                "element_count": total_elements,
                "frame_count": len(frames),
                "output": args.output
            }, ensure_ascii=False))
        finally:
            browser.close()


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print("ERROR: " + str(exc), file=sys.stderr)
        raise SystemExit(1)
