import argparse
import sys
from urllib.parse import urlparse, urljoin
from playwright.sync_api import sync_playwright

UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
ALLOWED_PAGE_HOSTS = {"www.cartoonporn.com", "cartoonporn.com"}

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("url")
    args = parser.parse_args()
    parsed = urlparse(args.url)
    if parsed.scheme != "https" or parsed.hostname not in ALLOWED_PAGE_HOSTS or parsed.path == "/":
        raise ValueError("Only HTTPS CartoonPorn video-page URLs are supported.")

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        context = browser.new_context(user_agent=UA, viewport={"width": 1365, "height": 950})
        page = context.new_page()
        page.set_default_timeout(25000)
        try:
            page.goto(args.url, wait_until="domcontentloaded", timeout=60000)
            player = page.locator("#kt_player")
            player.wait_for(state="visible", timeout=45000)
            page.wait_for_timeout(500)
            try:
                player.click(timeout=12000)
            except Exception:
                player.evaluate("(element) => element.click()")
            video = page.locator("video.fp-engine[src]")
            video.wait_for(state="attached", timeout=45000)
            page.wait_for_function("""() => {
                const video = document.querySelector('video.fp-engine[src]');
                return !!video && !!video.getAttribute('src');
            }""", timeout=30000)
            source = video.get_attribute("src") or ""
            direct_url = urljoin(page.url, source)
            media = urlparse(direct_url)
            if media.scheme not in ("https", "http") or not media.hostname:
                raise RuntimeError("The player did not expose a valid direct video URL.")
            print("DIRECT_URL:" + direct_url, flush=True)
        finally:
            context.close()
            browser.close()

if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print("CPORN extraction failed: " + str(exc), file=sys.stderr)
        sys.exit(1)
