#!/usr/bin/env python3
"""YouTube URL downloader for OmniBot. Does not bypass DRM or access controls."""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path
from urllib.parse import urlparse

from yt_dlp import YoutubeDL


def validate_url(url: str) -> str:
    parsed = urlparse(url)
    host = (parsed.hostname or "").lower()
    allowed = host == "youtu.be" or host == "youtube.com" or host.endswith(".youtube.com")
    if parsed.scheme not in ("http", "https") or not allowed:
        raise ValueError("Only YouTube video URLs are supported.")
    if host == "youtu.be" and not parsed.path.strip("/"):
        raise ValueError("The youtu.be URL does not contain a video ID.")
    if host != "youtu.be" and parsed.path != "/watch" and not any(
        parsed.path.startswith(prefix) for prefix in ("/shorts/", "/live/", "/embed/")
    ):
        raise ValueError("Please provide a YouTube video URL, not a channel or playlist.")
    return url


def human_size(value: int | None) -> str:
    if not value:
        return "size unknown"
    amount = float(value)
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if amount < 1024 or unit == "TB":
            return f"{amount:.1f} {unit}"
        amount /= 1024
    return "size unknown"


def get_options(info: dict) -> list[dict]:
    formats = info.get("formats") or []
    heights = sorted({
        int(item["height"]) for item in formats
        if item.get("height") and item.get("vcodec") != "none"
    }, reverse=True)
    options = []
    for height in heights:
        video_sizes = [
            f.get("filesize") or f.get("filesize_approx")
            for f in formats if f.get("height") == height and f.get("vcodec") != "none"
        ]
        audio_sizes = [
            f.get("filesize") or f.get("filesize_approx")
            for f in formats if f.get("acodec") != "none" and f.get("vcodec") == "none"
        ]
        video_size = max((int(size) for size in video_sizes if size), default=0)
        audio_size = max((int(size) for size in audio_sizes if size), default=0)
        estimate = video_size + audio_size
        options.append({
            "height": height,
            "label": f"{height}p",
            "size": human_size(estimate) if estimate else "size varies",
        })
    return options


def inspect(url: str) -> dict:
    options = {"quiet": True, "no_warnings": True, "noplaylist": True, "skip_download": True}
    with YoutubeDL(options) as ydl:
        info = ydl.extract_info(url, download=False)
    if not info or info.get("_type") == "playlist":
        raise RuntimeError("Please provide a single YouTube video URL.")
    qualities = get_options(info)
    if not qualities:
        raise RuntimeError("No downloadable video qualities were found.")
    return {
        "title": info.get("title") or "YouTube video",
        "duration": info.get("duration"),
        "options": qualities,
    }


def download(url: str, height: int, output_dir: Path) -> Path:
    output_dir.mkdir(parents=True, exist_ok=True)
    last_report = 0.0

    def progress_hook(data: dict) -> None:
        nonlocal last_report
        if data.get("status") != "downloading":
            return
        now = time.monotonic()
        if now - last_report < 1.0:
            return
        last_report = now
        downloaded = int(data.get("downloaded_bytes") or 0)
        total = int(data.get("total_bytes") or data.get("total_bytes_estimate") or 0)
        if total:
            print(f"PROGRESS|{downloaded}|{total}", flush=True)

    format_selector = (
        f"bestvideo[height<={height}][ext=mp4]+bestaudio[ext=m4a]/"
        f"bestvideo[height<={height}]+bestaudio/"
        f"best[height<={height}]"
    )
    options = {
        "format": format_selector,
        "outtmpl": str(output_dir / "%(title).160B [%(id)s].%(ext)s"),
        "paths": {"home": str(output_dir)},
        "noplaylist": True,
        "quiet": True,
        "no_warnings": True,
        "continuedl": True,
        "overwrites": False,
        "retries": 10,
        "fragment_retries": 10,
        "file_access_retries": 5,
        "concurrent_fragment_downloads": 32,
        "merge_output_format": "mp4",
        "progress_hooks": [progress_hook],
    }
    with YoutubeDL(options) as ydl:
        info = ydl.extract_info(url, download=True)
        candidates = [info.get("filepath"), info.get("_filename"), ydl.prepare_filename(info)]
    for candidate in candidates:
        if candidate and Path(candidate).is_file():
            return Path(candidate).resolve()
    for candidate in candidates:
        if candidate:
            path = Path(candidate)
            for suffix in (".mp4", ".mkv", ".webm"):
                changed = path.with_suffix(suffix)
                if changed.is_file():
                    return changed.resolve()
    files = [p for p in output_dir.iterdir() if p.is_file()
             and not p.name.endswith((".part", ".ytdl"))]
    if len(files) == 1:
        return files[0].resolve()
    raise RuntimeError("yt-dlp finished but the final video file could not be located.")


def main() -> int:
    parser = argparse.ArgumentParser(description="Download a YouTube video for OmniBot.")
    parser.add_argument("url")
    parser.add_argument("--list", action="store_true")
    parser.add_argument("--height", type=int)
    parser.add_argument("-o", "--output", default="temp/youtube")
    args = parser.parse_args()
    try:
        url = validate_url(args.url)
        if args.list:
            print(json.dumps(inspect(url), ensure_ascii=False))
            return 0
        if not args.height or args.height < 1:
            raise ValueError("Choose a quality from the available list.")
        saved = download(url, args.height, Path(args.output))
        print(f"SAVED|{saved}", flush=True)
        return 0
    except KeyboardInterrupt:
        print("Download cancelled.", file=sys.stderr)
        return 130
    except Exception as error:
        print(f"ERROR: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
