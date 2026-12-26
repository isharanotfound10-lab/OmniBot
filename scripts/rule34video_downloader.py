#!/usr/bin/env python3
"""
Rule34Video downloader.

Usage:
  python rule34video_downloader.py URL
  python rule34video_downloader.py URL --list
  python rule34video_downloader.py URL --quality 1080p
  python rule34video_downloader.py URL --quality 1080p --cookies cookies.txt

The script re-fetches the video page each time so expiring download tokens are fresh.
"""
from __future__ import annotations

import argparse
import concurrent.futures
import html
import re
import sys
import tempfile
from pathlib import Path
from urllib.parse import parse_qs, unquote, urljoin, urlparse

import requests
from bs4 import BeautifulSoup

BASE_HOST = "rule34video.com"
PAGE_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/130.0.0.0 Safari/537.36"
    ),
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
}
DOWNLOAD_HEADERS = {
    "User-Agent": PAGE_HEADERS["User-Agent"],
    "Accept": "*/*",
}

def validate_video_url(url: str) -> str:
    parsed = urlparse(url)
    host = (parsed.hostname or "").lower()
    if parsed.scheme not in ("http", "https") or not (
        host == BASE_HOST or host.endswith("." + BASE_HOST)
    ):
        raise ValueError("Please provide a Rule34Video video URL.")
    if not re.search(r"/(?:video|videos)/\d+", parsed.path):
        raise ValueError("URL must point to a Rule34Video video page (/video/ID/).")
    return url

def make_session(cookie_file: str | None) -> requests.Session:
    session = requests.Session()
    session.headers.update(PAGE_HEADERS)
    if cookie_file:
        # Netscape-format cookies exported from your own browser.
        session.cookies = requests.cookies.RequestsCookieJar()
        from http.cookiejar import MozillaCookieJar
        jar = MozillaCookieJar(cookie_file)
        jar.load(ignore_discard=True, ignore_expires=True)
        session.cookies.update(jar)
    return session

def clean_size(value: str) -> str:
    value = re.sub(r"\s+", " ", value).strip()
    return value

def find_options(session: requests.Session, page_url: str) -> list[dict[str, str]]:
    response = session.get(page_url, timeout=30)
    response.raise_for_status()
    soup = BeautifulSoup(response.text, "html.parser")

    found: dict[str, dict[str, str]] = {}
    # Prefer the site's explicit download-entry class. Include the generic
    # download=true fallback because markup/classes may change again.
    anchors = soup.select("a.tag_item_download[href], a[href*='download=true']")
    for anchor in anchors:
        href = anchor.get("href", "").strip()
        if not href:
            continue
        href = urljoin(response.url, html.unescape(href))
        parsed = urlparse(href)
        if parsed.scheme not in ("http", "https"):
            continue

        text = re.sub(r"\s+", " ", anchor.get_text(" ", strip=True)).strip()
        query = parse_qs(parsed.query)
        filename = query.get("download_filename", [""])[0]
        haystack = " ".join((text, filename, parsed.path))
        match = re.search(r"(?i)(4k|(?:\d{3,4})p)", haystack)
        if not match:
            continue
        quality = match.group(1).lower()
        if quality == "4k":
            quality = "2160p"

        size_node = anchor.select_one(".vp-sheet__meta, .tag_item_size, .size")
        size = clean_size(size_node.get_text(" ", strip=True)) if size_node else ""
        # Some templates put size in the visible text rather than a span.
        if not size:
            size_match = re.search(r"(?i)\b\d+(?:\.\d+)?\s*(?:B|KB|MB|GB)\b", text)
            size = size_match.group(0) if size_match else ""

        label = text or filename or quality
        label = re.sub(r"\s+", " ", label).strip()
        if size:
            label = re.sub(r"\s*" + re.escape(size) + r"\s*$", "", label).strip()

        # Keep the first matching link for each quality.
        found.setdefault(quality, {
            "quality": quality,
            "size": size or "size not shown",
            "label": label,
            "url": href,
            "filename": filename,
        })

    def quality_key(item: dict[str, str]) -> int:
        return int(re.search(r"\d+", item["quality"]).group(0))
    return sorted(found.values(), key=quality_key, reverse=True)

def choose_option(options: list[dict[str, str]], requested: str | None) -> dict[str, str]:
    if not options:
        raise RuntimeError(
            "No Rule34Video download links were found in the page HTML. "
            "The page may require a browser session or may have changed its markup."
        )
    if requested:
        wanted = requested.lower().replace(" ", "")
        if wanted == "4k":
            wanted = "2160p"
        for option in options:
            if option["quality"].lower() == wanted:
                return option
        available = ", ".join(o["quality"] for o in options)
        raise RuntimeError(f"{requested} is not available. Available: {available}")

    print("\nAvailable downloads:")
    for index, option in enumerate(options, 1):
        print(f"  {index}. {option['quality']}  ({option['size']})")
    while True:
        choice = input("\nChoose a number or quality (e.g. 1080p): ").strip().lower()
        if choice.isdigit() and 1 <= int(choice) <= len(options):
            return options[int(choice) - 1]
        if choice == "4k":
            choice = "2160p"
        for option in options:
            if option["quality"] == choice:
                return option
        print("Invalid choice. Try one of the listed qualities.")

def filename_from_response(response: requests.Response, option: dict[str, str]) -> str:
    cd = response.headers.get("Content-Disposition", "")
    match = re.search(r"""filename\*?=(?:UTF-8''|")?([^";]+)""", cd, re.I)
    if match:
        name = unquote(match.group(1).strip().strip('"'))
    else:
        name = option.get("filename") or Path(urlparse(option["url"]).path).name
    name = Path(name).name
    if not name.lower().endswith(".mp4"):
        name += ".mp4"
    return name or f"rule34video_{option['quality']}.mp4"

def download_with_ranges(
    session: requests.Session,
    download_url: str,
    destination: Path,
    total: int,
    referer: str,
    connections: int = 16,
) -> bool:
    """Download a large file over 16 HTTP byte ranges; return False if unsupported."""
    if total <= 10 * 1024 * 1024:
        return False

    chunk_size = (total + connections - 1) // connections
    ranges = []
    for index in range(connections):
        start = index * chunk_size
        end = min(total - 1, start + chunk_size - 1)
        if start <= end:
            ranges.append((index, start, end))

    def fetch_part(part: tuple[int, int, int], folder: str) -> tuple[int, Path]:
        index, start, end = part
        part_session = requests.Session()
        part_session.headers.update(DOWNLOAD_HEADERS)
        part_session.cookies.update(session.cookies)
        headers = {"Referer": referer, "Accept": "*/*", "Range": f"bytes={start}-{end}"}
        try:
            with part_session.get(download_url, headers=headers, stream=True,
                                  timeout=(30, 120), allow_redirects=True) as response:
                if response.status_code != 206:
                    raise RuntimeError("Server does not support byte ranges.")
                if not response.headers.get("Content-Range", "").startswith(f"bytes {start}-{end}/"):
                    raise RuntimeError("Server returned an invalid byte range.")
                part_path = Path(folder) / f"part-{index:02d}"
                written = 0
                with part_path.open("wb") as output:
                    for chunk in response.iter_content(chunk_size=1024 * 1024):
                        if chunk:
                            output.write(chunk)
                            written += len(chunk)
                if written != end - start + 1:
                    raise RuntimeError("A download connection returned an incomplete chunk.")
                return index, part_path
        finally:
            part_session.close()

    try:
        with tempfile.TemporaryDirectory(prefix="r34-ranges-", dir=str(destination.parent)) as folder:
            completed = 0
            parts = []
            with concurrent.futures.ThreadPoolExecutor(max_workers=connections) as pool:
                futures = [pool.submit(fetch_part, item, folder) for item in ranges]
                for future in concurrent.futures.as_completed(futures):
                    index, part_path = future.result()
                    parts.append((index, part_path))
                    completed += ranges[index][2] - ranges[index][1] + 1
                    print(f"Downloaded {completed / 1048576:.1f} / {total / 1048576:.1f} MB "
                          f"({completed * 100 / total:.1f}%)", flush=True)
            parts.sort(key=lambda item: item[0])
            with destination.open("wb") as output:
                for _, part_path in parts:
                    with part_path.open("rb") as source:
                        while True:
                            chunk = source.read(1024 * 1024)
                            if not chunk:
                                break
                            output.write(chunk)
        if destination.stat().st_size != total:
            destination.unlink(missing_ok=True)
            return False
        return True
    except Exception:
        destination.unlink(missing_ok=True)
        return False


def download_option(session: requests.Session, page_url: str,
                    option: dict[str, str], output_dir: Path, connections: int = 16) -> Path:
    headers = dict(DOWNLOAD_HEADERS)
    headers["Referer"] = page_url
    output_dir.mkdir(parents=True, exist_ok=True)

    # Resolve redirects and inspect the response before attempting ranges.
    with session.get(option["url"], headers=headers, stream=True,
                     timeout=(30, 90), allow_redirects=True) as response:
        response.raise_for_status()
        content_type = response.headers.get("Content-Type", "").lower()
        if "text/html" in content_type:
            raise RuntimeError(
                "The download URL returned an HTML page instead of an MP4. "
                "The link may have expired; rerun the script to fetch a fresh one."
            )
        filename = filename_from_response(response, option)
        total = int(response.headers.get("Content-Length", "0") or 0)
        download_url = response.url

    destination = output_dir / filename
    if total > 10 * 1024 * 1024:
        if download_with_ranges(session, download_url, destination, total, page_url, connections=connections):
            return destination

    # Small files, unknown lengths, and servers without Range support use
    # a fresh single-connection request as a safe fallback.
    downloaded = 0
    with session.get(download_url, headers=headers, stream=True,
                     timeout=(30, 120), allow_redirects=True) as response:
        response.raise_for_status()
        with destination.open("wb") as file:
            for chunk in response.iter_content(chunk_size=1024 * 1024):
                if not chunk:
                    continue
                file.write(chunk)
                downloaded += len(chunk)
                if total:
                    percent = downloaded * 100 / total
                    print(f"\\rDownloaded {downloaded / 1048576:.1f} / "
                          f"{total / 1048576:.1f} MB ({percent:.1f}%)",
                          end="", flush=True)
                else:
                    print(f"\\rDownloaded {downloaded / 1048576:.1f} MB",
                          end="", flush=True)
    print()
    if destination.stat().st_size == 0:
        destination.unlink(missing_ok=True)
        raise RuntimeError("The server returned an empty file.")
    return destination

def main() -> int:
    parser = argparse.ArgumentParser(description="Download videos from Rule34Video.")
    parser.add_argument("url", help="Rule34Video video page URL")
    parser.add_argument("--list", action="store_true", help="List available qualities and exit")
    parser.add_argument("--quality", help="Quality to download, e.g. 1080p or 720p")
    parser.add_argument("-o", "--output", default=".", help="Output folder (default: current folder)")
    parser.add_argument("--cookies", help="Optional Netscape-format cookies.txt exported from your browser")
    parser.add_argument("--connections", type=int, default=16, help="Parallel byte-range connections (1-32; default 16)")
    args = parser.parse_args()

    try:
        page_url = validate_video_url(args.url)
        session = make_session(args.cookies)
        options = find_options(session, page_url)
        if not options:
            raise RuntimeError(
                "No download entries were found in the page HTML. "
                "If the video works in your browser, retry with an exported cookies.txt "
                "using --cookies cookies.txt."
            )
        if args.list:
            for option in options:
                print(f"{option['quality']:>6}  {option['size']:<16} {option['label']}")
            return 0
        selected = choose_option(options, args.quality)
        print(f"\nDownloading {selected['quality']} ({selected['size']})...")
        connections = max(1, min(args.connections, 32))
        path = download_option(session, page_url, selected, Path(args.output), connections=connections)
        print(f"Saved: {path.resolve()}")
        return 0
    except KeyboardInterrupt:
        print("\nCancelled.", file=sys.stderr)
        return 130
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

if __name__ == "__main__":
    raise SystemExit(main())
