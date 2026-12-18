#!/usr/bin/env python3
"""Read Eporner's visible download menu and return its MP4 options."""
import argparse
import json
import re
import sys
from urllib.parse import urljoin, urlparse

from playwright.sync_api import sync_playwright

BASE_HOSTS = {"eporner.com", "www.eporner.com"}
USER_AGENT = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "Chrome/131.0.0.0 Safari/537.36"
)


def emit(message):
    print("STATUS:" + message, flush=True)


def validate_page_url(value):
    parsed = urlparse(value)
    if parsed.scheme != "https" or parsed.hostname not in BASE_HOSTS:
        raise ValueError("Only HTTPS Eporner video-page URLs are supported.")
    if parsed.username or parsed.password:
        raise ValueError("Credentials are not allowed in the Eporner URL.")
    return parsed


def safe_title(value):
    value = re.sub(r"\\s*[-|–—:]\\s*(?:ePorner|Eporner).*$", "", value, flags=re.I)
    value = re.sub(r'[<>:"/\\\\|?*\\x00-\\x1f]', " ", value)
    value = re.sub(r"\\s+", " ", value).strip(" .-_")
    return value[:150] or "eporner-video"


def extract_options(page):
    raw = page.evaluate("""() => {
        const root = document.querySelector('.dloaddivcol');
        if (!root) return [];
        return [...root.querySelectorAll('a[href]')].map(anchor => {
            const texts = [];
            let node = anchor;
            for (let depth = 0; depth < 5 && node && node !== root; depth++, node = node.parentElement) {
                const text = (node.innerText || node.textContent || '').trim();
                if (text && !texts.includes(text)) texts.push(text);
            }
            const label = texts
                .filter(text => /(?:\\d{3,4}p|\\bAV1\\b|\\bH\\.?264\\b|\\d+(?:\\.\\d+)?\\s*(?:MB|GB|KB))/i.test(text))
                .sort((a, b) => a.length - b.length)[0] || texts[0] || '';
            return {
                href: anchor.getAttribute('href') || '',
                label: label.replace(/\\s+/g, ' ').trim(),
                anchorText: (anchor.innerText || anchor.textContent || '').trim(),
                title: anchor.getAttribute('title') || ''
            };
        });
    }""")

    results = []
    seen = set()
    for item in raw:
        href = (item.get("href") or "").strip()
        if not href:
            continue
        target = urljoin(page.url, href)
        parsed = urlparse(target)
        if parsed.scheme != "https" or parsed.hostname not in BASE_HOSTS:
            continue
        if target in seen:
            continue

        label = " ".join(filter(None, [
            item.get("label", ""), item.get("anchorText", ""), item.get("title", ""), parsed.path
        ]))
        quality_match = re.search(r"(240|360|480|720|1080)\\s*p?", label, re.I)
        if not quality_match:
            quality_match = re.search(r"/(240|360|480|720|1080)(?:/|$)", parsed.path, re.I)
        if not quality_match:
            continue

        codec_match = re.search(r"\\b(AV1|H\\.?264|x264)\\b", label, re.I)
        codec = "AV1" if codec_match and codec_match.group(1).upper() == "AV1" else "h264"
        size_match = re.search(r"(\\d+(?:\\.\\d+)?\\s*(?:GB|MB|KB))", label, re.I)
        size = re.sub(r"\\s+", " ", size_match.group(1)).upper() if size_match else "Size unknown"

        results.append({
            "url": target,
            "quality": quality_match.group(1) + "p",
            "codec": codec,
            "size": size
        })
        seen.add(target)

    return results


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("url")
    args = parser.parse_args()
    validate_page_url(args.url)

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            headless=True,
            args=["--no-sandbox", "--disable-dev-shm-usage"]
        )
        context = browser.new_context(
            user_agent=USER_AGENT,
            viewport={"width": 1365, "height": 900}
        )
        page = context.new_page()
        page.set_default_timeout(15000)
        try:
            emit("Opening Eporner video page…")
            page.goto(args.url, wait_until="domcontentloaded", timeout=60000)
            page_title = page.evaluate("""() => (
                document.querySelector('meta[property="og:title"]')?.content ||
                document.querySelector('h1')?.innerText ||
                document.title || ''
            ).trim()""")
            title = safe_title(page_title)

            emit("Opening the Eporner download menu…")
            download_control = page.locator(
                'span.uvmspn7[data-menutype="downloaddiv"]'
            ).first
            download_control.wait_for(state="visible", timeout=30000)
            download_control.click(timeout=15000)

            menu = page.locator(".dloaddivcol").first
            menu.wait_for(state="visible", timeout=30000)
            options = extract_options(page)
            if not options:
                raise RuntimeError(
                    "The Eporner download menu opened, but no MP4 quality links were found."
                )

            print("RESULT:" + json.dumps({
                "title": title,
                "options": options
            }, ensure_ascii=False), flush=True)
        finally:
            context.close()
            browser.close()


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print("ERROR:" + str(error), file=sys.stderr, flush=True)
        sys.exit(1)
