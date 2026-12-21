import argparse
import json
import re
import sys
from urllib.parse import urljoin, urlparse
from playwright.sync_api import sync_playwright

UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
GRAB_URL = "https://grabnwatch.com/cartoonporn.com"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("video_url")
    parser.add_argument("--quality", default="")
    args = parser.parse_args()
    parsed = urlparse(args.video_url)
    if parsed.scheme != "https" or parsed.hostname not in {"www.cartoonporn.com", "cartoonporn.com"}:
        raise ValueError("Only HTTPS CartoonPorn video URLs are supported.")

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        context = browser.new_context(user_agent=UA, viewport={"width": 1365, "height": 950})
        page = context.new_page()
        page.set_default_timeout(30000)
        try:
            page.goto(GRAB_URL, wait_until="domcontentloaded", timeout=60000)
            field = page.locator("#video_url")
            field.wait_for(state="visible")
            field.fill(args.video_url)
            page.locator("#submitBtn").click()
            page.locator(".download-control-group .media-quality-control").first.wait_for(state="visible", timeout=90000)

            controls = page.locator(".download-control-group .media-quality-control")
            qualities = controls.evaluate_all("""nodes => nodes.map((node, index) => ({
                label: (node.getAttribute('aria-label') || node.querySelector('.media-quality-label')?.innerText || '').replace(/\\s+options$/i, '').trim(),
                index
            })).filter(x => x.label)""")
            if not args.quality:
                print(json.dumps({"qualities": qualities}, ensure_ascii=False))
                return

            selected = next((q for q in qualities if q["label"].lower() == args.quality.lower()), None)
            if not selected:
                raise RuntimeError("Requested quality is no longer available.")
            control = controls.nth(selected["index"])
            button = control.locator("button.media-quality-action")
            button.click()
            target = button.get_attribute("data-bs-target")
            if target:
                code = page.locator(target).locator("code").first
            else:
                code = control.locator("code").first
            code.wait_for(state="visible", timeout=15000)
            command = code.inner_text()
            urls = re.findall(r"""https?://[^\\s"'<>]+""", command)
            if not urls:
                raise RuntimeError("GrabnWatch did not expose a media URL in its manual download command.")
            media_url = urls[-1].replace("&amp;", "&")
            media = urlparse(media_url)
            if media.scheme != "https" or not media.hostname:
                raise RuntimeError("GrabnWatch returned an invalid media URL.")
            print("DIRECT_URL:" + media_url)
        finally:
            context.close()
            browser.close()


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print("GrabnWatch extraction failed: " + str(exc), file=sys.stderr)
        sys.exit(1)
