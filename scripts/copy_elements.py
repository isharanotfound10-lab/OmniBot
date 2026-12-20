#!/usr/bin/env python3
"""Capture the rendered DOM and element inventory for OmniBot selector debugging."""
import argparse
import ipaddress
import json
import socket
import sys
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright

UA = ("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
MAX_REPORT_BYTES = 8 * 1024 * 1024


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

            page.route("**/*", guard_request)
            response = page.goto(url, wait_until="domcontentloaded", timeout=60000)
            page.wait_for_timeout(3000)
            snapshot = page.evaluate("""() => {
                const clone = document.documentElement.cloneNode(true);
                clone.querySelectorAll('input, textarea, select').forEach(el => {
                    el.removeAttribute('value');
                    if (el.tagName === 'TEXTAREA') el.textContent = '[REDACTED]';
                    if (el.tagName === 'SELECT') {
                        el.querySelectorAll('option').forEach(option => option.removeAttribute('selected'));
                    }
                });
                const liveElements = Array.from(document.querySelectorAll('*'));
                const safeElements = Array.from(clone.querySelectorAll('*'));
                const elements = liveElements.map((el, index) => ({

                    index: index + 1,
                    tag: el.tagName.toLowerCase(),
                    id: el.id || '',
                    classes: typeof el.className === 'string' ? el.className : '',
                    attributes: Array.from(el.attributes).reduce((out, attr) => {
                        out[attr.name] = /^(value|srcdoc)$/i.test(attr.name) ? '[REDACTED]' : attr.value;
                        return out;
                    }, {}),
                    text: /^(INPUT|TEXTAREA|SELECT)$/i.test(el.tagName)
                        ? '[FORM VALUE REDACTED]'
                        : (el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 500),
                    outerHTML: (safeElements[index]?.outerHTML || '').slice(0, 12000)
                }));
                return {
                    title: document.title,
                    url: location.href,
                    readyState: document.readyState,
                    viewport: { width: innerWidth, height: innerHeight },
                    elementCount: elements.length,
                    elements,
                    html: '<!DOCTYPE html>\\n' + clone.outerHTML
                };
            }""")

            lines = [
                "OMNIBOT RENDERED PAGE INSPECTION",
                "=" * 36,
                "Requested URL: " + url,
                "Final URL: " + snapshot["url"],
                "Title: " + snapshot["title"],
                "HTTP status: " + (str(response.status) if response else "unknown"),
                "Document state: " + snapshot["readyState"],
                "Viewport: " + str(snapshot["viewport"]),
                "Element count: " + str(snapshot["elementCount"]),
                "",
                "ELEMENT INVENTORY (DOM order)",
                "=" * 36,
            ]
            for item in snapshot["elements"]:
                lines.extend([
                    f'[{item["index"]}] <{item["tag"]}>',
                    "id: " + item["id"],
                    "class: " + item["classes"],
                    "attributes: " + json.dumps(item["attributes"], ensure_ascii=False),
                    "text: " + item["text"],
                    "outerHTML:",
                    item["outerHTML"],
                    "-" * 36,
                ])
            lines.extend(["", "FULL RENDERED HTML", "=" * 36, snapshot["html"]])
            report = "\n".join(lines)
            encoded = report.encode("utf-8")
            if len(encoded) > MAX_REPORT_BYTES:
                suffix = "\n\n[REPORT TRUNCATED AT 8 MiB. Element inventory is ordered by DOM position.]"
                encoded = encoded[:MAX_REPORT_BYTES - len(suffix.encode("utf-8"))]
                report = encoded.decode("utf-8", errors="ignore") + suffix
            with open(args.output, "w", encoding="utf-8") as output:
                output.write(report)
            print(json.dumps({
                "title": snapshot["title"],
                "final_url": snapshot["url"],
                "status": response.status if response else None,
                "element_count": snapshot["elementCount"],
                "output": args.output,
                "bytes": len(report.encode("utf-8"))
            }, ensure_ascii=False))
        finally:
            browser.close()


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print("ERROR: " + str(exc), file=sys.stderr)
        raise SystemExit(1)
