#!/usr/bin/env python3
"""
AllPornComic whole-comic downloader.

Usage:
  python allporncomic_downloader.py "https://allporncomic.com/porncomic/comic-slug/"

Downloads every chapter linked from the comic page and creates one .zip archive.
Only use for content you are allowed to download.
"""
from __future__ import annotations
import argparse
import concurrent.futures
import json
import re
import sys
import time
import zipfile
from pathlib import Path
from urllib.parse import urljoin, urlparse
import requests
from bs4 import BeautifulSoup

BASE_HOST = "allporncomic.com"
CHAPTER_SELECTORS = (
    "li.wp-manga-chapter a",
    ".wp-manga-chapter > a",
    ".chapter-name a",
    ".listing-chapters_wrap a",
)
IMAGE_SELECTORS = (
    ".reading-content img",
    ".wp-manga-chapter-img",
    ".page-break img",
    ".chapter-content img",
)

SESSION = requests.Session()
SESSION.headers.update({
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/126.0.0.0 Safari/537.36"
    ),
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
})


def get(url: str, *, stream: bool = False) -> requests.Response:
    response = SESSION.get(url, timeout=45, stream=stream)
    response.raise_for_status()
    return response


def clean_name(value: str, fallback: str = "Comic") -> str:
    value = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "", value)
    value = re.sub(r"\s+", " ", value).strip(" .-_")
    return value[:100] or fallback


def validate_url(url: str) -> str:
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not (
        parsed.hostname == BASE_HOST or (parsed.hostname or "").endswith("." + BASE_HOST)
    ):
        raise ValueError("Please provide a URL from allporncomic.com.")
    return url


def parse_chapters(html: str, page_url: str) -> list[tuple[str, str]]:
    soup = BeautifulSoup(html, "html.parser")
    found: dict[str, str] = {}
    for selector in CHAPTER_SELECTORS:
        for anchor in soup.select(selector):
            href = anchor.get("href")
            if not href:
                continue
            chapter_url = urljoin(page_url, href).split("#", 1)[0]
            parsed = urlparse(chapter_url)
            if parsed.hostname and (
                parsed.hostname == BASE_HOST or parsed.hostname.endswith("." + BASE_HOST)
            ):
                label = anchor.get_text(" ", strip=True) or parsed.path.rstrip("/").split("/")[-1]
                found[chapter_url] = label
    # Madara usually lists newest first; reverse so the archive reads oldest to newest.
    return list(reversed(list(found.items())))


def parse_madara_images(html: str) -> list[str]:
    """Read Madara's chapter_images JavaScript array, including single-quoted arrays."""
    match = re.search(r"\bchapter_images\s*=\s*(\[[\s\S]*?\])\s*;", html)
    if not match:
        match = re.search(r"\bchapter_images\s*=\s*(\[[\s\S]*?\])", html)
    if not match:
        return []
    raw = match.group(1).strip()
    try:
        values = json.loads(raw)
    except json.JSONDecodeError:
        values = re.findall(r"""['"]((?:https?:)?//[^'"]+|/[^'"]+)['"]""", raw)
    return [
        url.strip().replace("\\/", "/").replace("\\\\", "")
        for url in values if isinstance(url, str) and url.strip()
    ]


def parse_reader_images(html: str, chapter_url: str) -> list[str]:
    soup = BeautifulSoup(html, "html.parser")
    images: list[str] = []
    for selector in IMAGE_SELECTORS:
        for img in soup.select(selector):
            src = (
                img.get("data-src") or img.get("data-lazy-src")
                or img.get("data-original") or img.get("src")
            )
            if src and not src.startswith("data:"):
                images.append(urljoin(chapter_url, src.strip()))
        if images:
            break
    if not images:
        for value in re.findall(
            r"""https?://[^"'\\\s<>]+?\.(?:jpe?g|png|webp|gif)(?:\?[^"'\\\s<>]*)?""",
            html, re.I
        ):
            if "/wp-content/uploads/" in value:
                images.append(value.replace("&amp;", "&"))
    return list(dict.fromkeys(images))


def get_chapter_images(chapter_url: str) -> tuple[str, list[str]]:
    response = get(chapter_url)
    html = response.text
    soup = BeautifulSoup(html, "html.parser")
    title_node = soup.select_one("h1.post-title, h1.entry-title, .post-title, .entry-title")
    title = clean_name(
        title_node.get_text(" ", strip=True) if title_node else
        urlparse(chapter_url).path.rstrip("/").split("/")[-1],
        "Chapter"
    )
    images = parse_madara_images(html)
    if not images:
        images = parse_reader_images(html, chapter_url)
    images = [urljoin(chapter_url, image) for image in images]
    images = [
        u for u in images
        if re.search(r"\.(?:jpe?g|png|webp|gif)(?:[?#]|$)", u, re.I)
    ]
    return title, list(dict.fromkeys(images))


def download_one(item: tuple[int, str, Path]) -> tuple[int, bool, str]:
    index, url, destination = item
    try:
        response = get(url, stream=True)
        content_type = response.headers.get("content-type", "").lower()
        suffix = Path(urlparse(url).path).suffix.lower()
        if suffix not in (".jpg", ".jpeg", ".png", ".webp", ".gif"):
            suffix = ".jpg" if "jpeg" in content_type or "image" in content_type else ".img"
        target = destination / f"{index:03d}{suffix}"
        with target.open("wb") as output:
            for chunk in response.iter_content(1024 * 128):
                if chunk:
                    output.write(chunk)
        if target.stat().st_size == 0:
            target.unlink(missing_ok=True)
            return index, False, "empty response"
        return index, True, target.name
    except Exception as exc:
        return index, False, str(exc)


def main() -> int:
    parser = argparse.ArgumentParser(description="Download every chapter from an AllPornComic comic URL.")
    parser.add_argument("url", help="A comic page URL, e.g. https://allporncomic.com/porncomic/comic-slug/")
    parser.add_argument("-o", "--output", default="downloads", help="Output directory (default: downloads)")
    parser.add_argument("-w", "--workers", type=int, default=3, help="Parallel image downloads (default: 3)")
    args = parser.parse_args()

    try:
        comic_url = validate_url(args.url)
        print(f"[1/4] Fetching comic page: {comic_url}")
        comic_response = get(comic_url)
        comic_soup = BeautifulSoup(comic_response.text, "html.parser")
        title_node = comic_soup.select_one("h1.post-title, h1.entry-title, h1")
        comic_title = clean_name(
            title_node.get_text(" ", strip=True) if title_node else
            urlparse(comic_url).path.rstrip("/").split("/")[-1]
        )
        chapters = parse_chapters(comic_response.text, comic_url)
        if not chapters:
            raise RuntimeError(
                "No chapter links found. The page may use a different layout, require JavaScript, "
                "or block automated requests."
            )

        print(f"[2/4] Found {len(chapters)} chapter(s) for: {comic_title}")
        output_root = Path(args.output).expanduser().resolve()
        output_root.mkdir(parents=True, exist_ok=True)
        work_dir = output_root / (comic_title + "_files")
        work_dir.mkdir(parents=True, exist_ok=True)
        failures: list[str] = []
        total_images = 0

        for chapter_number, (chapter_url, chapter_label) in enumerate(chapters, start=1):
            print(f"\n[3/4] Chapter {chapter_number}/{len(chapters)}: {chapter_label}")
            try:
                chapter_title, image_urls = get_chapter_images(chapter_url)
                if not image_urls:
                    failures.append(f"{chapter_url} — no page images found")
                    print("  ! No images detected; skipping this chapter")
                    continue
                folder_name = f"{chapter_number:03d}_{clean_name(chapter_title, 'Chapter')}"
                chapter_dir = work_dir / folder_name
                chapter_dir.mkdir(parents=True, exist_ok=True)
                jobs = [(i, image_url, chapter_dir) for i, image_url in enumerate(image_urls, start=1)]
                with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, min(args.workers, 8))) as pool:
                    results = list(pool.map(download_one, jobs))
                ok = sum(1 for _, success, _ in results if success)
                total_images += ok
                for i, success, detail in results:
                    if not success:
                        failures.append(f"{chapter_title} image {i}: {detail}")
                print(f"  Downloaded {ok}/{len(image_urls)} page(s)")
                time.sleep(0.3)
            except Exception as exc:
                failures.append(f"{chapter_url} — {exc}")
                print(f"  ! Chapter failed: {exc}")

        if total_images == 0:
            raise RuntimeError("No images were downloaded. The site may be blocking requests or its reader format changed.")

        archive_path = output_root / f"{comic_title}.zip"
        print(f"\n[4/4] Creating archive: {archive_path}")
        with zipfile.ZipFile(archive_path, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            for file_path in sorted(work_dir.rglob("*")):
                if file_path.is_file():
                    archive.write(file_path, file_path.relative_to(work_dir).as_posix())

        print(f"\nDONE: {total_images} image(s) downloaded across {len(chapters)} chapter link(s).")
        print(f"ZIP: {archive_path}")
        if failures:
            print(f"\nWARNING: {len(failures)} issue(s):")
            for failure in failures[:30]:
                print(" - " + failure)
            if len(failures) > 30:
                print(f" - ... and {len(failures) - 30} more")
        return 0

    except Exception as exc:
        print(f"\nERROR: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
