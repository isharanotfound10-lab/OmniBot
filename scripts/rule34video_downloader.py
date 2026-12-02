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

BASE = "https://rule34video.com"
HEADERS = {
    "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
                  "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    "Accept-Language": "en-US,en;q=0.9",
}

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

    # The site exposes this button and its hidden download sheet in the video page.
    download_button = soup.select_one('button.vp-btn.js-vp-sheet[data-sheet="download"]')
    sheet = soup.select_one(".fs-sheet__body.vp-sheet__body")
    if not download_button or not sheet:
        raise RuntimeError("Could not find the video's Download menu. The page layout may have changed or the site blocked the request.")

    options = []
    for anchor in sheet.select('a.vp-sheet__item[href]'):
        href = urljoin(response.url, anchor.get("href", "").strip())
        if not href.startswith(("https://rule34video.com/", "https://www.rule34video.com/")):
            continue
        label_node = anchor.select_one(".vp-sheet__meta")
        size = label_node.get_text(" ", strip=True) if label_node else ""
        label = anchor.get_text(" ", strip=True)
        label = re.sub(r"\s+", " ", label)
        label = re.sub(r"\s*" + re.escape(size) + r"\s*$", "", label).strip() if size else label
        quality_match = re.search(r"(?i)(\d{3,4}p|\d{3,4})", label)
        quality = quality_match.group(1).lower() if quality_match else label.lower()
        options.append({"quality": quality, "label": label, "size": size, "url": href})

    if not options:
        raise RuntimeError("The download menu was found, but it contained no downloadable quality links.")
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
    with output_path.open("wb") as output:
        for chunk in response.iter_content(chunk_size=1024 * 1024):
            if not chunk:
                continue
            total += len(chunk)
            if total > 500 * 1024 * 1024:
                raise RuntimeError("Video exceeds the 500 MB safety limit.")
            output.write(chunk)
    response.close()
    if total == 0:
        output_path.unlink(missing_ok=True)
        raise RuntimeError("The server returned an empty video file.")
    return {"file": str(output_path), "filename": filename, "bytes": total,
            "quality": selected["quality"], "label": selected["label"], "size": selected["size"]}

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
