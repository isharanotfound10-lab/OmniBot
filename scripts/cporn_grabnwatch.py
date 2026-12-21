import argparse
import json
import re
import sys
import time
import os
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright

UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
GRAB_URL = "https://grabnwatch.com/cartoonporn.com"
TAB_COUNT = 5


def setup_tab(context, video_url, index, screenshot_path):
    page = context.new_page()
    page.set_default_timeout(30000)

    def guard_request(route):
        host = (urlparse(route.request.url).hostname or "").lower()
        blocked = any(term in host for term in (
            "livejasmin.com", "doubleclick.net", "googlesyndication.com",
            "popads.net", "propellerads.com"
        ))
        try:
            if blocked:
                route.abort()
            else:
                route.continue_()
        except Exception:
            pass

    def close_popup(popup):
        try:
            popup.close()
        except Exception:
            pass

    page.on("popup", close_popup)
    page.goto(GRAB_URL, wait_until="domcontentloaded", timeout=30000)
    field = page.locator("#video_url")
    field.wait_for(state="visible", timeout=12000)
    field.fill(video_url)
    page.locator("#submitBtn").click()
    return page


def visible_qualities(page):
    controls = page.locator(".download-control-group .media-quality-control")
    if not controls.count():
        return []
    return controls.evaluate_all("""nodes => nodes.map((node, index) => ({
        label: (node.getAttribute('aria-label') || node.querySelector('.media-quality-label')?.innerText || '').replace(/\\s+options$/i, '').trim(),
        index
    })).filter(x => x.label)""")


def capture(page, screenshot_path):
    try:
        page.screenshot(path=screenshot_path, full_page=True, timeout=10000)
    except Exception:
        pass


def interactive(browser, video_url, quality, screenshot_path):
    context = browser.new_context(user_agent=UA, viewport={"width": 1365, "height": 950})
    pages = []
    last_error = None
    def guard_request(route):
        host = (urlparse(route.request.url).hostname or "").lower()
        blocked = any(term in host for term in (
            "livejasmin.com", "doubleclick.net", "googlesyndication.com",
            "popads.net", "propellerads.com"
        ))
        try:
            if blocked:
                route.abort()
            else:
                route.continue_()
        except Exception:
            pass

    context.route("**/*", guard_request)
    try:
        # Open and submit in five independent tabs. Each remains alive while the
        # user chooses a quality, avoiding a second GrabnWatch submission.
        for index in range(TAB_COUNT):
            try:
                pages.append(setup_tab(context, video_url, index, screenshot_path))
                print(f"CPORN_GRAB_PROGRESS:Submitted URL in tab {index + 1}/{TAB_COUNT}", file=sys.stderr, flush=True)
            except Exception as exc:
                last_error = exc

        if not pages:
            raise RuntimeError(f"Could not open any GrabnWatch tabs: {last_error}")

        deadline = time.monotonic() + 45
        ready = []
        quality_map = []
        while time.monotonic() < deadline:
            for page in pages:
                if page in [item[0] for item in ready]:
                    continue
                try:
                    qualities = visible_qualities(page)
                    if qualities:
                        ready.append((page, qualities))
                        for item in qualities:
                            if item["label"].lower() not in [q["label"].lower() for q in quality_map]:
                                quality_map.append(item)
                except Exception as exc:
                    last_error = exc
            if ready:
                break
            time.sleep(0.5)

        if not ready:
            capture(pages[-1], screenshot_path)
            raise RuntimeError(f"No GrabnWatch tab produced quality options. Last error: {last_error}")

        capture(ready[0][0], screenshot_path)
        print("QUALITIES:" + json.dumps(quality_map, ensure_ascii=False), flush=True)

        chosen = quality.strip() if quality else sys.stdin.readline().strip()
        if not chosen:
            raise RuntimeError("Quality selection was not received.")
        errors = []
        for page, qualities in ready:
            selected = next((q for q in qualities if q["label"].lower() == chosen.lower()), None)
            if not selected:
                continue
            try:
                controls = page.locator(".download-control-group .media-quality-control")
                control = controls.nth(selected["index"])
                button = control.locator("button.media-quality-action")
                button.click()
                target = button.get_attribute("data-bs-target")
                code = page.locator(target).locator("code").first if target else control.locator("code").first
                code.wait_for(state="visible", timeout=20000)
                command = code.inner_text()
                urls = re.findall(r"""https?://[^\\s"'<>]+""", command)
                if not urls:
                    raise RuntimeError("No media URL found in the manual download command.")
                media_url = urls[-1].replace("&amp;", "&")
                media = urlparse(media_url)
                if media.scheme != "https" or not media.hostname:
                    raise RuntimeError("GrabnWatch returned an invalid media URL.")
                capture(page, screenshot_path)
                print("DIRECT_URL:" + media_url, flush=True)
                return
            except Exception as exc:
                errors.append(str(exc))
                capture(page, screenshot_path)
        raise RuntimeError("Could not select the requested quality in any ready tab: " + "; ".join(errors))
    except Exception:
        if pages:
            capture(pages[-1], screenshot_path)
        raise
    finally:
        try:
            context.close()
        except Exception:
            pass


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("video_url")
    parser.add_argument("--quality", default="")
    parser.add_argument("--screenshot", default="")
    parser.add_argument("--interactive", action="store_true")
    args = parser.parse_args()
    parsed = urlparse(args.video_url)
    if parsed.scheme != "https" or parsed.hostname not in {"www.cartoonporn.com", "cartoonporn.com"}:
        raise ValueError("Only HTTPS CartoonPorn video URLs are supported.")
    screenshot_path = args.screenshot or os.path.abspath("cporn-grabnwatch-last.png")

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        try:
            if args.interactive:
                interactive(browser, args.video_url, args.quality, screenshot_path)
            else:
                interactive(browser, args.video_url, args.quality, screenshot_path)
        finally:
            browser.close()


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print("GrabnWatch extraction failed: " + str(exc), file=sys.stderr, flush=True)
        sys.exit(1)
