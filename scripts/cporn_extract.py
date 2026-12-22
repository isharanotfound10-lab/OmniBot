import argparse
import ipaddress
import json
import re
import socket
import sys
import time
from pathlib import Path
from urllib.parse import urljoin, urlparse
from playwright.sync_api import sync_playwright

UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
ALLOWED_PAGE_HOSTS = {"www.cartoonporn.com", "cartoonporn.com"}
PLAYER_SELECTOR = "#kt_player .fp-player, #kt_player, .fp-player"
AGE_VERIFY_SELECTOR = "button#agego-cta-verify"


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


def is_media_url(value):
    if not value:
        return False
    parsed = urlparse(value)
    return (
        parsed.scheme == "https"
        and parsed.hostname in ALLOWED_PAGE_HOSTS
        and ("/get_file/" in parsed.path.lower()
             or parsed.path.lower().endswith((".mp4", ".webm")))
    )


def click_age_gate(page):
    for frame in list(page.frames):
        try:
            button = frame.locator(AGE_VERIFY_SELECTOR).first
            if button.is_visible() and button.is_enabled():
                button.click(timeout=2500)
                page.wait_for_timeout(500)
        except Exception:
            continue


def get_player_url(page, captured):
    # The player may be hosted in a same-page iframe. Inspect every frame and
    # do not require the <video> element to be visible.
    for frame in list(page.frames):
        try:
            candidates = frame.locator("video").evaluate_all(
                """videos => videos.flatMap(video => [
                    video.getAttribute('src') || '',
                    video.currentSrc || '',
                    video.querySelector('source[src]')?.getAttribute('src') || ''
                ])"""
            )
            for value in candidates:
                candidate = urljoin(frame.url, value)
                if is_media_url(candidate):
                    return candidate
        except Exception:
            pass
        try:
            resources = frame.evaluate("performance.getEntriesByType('resource').map(x => x.name)")
            for value in reversed(resources):
                candidate = urljoin(frame.url, value)
                if is_media_url(candidate):
                    return candidate
        except Exception:
            pass

    for value in reversed(captured):
        if is_media_url(value):
            return value
    return ""


def player_diagnostics(page):
    details = []
    for frame in list(page.frames):
        try:
            data = frame.locator("video").evaluate_all(
                """videos => videos.map(v => ({
                    src: v.getAttribute('src') || '', currentSrc: v.currentSrc || '',
                    sources: Array.from(v.querySelectorAll('source')).map(s => s.src)
                }))"""
            )
            for item in data:
                for key in ("src", "currentSrc"):
                    value = item.get(key, "")
                    if value:
                        parsed = urlparse(urljoin(frame.url, value))
                        details.append(f"{key}={parsed.hostname}{parsed.path}")
                for value in item.get("sources", []):
                    parsed = urlparse(value)
                    details.append(f"source={parsed.hostname}{parsed.path}")
        except Exception:
            continue
    return "; ".join(details[:8]) or "No video element found in any frame."


def activate_player(page):
    # Dispatch a click on the player element itself. This avoids coordinate
    # clicks landing on an overlapping ad layer or unrelated page element.
    for frame in list(page.frames):
        for selector in (".fp-player", "#kt_player"):
            try:
                player = frame.locator(selector).first
                if player.count() and player.is_visible():
                    player.evaluate("(element) => element.click()")
                    return True
            except Exception:
                continue
    return False


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("url")
    parser.add_argument("--failure-screenshot", required=True)
    args = parser.parse_args()
    parsed = urlparse(args.url)
    if parsed.scheme != "https" or parsed.hostname not in ALLOWED_PAGE_HOSTS or parsed.path == "/":
        raise ValueError("Only HTTPS CartoonPorn video-page URLs are supported.")

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True, args=["--no-sandbox", "--disable-dev-shm-usage"])
        # Match the same Playwright page configuration used by .testss.
        page = browser.new_page(
            user_agent=UA,
            viewport={"width": 1440, "height": 1000},
            ignore_https_errors=False
        )
        page.set_default_timeout(12000)

        # Use the same public-host request guard as .testss. This permits
        # normal public third-party resources and redirects while rejecting
        # requests to private/local network addresses.
        def guard_request(route):
            request_url = route.request.url
            parsed_request = urlparse(request_url)
            if parsed_request.scheme not in ("http", "https") or not parsed_request.hostname:
                return route.abort()
            if not is_public_host(parsed_request.hostname):
                return route.abort()
            return route.continue_()

        page.route("**/*", guard_request)
        captured = []

        def remember_request(request):
            if is_media_url(request.url) and request.url not in captured:
                captured.append(request.url)

        page.on("request", remember_request)
        page.on("response", lambda response: remember_request(response.request))

        try:
            try:
                last_error = "No direct video URL was exposed."
                for attempt in range(1, 6):
                    if attempt > 1:
                        print(f"RETRY:{attempt}/5:Reopening video page", flush=True)
                    try:
                        # Use the same navigation readiness condition as .testss.
                        page.goto(args.url, wait_until="domcontentloaded", timeout=60000)
                        # Match .testss: allow the page three seconds to settle
                        # before inspecting or interacting with its contents.
                        page.wait_for_timeout(3000)
                        if page.url.startswith("chrome-error://"):
                            raise RuntimeError("Chromium displayed its internal navigation error page.")
                    except Exception as nav_exc:
                        last_error = f"Page navigation failed on attempt {attempt}/5: {nav_exc}"
                        print("NAVIGATION_RETRY:" + last_error, flush=True)
                        if attempt < 5:
                            continue
                        raise RuntimeError(last_error)
    
                    # Handle the exact age-verification control if it is present.
                    click_age_gate(page)
    
                    # Some pages have an optional "enter the site" overlay.
                    try:
                        entry = page.get_by_role("button", name=re.compile(r"enter the site", re.I)).first
                        if entry.is_visible():
                            entry.click(timeout=2500)
                            page.wait_for_timeout(500)
                    except Exception:
                        pass
    
                    try:
                        page.locator("#kt_player, .fp-player").first.wait_for(state="attached", timeout=15000)
                    except Exception as exc:
                        last_error = f"Player container did not appear: {exc}"
    
                    activate_player(page)
    
                    deadline = time.monotonic() + 15
                    while time.monotonic() < deadline:
                        click_age_gate(page)
                        direct_url = get_player_url(page, captured)
                        if direct_url:
                            try:
                                page.screenshot(path=args.failure_screenshot, full_page=True, animations="disabled", timeout=10000)
                            except Exception:
                                pass
                            print("DIRECT_URL:" + direct_url, flush=True)
                            return
                        page.wait_for_timeout(400)
    
                    last_error = f"Attempt {attempt}/5: player click did not expose a direct MP4 URL. {player_diagnostics(page)}"
                raise RuntimeError(last_error + " Tried refreshing and clicking the player up to five times.")
    
            except Exception:
                try:
                    page.screenshot(path=args.failure_screenshot, full_page=True, animations="disabled", timeout=10000)
                    print("FAIL_SCREENSHOT:" + args.failure_screenshot, file=sys.stderr, flush=True)
                except Exception as screenshot_exc:
                    print("FAIL_SCREENSHOT_ERROR:" + str(screenshot_exc), file=sys.stderr, flush=True)
                raise
        finally:
            browser.close()


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print("CPORN extraction failed: " + str(exc), file=sys.stderr)
        sys.exit(1)
