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
MAX_ATTEMPTS = 5


def extract_once(browser, video_url, quality, screenshot_path):
    context = browser.new_context(
        user_agent=UA,
        viewport={"width": 1365, "height": 950}
    )
    page = context.new_page()
    page.set_default_timeout(30000)

    # Block known ad hosts without inspecting request.frame: some Chromium
    # navigation requests arrive before Playwright has created their frame.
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
            # A redirect or closing page can invalidate a route while it is
            # being handled. Do not let that race abort the whole extraction.
            pass

    context.route("**/*", guard_request)

    def close_popup(popup):
        try:
            popup.close()
        except Exception:
            pass

    page.on("popup", close_popup)
    try:
        # Every attempt starts from the GrabnWatch form and resubmits the same URL.
        page.goto(GRAB_URL, wait_until="domcontentloaded", timeout=30000)
        field = page.locator("#video_url")
        field.wait_for(state="visible", timeout=12000)
        field.fill(video_url)
        page.locator("#submitBtn").click()
        page.locator(".download-control-group .media-quality-control").first.wait_for(
            state="visible", timeout=25000
        )

        controls = page.locator(".download-control-group .media-quality-control")
        qualities = controls.evaluate_all("""nodes => nodes.map((node, index) => ({
            label: (node.getAttribute('aria-label') || node.querySelector('.media-quality-label')?.innerText || '').replace(/\\s+options$/i, '').trim(),
            index
        })).filter(x => x.label)""")
        if not qualities:
            raise RuntimeError("GrabnWatch loaded but returned no quality options.")

        if not quality:
            try:
                page.screenshot(path=screenshot_path, full_page=True, timeout=10000)
            except Exception:
                pass
            return {"qualities": qualities}

        selected = next((q for q in qualities if q["label"].lower() == quality.lower()), None)
        if not selected:
            raise RuntimeError("Requested quality is no longer available.")
        control = controls.nth(selected["index"])
        button = control.locator("button.media-quality-action")
        button.click()
        target = button.get_attribute("data-bs-target")
        code = page.locator(target).locator("code").first if target else control.locator("code").first
        code.wait_for(state="visible", timeout=20000)
        command = code.inner_text()
        urls = re.findall(r"""https?://[^\s"'<>]+""", command)
        if not urls:
            raise RuntimeError("GrabnWatch did not expose a media URL in its manual download command.")
        media_url = urls[-1].replace("&amp;", "&")
        media = urlparse(media_url)
        if media.scheme != "https" or not media.hostname:
            raise RuntimeError("GrabnWatch returned an invalid media URL.")
        try:
            page.screenshot(path=screenshot_path, full_page=True, timeout=10000)
        except Exception:
            pass
        return {"direct_url": media_url}
    except Exception:
        # Preserve the last visible GrabnWatch state before the failed attempt closes.
        try:
            page.screenshot(path=screenshot_path, full_page=True, timeout=10000)
        except Exception:
            pass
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
    args = parser.parse_args()
    screenshot_path = args.screenshot or os.path.abspath("cporn-grabnwatch-last.png")
    parsed = urlparse(args.video_url)
    if parsed.scheme != "https" or parsed.hostname not in {"www.cartoonporn.com", "cartoonporn.com"}:
        raise ValueError("Only HTTPS CartoonPorn video URLs are supported.")

    last_error = None
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        try:
            for attempt in range(1, MAX_ATTEMPTS + 1):
                print('CPORN_GRAB_PROGRESS:Attempt ' + str(attempt) + '/' + str(MAX_ATTEMPTS) + ': opening GrabnWatch and submitting URL', file=sys.stderr, flush=True)
                try:
                    result = extract_once(browser, args.video_url, args.quality, screenshot_path)
                    if args.quality:
                        print("DIRECT_URL:" + result["direct_url"])
                    else:
                        print(json.dumps(result, ensure_ascii=False))
                    return
                except Exception as exc:
                    last_error = exc
                    if attempt < MAX_ATTEMPTS:
                        print(
                            f"GrabnWatch attempt {attempt}/{MAX_ATTEMPTS} failed; "
                            "reopening GrabnWatch and resubmitting the video URL.",
                            file=sys.stderr
                        )
                        time.sleep(min(attempt * 2, 8))
        finally:
            browser.close()

    raise RuntimeError(
        f"GrabnWatch failed after {MAX_ATTEMPTS} attempts. Last error: {last_error}"
    )


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print("GrabnWatch extraction failed: " + str(exc), file=sys.stderr)
        sys.exit(1)
