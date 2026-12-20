import argparse
import re
import sys
from urllib.parse import urlparse, urljoin
from playwright.sync_api import sync_playwright

UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
ALLOWED_PAGE_HOSTS = {"www.cartoonporn.com", "cartoonporn.com"}


def is_media_url(value):
    if not value:
        return False
    parsed = urlparse(value)
    path = parsed.path.lower()
    return (
        parsed.scheme in ("https", "http")
        and parsed.hostname in ALLOWED_PAGE_HOSTS
        and ("/get_file/" in path or path.endswith((".mp4", ".m3u8", ".webm")))
    )


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("url")
    args = parser.parse_args()
    parsed = urlparse(args.url)
    if parsed.scheme != "https" or parsed.hostname not in ALLOWED_PAGE_HOSTS or parsed.path == "/":
        raise ValueError("Only HTTPS CartoonPorn video-page URLs are supported.")

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        context = browser.new_context(
            user_agent=UA,
            viewport={"width": 1365, "height": 950},
            ignore_https_errors=True,
        )
        page = context.new_page()
        page.set_default_timeout(20000)
        requested_media = []

        # Close ad popups immediately and prevent the main tab from being
        # redirected away from CartoonPorn. Ordinary third-party page assets
        # are left alone so the player can still load.
        page.on("popup", lambda popup: popup.close())

        def guard_navigation(route):
            request = route.request
            if request.is_navigation_request() and request.frame == page.main_frame:
                host = urlparse(request.url).hostname
                if host not in ALLOWED_PAGE_HOSTS:
                    route.abort()
                    return
            route.continue_()

        page.route("**/*", guard_navigation)

        def remember_request(request):
            if is_media_url(request.url) and request.url not in requested_media:
                requested_media.append(request.url)

        page.on("request", remember_request)
        page.on("response", lambda response: remember_request(response.request))

        try:
            page.goto(args.url, wait_until="domcontentloaded", timeout=60000)

            # Some pages show a non-age-gate welcome overlay with this exact
            # entry label. Click only that named button when it is visible.
            entry_button = page.get_by_role(
                "button",
                name=re.compile(r"enter the site", re.I),
            )
            try:
                entry_button.first.wait_for(state="visible", timeout=5000)
                entry_button.first.click(timeout=5000)
                page.wait_for_timeout(1000)
            except Exception:
                # The entry overlay is optional; continue if it is absent.
                pass

            player = page.locator("#kt_player")
            player.wait_for(state="attached", timeout=45000)

            # KVS/Flowplayer can create its video element only after a real
            # user gesture. Try the actual control, player surface and keyboard.
            play = page.locator("#kt_player .fp-play")
            try:
                if play.count():
                    play.first.click(force=True, timeout=5000)
            except Exception:
                pass

            try:
                box = player.bounding_box()
                if box:
                    page.mouse.click(box["x"] + box["width"] / 2,
                                     box["y"] + box["height"] / 2)
            except Exception:
                pass

            try:
                page.keyboard.press("Space")
            except Exception:
                pass

            direct_url = ""
            for attempt in range(60):
                # Read sources from the player, including attributes assigned
                # after the video node is inserted, and from browser resource logs.
                try:
                    source = page.locator("#kt_player").evaluate("""root => {
                        const video = root.querySelector('video.fp-engine, video');
                        return video?.getAttribute('src')
                            || video?.currentSrc
                            || video?.querySelector('source[src]')?.getAttribute('src')
                            || '';
                    }""")
                    if source:
                        candidate = urljoin(page.url, source)
                        if is_media_url(candidate):
                            direct_url = candidate
                            break

                    resources = page.evaluate("performance.getEntriesByType('resource').map(x => x.name)")
                    candidate = next((u for u in reversed(resources) if is_media_url(u)), "")
                    if candidate:
                        direct_url = candidate
                        break
                except Exception:
                    pass

                candidate = next((u for u in reversed(requested_media)), "")
                if candidate:
                    direct_url = candidate
                    break

                # Some KVS themes ignore the first click while the poster/player
                # is initializing; repeat a genuine click on the play surface.
                if attempt in (5, 15, 30):
                    try:
                        if play.count():
                            play.first.click(force=True, timeout=3000)
                        else:
                            box = player.bounding_box()
                            if box:
                                page.mouse.click(box["x"] + box["width"] / 2,
                                                 box["y"] + box["height"] / 2)
                    except Exception:
                        pass
                page.wait_for_timeout(1000)

            if not direct_url:
                diagnostics = page.locator("#kt_player").evaluate("""root => ({
                    classes: root.className,
                    videoCount: root.querySelectorAll('video').length,
                    playerText: (root.innerText || '').slice(0, 180)
                })""")
                raise RuntimeError(
                    "No video URL appeared after repeated player activation. "
                    f"Player diagnostics: {diagnostics}; media requests captured: {len(requested_media)}"
                )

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
