#!/usr/bin/env python3
"""Fetch Rule34Video download choices or download one selected quality."""
import argparse
import json
import re
import sys
from pathlib import Path
from urllib.parse import parse_qs, unquote, urljoin, urlparse

import requests
from bs4 import BeautifulSoup

HEADERS = {
    "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
                  "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    "Accept-Language": "en-US,en;q=0.9",
}
QUALITY_RE = re.compile(r"(?i)\b(\d{3,4}p|4k)\b")


def validate_video_url(value):
    parsed = urlparse(value)
    if parsed.scheme not in ("http", "https") or parsed.hostname not in ("rule34video.com", "www.rule34video.com"):
        raise ValueError("Only Rule34Video video links are supported.")
    if not re.search(r"/video/\d+/", parsed.path):
        raise ValueError("That does not look like a Rule34Video video page.")
    return value


def get_options(session, page_url):
    response = session.get(page_url, timeout=35)
    response.raise_for_status()
    soup = BeautifulSoup(response.text, "html.parser")

    download_button = soup.select_one('button.vp-btn.js-vp-sheet[data-sheet="download"]')
    sheet = soup.select_one(".fs-sheet__body.vp-sheet__body")
    if not download_button or not sheet:
        raise RuntimeError("Could not find the video's Download menu. The page layout may have changed or the site blocked the request.")

    options = []
    # The site has used more than one class combination for the same
    # download rows. Inspect anchors in the download sheet and identify
    # actual quality rows by their visible text / accessibility metadata.
    for anchor in sheet.select("a[href]"):
        href = urljoin(response.url, anchor.get("href", "").strip())
        if urlparse(href).scheme not in ("http", "https"):
            continue

        label = re.sub(r"\\s+", " ", anchor.get_text(" ", strip=True)).strip()
        metadata = " ".join(str(anchor.get(attr, "")) for attr in (
            "title", "aria-label", "data-quality", "data-resolution"
        ))
        searchable = " ".join((label, metadata, href))
        quality_match = QUALITY_RE.search(searchable)
        if not quality_match:
            continue

        # Ignore unrelated actions even if their URL happens to contain digits.
        classes = set(anchor.get("class", []))
        if not ({"tag_item_download", "vp-sheet__item"} & classes):
            continue

        size_node = anchor.select_one(".vp-sheet__meta, .tag_item_size, .size")
        size = size_node.get_text(" ", strip=True) if size_node else ""
        if size:
            label = re.sub(r"\\s*" + re.escape(size) + r"\\s*$", "", label).strip()
        quality = quality_match.group(1).lower()
        display_label = label or metadata or quality
        options.append({
            "quality": quality,
            "label": display_label,
            "size": size,
            "url": href,
        })

    if not options:
        raise RuntimeError("The Download menu was found, but no quality download links were detected. The site may have changed its markup.")
    return options


def download_selected(session, page_url, quality, output_dir):
    options = get_options(session, page_url)
    wanted = quality.strip().lower()
    if wanted.isdigit():
        index = int(wanted) - 1
        if index < 0 or index >= len(options):
            raise ValueError("Invalid option number.")
        selected = options[index]
    else:
        selected = next((item for item in options if item["quality"] == wanted or item["label"].lower() == wanted), None)
        if selected is None:
            raise ValueError("That quality is no longer available. Run .r34dl with the video link again to refresh the list.")

    response = session.get(
        selected["url"],
        headers={"Referer": page_url, "Accept": "*/*"},
        stream=True,
        timeout=(35, 180),
    )
    response.raise_for_status()
    content_type = response.headers.get("Content-Type", "").lower()
    if "text/html" in content_type:
        response.close()
        raise RuntimeError("The selected download link returned a webpage instead of a video file. The site may require a browser session.")

    disposition = response.headers.get("Content-Disposition", "")
    filename_match = re.search(r'filename\*?=(?:UTF-8\'\')?"?([^";]+)', disposition, re.I)
    filename = unquote(filename_match.group(1).strip().strip('"')) if filename_match else ""
    if not filename:
        filename = parse_qs(urlparse(selected["url"]).query).get("download_filename", [""])[0]
    if not filename:
        filename = Path(urlparse(selected["url"]).path).name or "rule34video.mp4"
    filename = re.sub(r"[^A-Za-z0-9._ -]", "_", filename).strip(" .") or "rule34video.mp4"
    if not filename.lower().endswith(".mp4"):
        filename += ".mp4"

    output_dir.mkdir(parents=True, exist_ok=True)
    output_path = output_dir / filename
    total = 0
    try:
        with output_path.open("wb") as output:
            for chunk in response.iter_content(chunk_size=1024 * 1024):
                if not chunk:
                    continue
                total += len(chunk)
                if total > 500 * 1024 * 1024:
                    raise RuntimeError("Video exceeds the 500 MB safety limit.")
                output.write(chunk)
    finally:
        response.close()

    if total == 0:
        output_path.unlink(missing_ok=True)
        raise RuntimeError("The server returned an empty video file.")
    return {
        "file": str(output_path),
        "filename": filename,
        "bytes": total,
        "quality": selected["quality"],
        "label": selected["label"],
        "size": selected["size"],
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("url")
    parser.add_argument("--list", action="store_true")
    parser.add_argument("--quality")
    parser.add_argument("-o", "--output", default=".")
    args = parser.parse_args()
    try:
        url = validate_video_url(args.url)
        with requests.Session() as session:
            session.headers.update(HEADERS)
            if args.list:
                print(json.dumps({"options": get_options(session, url)}, ensure_ascii=False))
            elif args.quality:
                print(json.dumps(download_selected(session, url, args.quality, Path(args.output)), ensure_ascii=False))
            else:
                parser.error("Use --list or --quality.")
    except Exception as error:
        print(f"ERROR: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
