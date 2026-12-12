#!/usr/bin/env python3
"""Inspect XAnime episode pages and download selected episode qualities."""
from __future__ import annotations

import argparse
import concurrent.futures
import html
import json
import re
import sys
import tempfile
from pathlib import Path
from urllib.parse import parse_qs, urljoin, urlparse

import requests
from bs4 import BeautifulSoup

BASE_HOST = "xanimeporn.com"
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
ALLOWED_QUALITIES = ("480p", "720p", "1080p")


def make_session() -> requests.Session:
    session = requests.Session()
    session.headers.update({
        "User-Agent": USER_AGENT,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
    })
    return session


def validate_url(value: str) -> str:
    parsed = urlparse(value.strip())
    host = (parsed.hostname or "").lower()
    if parsed.scheme not in ("http", "https") or host not in (BASE_HOST, "www." + BASE_HOST):
        raise ValueError("Please provide an XAnimePorn episode URL.")
    if not parsed.path.strip("/"):
        raise ValueError("The URL must point to an episode page.")
    return value.strip()


def clean_text(value: str) -> str:
    return re.sub(r"\s+", " ", html.unescape(value or "")).strip()


def episode_number(text: str, url: str) -> tuple[int, str]:
    match = re.search(r"\bepisode\s*[-:#]?\s*(\d+(?:\.\d+)?)\b", text, re.I)
    if not match:
        match = re.search(r"-episode-(\d+(?:-\d+)?)", url, re.I)
    if match:
        raw = match.group(1).replace("-", ".")
        try:
            return int(float(raw)), raw
        except ValueError:
            pass
    return 999999, "?"


def parse_episode_links(soup: BeautifulSoup, page_url: str) -> list[dict[str, str]]:
    pane = soup.select_one('.su-tabs-pane[data-title="Episodes"]')
    anchors = pane.select("a[href]") if pane else []
    if not anchors:
        anchors = soup.select('a[href*="episode-"]')

    found: dict[str, dict[str, str]] = {}
    for anchor in anchors:
        href = urljoin(page_url, html.unescape(anchor.get("href", "").strip()))
        parsed = urlparse(href)
        host = (parsed.hostname or "").lower()
        if host not in (BASE_HOST, "www." + BASE_HOST):
            continue
        if not re.search(r"episode[-/]", parsed.path, re.I):
            continue
        label = clean_text(anchor.get_text(" ", strip=True))
        number, raw_number = episode_number(label, href)
        if number == 999999:
            continue
        found[href.split("#", 1)[0]] = {
            "number": raw_number,
            "label": label or f"Episode {raw_number}",
            "url": href,
            "_sort": str(number),
        }

    current = page_url.split("#", 1)[0]
    if current not in found:
        number, raw_number = episode_number("", current)
        if number != 999999:
            found[current] = {
                "number": raw_number,
                "label": f"Episode {raw_number}",
                "url": current,
                "_sort": str(number),
            }

    episodes = list(found.values())
    episodes.sort(key=lambda item: (float(item["_sort"]), item["url"]))
    for item in episodes:
        item.pop("_sort", None)
    return episodes


def parse_download_options(soup: BeautifulSoup, page_url: str) -> list[dict[str, str]]:
    pane = soup.select_one('.su-tabs-pane[data-title="Downloads"]')
    anchors = pane.select("a[href]") if pane else []
    if not anchors:
        anchors = soup.select('a[href*="videos.xanimeporn.com/download.php"], a[href*="download.php"]')

    found: dict[str, dict[str, str]] = {}
    for anchor in anchors:
        href = urljoin(page_url, html.unescape(anchor.get("href", "").strip()))
        parsed = urlparse(href)
        if (parsed.hostname or "").lower() not in ("videos.xanimeporn.com", "xanimeporn.com", "www.xanimeporn.com"):
            continue
        if not parsed.path.endswith("/download.php") and not parsed.path.endswith("download.php"):
            continue
        query = parse_qs(parsed.query)
        quality = (query.get("quality") or [""])[0].lower().strip()
        if quality not in ALLOWED_QUALITIES:
            continue
        found.setdefault(quality, {
            "quality": quality,
            "url": href,
            "label": clean_text(anchor.get_text(" ", strip=True)) or quality,
        })
    return [found[q] for q in ALLOWED_QUALITIES if q in found]


def fetch_page(session: requests.Session, url: str) -> tuple[str, BeautifulSoup]:
    response = session.get(url, timeout=(20, 35), allow_redirects=True)
    response.raise_for_status()
    if BASE_HOST not in (urlparse(response.url).hostname or ""):
        raise RuntimeError("XAnime redirected away from its episode page.")
    return response.url, BeautifulSoup(response.text, "html.parser")


def inspect_episode(episode: dict[str, str]) -> dict[str, object]:
    final_url, soup = fetch_page(make_session(), episode["url"])
    options = parse_download_options(soup, final_url)
    return {
        **episode,
        "url": final_url,
        "qualities": [item["quality"] for item in options],
    }


def inspect_gallery(url: str) -> dict[str, object]:
    session = make_session()
    final_url, soup = fetch_page(session, url)
    episodes = parse_episode_links(soup, final_url)
    if not episodes:
        raise RuntimeError(
            "No episode links were found. The Episodes tab may require JavaScript or the page markup may have changed."
        )

    results: list[dict[str, object]] = []
    failures: list[str] = []
    # Some series pages contain stale episode links (usually HTTP 404).
    # Keep the valid episodes instead of failing the entire inspection.
    with concurrent.futures.ThreadPoolExecutor(max_workers=32) as pool:
        futures = {pool.submit(inspect_episode, episode): episode for episode in episodes}
        for future in concurrent.futures.as_completed(futures):
            episode = futures[future]
            try:
                results.append(future.result())
            except Exception as exc:
                failures.append(f"{episode['label']}: {exc}")

    results.sort(key=lambda item: (float(str(item["number"])), str(item["url"])))
    if not results:
        details = " | ".join(failures[:5])
        raise RuntimeError("Could not inspect any episode pages." + ((" " + details) if details else ""))

    common = set(ALLOWED_QUALITIES)
    for item in results:
        common.intersection_update(item["qualities"])

    return {
        "title": clean_text(soup.title.get_text(" ", strip=True)) if soup.title else "XAnime",
        "episodes": results,
        "common_qualities": [q for q in ALLOWED_QUALITIES if q in common],
        "skipped_episodes": failures,
    }


def download_with_ranges(
    download_url: str,
    destination: Path,
    total: int,
    referer: str,
    connections: int = 32,
) -> bool:
    """Try a 16-connection HTTP Range download; return False when unsupported."""
    if total < connections:
        return False

    output_dir = destination.parent
    chunk_size = (total + connections - 1) // connections
    ranges = []
    for index in range(connections):
        start = index * chunk_size
        end = min(total - 1, start + chunk_size - 1)
        if start <= end:
            ranges.append((index, start, end))

    def fetch_part(part: tuple[int, int, int], folder: str) -> tuple[int, Path]:
        index, start, end = part
        session = make_session()
        headers = {
            "Referer": referer,
            "Accept": "*/*",
            "Range": f"bytes={start}-{end}",
        }
        try:
            with session.get(download_url, headers=headers, stream=True,
                             timeout=(30, 120), allow_redirects=True) as response:
                if response.status_code != 206:
                    raise RuntimeError("The server does not support byte-range downloads.")
                content_range = response.headers.get("Content-Range", "")
                if not content_range.startswith(f"bytes {start}-{end}/"):
                    raise RuntimeError("The server returned an invalid byte range.")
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
            session.close()

    try:
        with tempfile.TemporaryDirectory(prefix="xanime-ranges-", dir=str(output_dir)) as folder:
            parts = []
            completed_bytes = 0
            with concurrent.futures.ThreadPoolExecutor(max_workers=connections) as pool:
                futures = [pool.submit(fetch_part, item, folder) for item in ranges]
                for future in concurrent.futures.as_completed(futures):
                    part_index, part_path = future.result()
                    parts.append((part_index, part_path))
                    completed_bytes += ranges[part_index][2] - ranges[part_index][1] + 1
                    percent = completed_bytes * 100 / total
                    print(f"Downloaded {completed_bytes / 1048576:.1f} / {total / 1048576:.1f} MB ({percent:.1f}%)",
                          flush=True)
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
        print(f"Downloaded {total / 1048576:.1f} / {total / 1048576:.1f} MB (100.0%)", flush=True)
        return True
    except Exception:
        destination.unlink(missing_ok=True)
        return False


def download_episode(url: str, quality: str, output_dir: Path) -> Path:
    if quality not in ALLOWED_QUALITIES:
        raise ValueError("Unsupported quality.")
    session = make_session()
    final_url, soup = fetch_page(session, url)
    options = parse_download_options(soup, final_url)
    selected = next((item for item in options if item["quality"] == quality), None)
    if not selected:
        available = ", ".join(item["quality"] for item in options) or "none"
        raise RuntimeError(f"{quality} is no longer available for this episode. Available: {available}")

    headers = {"Referer": final_url, "Accept": "*/*"}
    output_dir.mkdir(parents=True, exist_ok=True)

    # Build a safe, deterministic filename from the episode page title/URL.
    page_title = clean_text(soup.title.get_text(" ", strip=True)) if soup.title else ""
    base_name = page_title or Path(urlparse(final_url).path.rstrip("/")).name or "xanime-episode"
    base_name = re.sub(r"\s*[-|–—]\s*XAnimePorn.*$", "", base_name, flags=re.I)
    base_name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", base_name)
    base_name = re.sub(r"\s+", " ", base_name).strip(" ._")[:120] or "xanime-episode"
    destination = output_dir / f"{base_name}_{quality}.mp4"
    suffix = 2
    while destination.exists():
        destination = output_dir / f"{base_name}_{quality}_{suffix}.mp4"
        suffix += 1
    temp = destination.with_suffix(destination.suffix + ".part")

    # Resolve redirects and inspect the response before attempting parallel ranges.
    with session.get(selected["url"], headers=headers, stream=True,
                     timeout=(30, 120), allow_redirects=True) as response:
        response.raise_for_status()
        content_type = response.headers.get("Content-Type", "").lower()
        if "text/html" in content_type:
            raise RuntimeError("The download endpoint returned HTML instead of a video file.")
        total = int(response.headers.get("Content-Length", "0") or 0)
        download_url = response.url
        if total and download_with_ranges(download_url, temp, total, final_url, connections=32):
            temp.replace(destination)
        else:
            # Some mirrors ignore Range requests; safely fall back to one stream.
            downloaded = 0
            with temp.open("wb") as file:
                for chunk in response.iter_content(chunk_size=1024 * 1024):
                    if not chunk:
                        continue
                    file.write(chunk)
                    downloaded += len(chunk)
                    if total:
                        percent = downloaded * 100 / total
                        print(f"\\rDownloaded {downloaded / 1048576:.1f} / {total / 1048576:.1f} MB ({percent:.1f}%)",
                              end="", flush=True)
                    else:
                        print(f"\\rDownloaded {downloaded / 1048576:.1f} MB", end="", flush=True)
            print()
            temp.replace(destination)

    if destination.stat().st_size < 1024:
        destination.unlink(missing_ok=True)
        raise RuntimeError("The server returned an empty or invalid video file.")
    with destination.open("rb") as file:
        header = file.read(64)
    if b"ftyp" not in header and not content_type.startswith(("video/", "application/octet-stream")):
        destination.unlink(missing_ok=True)
        raise RuntimeError("The downloaded response does not look like an MP4 video.")
    print(f"Saved: {destination.resolve()}")
    return destination


def main() -> int:
    parser = argparse.ArgumentParser(description="Download XAnimePorn episode videos.")
    parser.add_argument("url", help="XAnimePorn episode page URL")
    parser.add_argument("--inspect", action="store_true", help="Inspect episode list and available qualities")
    parser.add_argument("--quality", choices=ALLOWED_QUALITIES, help="Video quality to download")
    parser.add_argument("-o", "--output", default=".", help="Output folder")
    args = parser.parse_args()

    try:
        url = validate_url(args.url)
        if args.inspect:
            print(json.dumps(inspect_gallery(url), ensure_ascii=False))
            return 0
        if not args.quality:
            raise ValueError("Use --inspect or provide --quality.")
        saved = download_episode(url, args.quality, Path(args.output))
        print(f"Saved: {saved.resolve()}")
        return 0
    except KeyboardInterrupt:
        print("Cancelled.", file=sys.stderr)
        return 130
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
