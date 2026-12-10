#!/usr/bin/env python3
"""Rule34.world API search and media downloader for OmniBot.

Uses the site's public v2 API and media URLs. Only official post IDs and
formats advertised by the API are accepted; no browser or access-control bypass.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from urllib.parse import urlparse

import requests

ROOT = "https://rule34.world"
CDN = "https://rule34storage.b-cdn.net"
API_HEADERS = {
    "User-Agent": "Mozilla/5.0 (compatible; OmniBot/1.0)",
    "Accept": "application/json, text/plain, */*",
    "Origin": ROOT,
    "Referer": ROOT + "/",
}
FORMATS = {
    "10": ("Image", "jpg", "image/jpeg"),
    "100": ("Original MP4", "mp4", "video/mp4"),
    "101": ("720p MP4", "mp4", "video/mp4"),
    "102": ("480p MP4", "mp4", "video/mp4"),
}
BLOCKED_TAGS = {
    "loli", "lolicon", "shota", "shotacon", "underage", "child",
    "young_loli", "young_shota", "minor", "child_sexual_abuse",
}


def session() -> requests.Session:
    client = requests.Session()
    client.headers.update(API_HEADERS)
    return client


def api_json(client: requests.Session, endpoint: str, method: str = "GET", payload=None):
    url = ROOT + endpoint
    response = client.request(method, url, json=payload, timeout=(15, 35))
    response.raise_for_status()
    data = response.json()
    if not isinstance(data, dict):
        raise RuntimeError("Rule34.world returned an unexpected API response.")
    return data


def post_id_from_url(value: str) -> int:
    parsed = urlparse(value)
    if parsed.scheme not in ("http", "https") or (parsed.hostname or "").lower() not in {
        "rule34.world", "www.rule34.world"
    }:
        raise ValueError("Only Rule34.world post links are supported.")
    match = re.fullmatch(r"/post/(\d+)/?", parsed.path)
    if not match:
        raise ValueError("URL must be a Rule34.world post page, such as /post/12345.")
    return int(match.group(1))


def file_url(post: dict, fmt: str) -> str:
    files = post.get("files") or {}
    if fmt not in files:
        raise ValueError("That format is not available for this post.")
    entry = files[fmt]
    use_cdn = bool(entry[0]) if isinstance(entry, (list, tuple)) and entry else False
    root = CDN if use_cdn else ROOT
    post_id = int(post["id"])
    extension = FORMATS[fmt][1]
    return f"{root}/posts/{post_id // 1000}/{post_id}/{post_id}.{extension}"


def post_tags(post: dict) -> list[str]:
    values = post.get("tags") or []
    tags = []
    for item in values:
        if isinstance(item, dict) and item.get("value"):
            tags.append(str(item["value"]).lower())
        elif isinstance(item, str):
            tags.append(item.lower())
    return tags


def search(query: str):
    tags = [part.strip().replace("_", " ") for part in re.split(r"[|,\\s]+", query) if part.strip()]
    if not tags:
        raise ValueError("Enter at least one search tag.")
    if any(tag.lower() in BLOCKED_TAGS for tag in tags):
        raise ValueError("That tag is not allowed in OmniBot searches.")
    client = session()
    payload = {
        "includeTags": tags,
        "Skip": 0,
        "take": 60,
        "CountTotal": False,
        "IncludeLinks": True,
        "OrderBy": 0,
    }
    data = api_json(client, "/api/v2/post/search/root", "POST", payload)
    items = data.get("items") or []
    results = []
    for post in items:
        if not isinstance(post, dict) or not post.get("id"):
            continue
        tags_for_post = post_tags(post)
        if BLOCKED_TAGS.intersection(tags_for_post):
            continue
        post_id = int(post["id"])
        formats = post.get("files") or {}
        thumb = None
        if "10" in formats:
            thumb = file_url(post, "10")
        elif "100" in formats:
            # The API exposes the video rendition; do not treat it as an image.
            thumb = None
        label = post.get("filename") or ("Post #" + str(post_id))
        if isinstance(label, str):
            label = label.rsplit(".", 1)[0]
        results.append({
            "id": post_id,
            "title": str(label)[:100],
            "tags": tags_for_post[:12],
            "url": f"{ROOT}/post/{post_id}",
            "thumbnail": thumb,
            "formats": [fmt for fmt in ("100", "101", "102", "10") if fmt in formats],
        })
        if len(results) >= 12:
            break
    print(json.dumps({"results": results, "cursor": data.get("cursor")}, ensure_ascii=False))


def get_post(post_id: int) -> dict:
    post = api_json(session(), f"/api/v2/post/{post_id}")
    if int(post.get("id", 0)) != post_id:
        raise RuntimeError("Rule34.world returned a different post ID.")
    return post


def options(post_id: int):
    post = get_post(post_id)
    found = []
    files = post.get("files") or {}
    for fmt in ("100", "101", "102", "10"):
        if fmt in files:
            label, ext, mime = FORMATS[fmt]
            found.append({"format": fmt, "label": label, "extension": ext, "mimetype": mime})
    if not found:
        raise RuntimeError("No downloadable media formats were listed for this post.")
    print(json.dumps({"id": post_id, "options": found}, ensure_ascii=False))


def download(post_id: int, fmt: str, output_dir: str):
    if fmt not in FORMATS:
        raise ValueError("Unsupported Rule34.world format.")
    post = get_post(post_id)
    url = file_url(post, fmt)
    label, extension, mime = FORMATS[fmt]
    folder = Path(output_dir).resolve()
    folder.mkdir(parents=True, exist_ok=True)
    destination = folder / f"rule34world_{post_id}_{fmt}.{extension}"
    client = session()
    headers = {"Referer": f"{ROOT}/post/{post_id}", "Accept": "*/*"}
    total = 0
    downloaded = 0
    with client.get(url, headers=headers, stream=True, timeout=(20, 120)) as response:
        response.raise_for_status()
        content_type = response.headers.get("Content-Type", "").lower()
        if "text/html" in content_type:
            raise RuntimeError("The media URL returned HTML instead of a media file.")
        total = int(response.headers.get("Content-Length", "0") or 0)
        with destination.open("wb") as output:
            for chunk in response.iter_content(chunk_size=1024 * 1024):
                if not chunk:
                    continue
                output.write(chunk)
                downloaded += len(chunk)
                if total:
                    print(
                        f"Downloaded {downloaded / 1048576:.1f} / {total / 1048576:.1f} MB "
                        f"({downloaded * 100 / total:.1f}%)",
                        flush=True,
                    )
                else:
                    print(f"Downloaded {downloaded / 1048576:.1f} MB", flush=True)
    if not destination.exists() or destination.stat().st_size == 0:
        destination.unlink(missing_ok=True)
        raise RuntimeError("The media download was empty.")
    print(f"Saved: {destination}")
    print(f"Mime: {mime}")


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="action", required=True)
    search_parser = sub.add_parser("search")
    search_parser.add_argument("query")
    options_parser = sub.add_parser("options")
    options_parser.add_argument("post_id", type=int)
    download_parser = sub.add_parser("download")
    download_parser.add_argument("post_id", type=int)
    download_parser.add_argument("format")
    download_parser.add_argument("output_dir")
    args = parser.parse_args()

    if args.action == "search":
        search(args.query)
    elif args.action == "options":
        options(args.post_id)
    else:
        download(args.post_id, args.format, args.output_dir)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        raise SystemExit(1)
