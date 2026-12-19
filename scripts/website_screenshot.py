#!/usr/bin/env python3
"""Capture a browser screenshot of a public website after a 3-second settle delay."""
import argparse
import ipaddress
import json
import socket
import sys
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright

UA = ("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")


def public_http_url(value):
    value = value.strip()
    if not value:
        raise ValueError("Provide a website URL, e.g. .testss example.com")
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
    parser.add_argument("--screenshot", required=True)
    args = parser.parse_args()
    url = public_http_url(args.website)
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
                request_url = route.request.url
                parsed = urlparse(request_url)
                if parsed.scheme not in ("http", "https") or not parsed.hostname:
                    return route.abort()
                if not is_public_host(parsed.hostname):
                    return route.abort()
                return route.continue_()

            page.route("**/*", guard_request)
            response = page.goto(url, wait_until="domcontentloaded", timeout=60000)
            page.wait_for_timeout(3000)
            page.screenshot(path=args.screenshot, full_page=False, animations="disabled", timeout=30000)
            print(json.dumps({
                "requested_url": url,
                "final_url": page.url,
                "status": response.status if response else None,
                "title": page.title(),
                "screenshot": args.screenshot
            }, ensure_ascii=False))
        finally:
            browser.close()


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print("ERROR: " + str(exc), file=sys.stderr)
        raise SystemExit(1)
