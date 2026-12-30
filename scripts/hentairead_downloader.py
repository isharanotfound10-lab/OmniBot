#!/usr/bin/env python3
"""Download every chapter from a HentaiRead series into one ZIP archive."""
from __future__ import annotations

import concurrent.futures
import re
import sys
import time
import zipfile
from pathlib import Path
from urllib.parse import urljoin, urlparse

import requests
from bs4 import BeautifulSoup

HOST = "hentairead.com"
IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif"}
SESSION = requests.Session()
SESSION.headers.update({
    "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Accept": "text/html,application/xhtml+xml,image/avif,image/webp,*/*;q=0.8",
})


def clean(value: str) -> str:
    value = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "", str(value))
    return re.sub(r"\s+", " ", value).strip(" .-_")[:100] or "HentaiRead"


def validate(url: str) -> str:
    parsed = urlparse(url)
    host = (parsed.hostname or "").lower()
    if parsed.scheme not in ("http", "https") or host not in (HOST, "www." + HOST):
        raise ValueError("Only hentairead.com series/chapter links are supported.")
    return url


def request(url: str, *, stream: bool = False, referer: str | None = None):
    headers = {"Referer": referer} if referer else None
    last_error = None
    for attempt in range(4):
        try:
            response = SESSION.get(url, headers=headers, timeout=(20, 60), stream=stream)
            response.raise_for_status()
            return response
        except requests.RequestException as exc:
            last_error = exc
            if attempt < 3:
                time.sleep(1.5 * (attempt + 1))
    raise RuntimeError(f"Request failed after 4 attempts: {url} ({last_error})")


def image_url(src: str, chapter_url: str) -> str | None:
    src = (src or "").strip()
    if not src or src.startswith(("data:", "blob:", "javascript:")):
        return None
    src = src.replace("\\/", "/")
    src = src.replace("hencover.xyz", "henread.xyz")
    src = src.replace("/preview/", "/")
    url = urljoin(chapter_url, src)
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        return None
    if Path(parsed.path).suffix.lower() not in IMAGE_EXTS:
        return None
    return url


def extract_chapters(html: str, series_url: str) -> list[tuple[str, str]]:
    soup = BeautifulSoup(html, "html.parser")
    selectors = (
        "#chapter-list a", ".chapter-list a", "#chapters-list a",
        ".chapters-list a", "#chapter-list-content a",
        ".manga-chapters a", ".chapter-listing a",
        'li[id^="chapter-"] a', 'a[href*="/chapter/"]',
        'a[href*="/chapters/"]', 'a[href*="/read/"]',
    )
    found: dict[str, str] = {}
    base = urlparse(series_url)
    for selector in selectors:
        for anchor in soup.select(selector):
            href = anchor.get("href")
            if not href:
                continue
            url = urljoin(series_url, href.strip())
            parsed = urlparse(url)
            if parsed.scheme not in ("http", "https") or parsed.hostname not in (HOST, "www." + HOST):
                continue
            if parsed.path.rstrip("/") == base.path.rstrip("/"):
                continue
            if parsed.path.rstrip("/") in ("", "/"):
                continue
            label = anchor.get_text(" ", strip=True) or anchor.get("title") or parsed.path.rstrip("/").split("/")[-1]
            found[url.split("#", 1)[0]] = clean(label)
        if found:
            break

    # Some themes expose chapter links inside buttons or data attributes.
    if not found:
        for node in soup.select("[data-chapter-url], [data-url]"):
            href = node.get("data-chapter-url") or node.get("data-url")
            if href:
                url = urljoin(series_url, href)
                parsed = urlparse(url)
                if parsed.hostname in (HOST, "www." + HOST) and parsed.path.rstrip("/") != base.path.rstrip("/"):
                    found[url] = clean(node.get_text(" ", strip=True) or parsed.path.rstrip("/").split("/")[-1])

    items = list(found.items())
    if not items:
        raise RuntimeError("No chapter links found on this page. The series URL or site layout may have changed.")
    # Chapter lists are usually newest-first. Keep their site order, but reverse
    # when numeric labels clearly show oldest-first is needed.
    def number(item):
        match = re.search(r"(?:chapter|ch\.?|#)\s*(\d+(?:\.\d+)?)", item[1], re.I)
        return float(match.group(1)) if match else None
    nums = [number(item) for item in items]
    if len(nums) > 1 and all(n is not None for n in nums):
        if nums[0] > nums[-1]:
            items.reverse()
    return items


def extract_images(html: str, chapter_url: str) -> list[str]:
    soup = BeautifulSoup(html, "html.parser")
    images = []
    for img in soup.select(".chapter-image-item img, #chapter-images img, .chapter-content img, .reader img, #reader img"):
        src = (
            img.get("data-src") or img.get("data-lazy-src") or
            img.get("data-original") or img.get("data-url") or img.get("src")
        )
        url = image_url(src, chapter_url)
        if url:
            images.append(url)
    # Some pages use background-image instead of img elements.
    if not images:
        for node in soup.select(".chapter-image-item [style], .chapter-image-item a[href]"):
            style = node.get("style", "")
            match = re.search(r"url\(['\"]?(.*?)['\"]?\)", style, re.I)
            candidate = match.group(1) if match else node.get("href")
            url = image_url(candidate, chapter_url)
            if url:
                images.append(url)
    return list(dict.fromkeys(images))


def download_image(job):
    index, url, folder, chapter_url = job
    target = None
    try:
        response = request(url, stream=True, referer=chapter_url)
        content_type = response.headers.get("content-type", "").split(";", 1)[0].lower()
        suffix = Path(urlparse(url).path).suffix.lower()
        if suffix not in IMAGE_EXTS:
            suffix = {
                "image/jpeg": ".jpg", "image/png": ".png",
                "image/webp": ".webp", "image/gif": ".gif",
                "image/avif": ".avif",
            }.get(content_type, ".img")
        if not content_type.startswith("image/") and suffix == ".img":
            return index, False, "server did not return an image"
        target = folder / f"{index:04d}{suffix}"
        with target.open("wb") as output:
            for chunk in response.iter_content(128 * 1024):
                if chunk:
                    output.write(chunk)
        if not target.exists() or target.stat().st_size == 0:
            target.unlink(missing_ok=True)
            return index, False, "empty image response"
        return index, True, target.name
    except Exception as exc:
        if target:
            target.unlink(missing_ok=True)
        return index, False, str(exc)


def main():
    if len(sys.argv) < 3:
        raise SystemExit("Usage: hentairead_downloader.py SERIES_URL OUTPUT_DIR")
    series_url = validate(sys.argv[1])
    root = Path(sys.argv[2]).resolve()
    root.mkdir(parents=True, exist_ok=True)

    print("Fetching HentaiRead series page...", flush=True)
    response = request(series_url)
    series_url = response.url
    soup = BeautifulSoup(response.text, "html.parser")
    title_node = soup.select_one("h1, .manga-title, .entry-title")
    title = clean(title_node.get_text(" ", strip=True) if title_node else Path(urlparse(series_url).path).name)
    chapters = extract_chapters(response.text, series_url)
    print(f"SERIES: {title}", flush=True)
    print(f"CHAPTERS: {len(chapters)}", flush=True)

    work = root / (title + "_chapters")
    work.mkdir(parents=True, exist_ok=True)
    total_images = 0
    failed_chapters = []
    failed_images = []

    for chapter_index, (chapter_url, chapter_label) in enumerate(chapters, 1):
        print(f"CHAPTER {chapter_index}/{len(chapters)}: {chapter_label}", flush=True)
        try:
            page = request(chapter_url)
            images = extract_images(page.text, page.url)
            if not images:
                failed_chapters.append(f"{chapter_label}: no chapter images found")
                print("  Downloaded 0/0 images", flush=True)
                continue
            folder = work / f"{chapter_index:03d}_{clean(chapter_label)}"
            folder.mkdir(parents=True, exist_ok=True)
            jobs = [(i, url, folder, page.url) for i, url in enumerate(images, 1)]
            with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
                results = list(pool.map(download_image, jobs))
            succeeded = sum(1 for _, ok, _ in results if ok)
            total_images += succeeded
            failed_images.extend(
                f"{chapter_label} image {index}: {detail}"
                for index, ok, detail in results if not ok
            )
            print(f"  Downloaded {succeeded}/{len(images)} images", flush=True)
        except Exception as exc:
            failed_chapters.append(f"{chapter_label}: {exc}")
            print("  Chapter failed: " + str(exc)[:240], flush=True)
        time.sleep(0.4)

    if not total_images:
        raise RuntimeError("No chapter images were downloaded; check whether the series link is valid or the site changed.")

    archive = root / (title + ".zip")
    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as output:
        for file in sorted(work.rglob("*")):
            if file.is_file():
                output.write(file, file.relative_to(work).as_posix())

    print(f"DONE: {total_images} image(s) across {len(chapters)} chapter(s).", flush=True)
    print(f"ZIP: {archive}", flush=True)
    if failed_chapters or failed_images:
        print(f"WARNING: {len(failed_chapters)} chapter(s), {len(failed_images)} image(s) failed.", flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print("ERROR: " + str(error), file=sys.stderr, flush=True)
        raise SystemExit(1)
