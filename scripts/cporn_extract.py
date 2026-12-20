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

            # CartoonPorn uses a Flowplayer/KVS player. Clicking the player shell
            # is unreliable; activate its actual Play control instead.
            play_button = page.locator("#kt_player .fp-play")
            try:
                play_button.wait_for(state="visible", timeout=15000)
                play_button.click(timeout=10000)
            except Exception:
                try:
                    player.click(timeout=10000, position={"x": 100, "y": 100})
                except Exception:
                    player.evaluate("(element) => element.click()")

            # The player creates video.fp-engine inside .fp-player after playback
            # starts. Its parent may be visibility:hidden, so wait for attachment,
            # not visibility.
            page.wait_for_function("""() => {
                const root = document.querySelector('#kt_player');
                if (!root) return false;
                const video = root.querySelector('video.fp-engine, video');
                const source = video?.getAttribute('src')
                    || video?.currentSrc
                    || video?.querySelector('source[src]')?.getAttribute('src');
                return !!source;
            }""", timeout=60000)

            source = page.locator("#kt_player video.fp-engine, #kt_player video").first.evaluate("""video =>
                video.getAttribute('src')
                || video.currentSrc
                || video.querySelector('source[src]')?.getAttribute('src')
                || ''
            """)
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
