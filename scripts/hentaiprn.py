import argparse
import json
import sys
import os
import requests
from pathlib import Path
from urllib.parse import unquote
from urllib.parse import quote_plus, urlparse
from playwright.sync_api import sync_playwright

UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
ALLOWED_PAGE_HOSTS = {"hentaiprn.com", "www.hentaiprn.com"}

def valid_page_url(value):
    parsed = urlparse(value)
    return parsed.scheme == "https" and parsed.hostname in ALLOWED_PAGE_HOSTS and parsed.path != "/"

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=("search", "resolve", "download"))
    parser.add_argument("input")
    parser.add_argument("screenshot", nargs="?")
    parser.add_argument("--referer", default="")
    args = parser.parse_args()

    if args.mode == "download":
        parsed = urlparse(args.input)
        if parsed.scheme != "https" or not parsed.hostname or not (parsed.hostname == "hentaiprn.xyz" or parsed.hostname.endswith(".hentaiprn.xyz")) or not parsed.path.lower().endswith(".mp4"):
            raise ValueError("Only direct HTTPS HentaiPRN MP4 URLs are accepted.")
        output_dir = Path(args.screenshot).resolve()
        output_dir.mkdir(parents=True, exist_ok=True)
        filename = Path(unquote(parsed.path)).name or "video.mp4"
        if not filename.lower().endswith(".mp4"):
            filename += ".mp4"
        output_path = output_dir / filename
        headers = {"User-Agent": UA, "Accept": "video/mp4,video/*;q=0.9,*/*;q=0.8"}
        if args.referer:
            headers["Referer"] = args.referer
        with requests.get(args.input, headers=headers, stream=True, timeout=(20, 180)) as response:
            response.raise_for_status()
            content_type = response.headers.get("content-type", "").lower()
            first = True
            with output_path.open("wb") as output:
                for chunk in response.iter_content(chunk_size=1024 * 1024):
                    if not chunk:
                        continue
                    if first:
                        first = False
                        if b"<html" in chunk[:512].lower() or b"<!doctype" in chunk[:512].lower():
                            raise RuntimeError("The server returned a webpage instead of an MP4 file.")
                    output.write(chunk)
        if not output_path.exists() or output_path.stat().st_size < 1024:
            raise RuntimeError("The downloaded MP4 is empty or too small.")
        with output_path.open("rb") as check:
            header = check.read(32)
        if b"ftyp" not in header:
            raise RuntimeError("The response does not appear to be a valid MP4 file.")
        print(json.dumps({"path": str(output_path), "filename": filename, "size": output_path.stat().st_size, "mimetype": "video/mp4"}))
        return

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        context = browser.new_context(user_agent=UA, viewport={"width": 1440, "height": 1100})
        page = context.new_page()
        page.set_default_timeout(25000)
        try:
            if args.mode == "search":
                shot = Path(args.screenshot).resolve()
                shot.parent.mkdir(parents=True, exist_ok=True)
                url = "https://hentaiprn.com/page/1/?s=" + quote_plus(args.input)
                page.goto(url, wait_until="domcontentloaded", timeout=60000)
                page.wait_for_selector(".btp_lt_posts__container .btp_post_card", timeout=35000)
                page.wait_for_timeout(1200)
                container = page.locator(".btp_lt_posts__container").first
                results = container.locator(".btp_post_card").evaluate_all("""cards => cards.map(card => {
                    const titleLink = card.querySelector("a.btp_post_card__title");
                    const imageLink = card.querySelector("a.btp_post_card__img_hover");
                    const image = card.querySelector("img.btp_post_card__img");
                    return {
                        title: (titleLink?.innerText || image?.alt || "").trim(),
                        url: titleLink?.href || imageLink?.href || ""
                    };
                }).filter(item => item.title && item.url)""")
                cleaned, seen = [], set()
                for item in results:
                    parsed = urlparse(item["url"])
                    if parsed.scheme == "https" and parsed.hostname in ALLOWED_PAGE_HOSTS and item["url"] not in seen:
                        seen.add(item["url"])
                        cleaned.append(item)
                container.screenshot(path=str(shot), animations="disabled")
                print(json.dumps({"screenshot": str(shot), "results": cleaned[:20]}, ensure_ascii=False))
            else:
                if not valid_page_url(args.input):
                    raise ValueError("Only HTTPS HentaiPRN video-page URLs are accepted.")
                page.goto(args.input, wait_until="domcontentloaded", timeout=60000)
                page.wait_for_selector("video#example-player source[src]", state="attached", timeout=30000)
                sources = page.locator("video#example-player source[src]").evaluate_all("""nodes => nodes.map(node => ({
                    url: node.src || node.getAttribute("src") || "",
                    quality: node.getAttribute("title") || ""
                }))""")
                for source in sources:
                    parsed = urlparse(source["url"])
                    if parsed.scheme == "https" and parsed.hostname and (parsed.hostname == "hentaiprn.xyz" or parsed.hostname.endswith(".hentaiprn.xyz")) and parsed.path.lower().endswith(".mp4"):
                        print(json.dumps({"url": source["url"], "quality": source["quality"]}))
                        return
                raise RuntimeError("No direct MP4 source was found in video#example-player.")
        finally:
            context.close()
            browser.close()

if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print("HentaiPRN helper failed: " + str(exc), file=sys.stderr)
        sys.exit(1)
