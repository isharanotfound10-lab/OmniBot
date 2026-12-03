#!/usr/bin/env python3
"""Inspect and download a publicly exposed MissAV HLS stream.

Only reads the playback playlist exposed by the page itself. It does not
authenticate, decrypt DRM, or bypass subscription/preview restrictions.
"""
import argparse
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path
from urllib.parse import urljoin, urlparse

import requests
from bs4 import BeautifulSoup

ALLOWED_HOSTS = {"missav.ws", "www.missav.ws", "missav.live", "missav.ai",
                 "missav123.com", "missav.fans", "missav.media"}
BASE_STREAM = "https://surrit.com/"
UA = ("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")


def session_for(page_url):
    s = requests.Session()
    s.headers.update({"User-Agent": UA, "Referer": page_url})
    return s


def safe_name(value):
    value = re.sub(r'[\\/:*?"<>|\x00-\x1f]+', "", value or "")
    value = re.sub(r"\s+", " ", value).strip(" ._-")
    return (value[:110] or "missav-video")


def discover(page_url):
    parsed = urlparse(page_url)
    if parsed.scheme != "https" or parsed.hostname not in ALLOWED_HOSTS:
        raise ValueError("Only supported MissAV HTTPS page links are accepted.")
    s = session_for(page_url)
    response = s.get(page_url, timeout=30)
    response.raise_for_status()
    soup = BeautifulSoup(response.text, "html.parser")
    title = soup.title.get_text(" ", strip=True) if soup.title else parsed.path.strip("/").split("/")[-1]
    # The userscript reads the inline player bootstrap script and derives the
    # stream UUID immediately before the 'seek' marker. Search inline scripts
    # rather than relying on a fixed script index, which changes between pages.
    stream_id = None
    for script in soup.find_all("script"):
        body = script.string or script.get_text() or ""
        for match in re.finditer(r"seek", body, re.I):
            candidate = body[max(0, match.start() - 38):match.start() - 2]
            uuid = re.search(r"([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})", candidate)
            if uuid:
                stream_id = uuid.group(1)
                break
        if stream_id:
            break
    if not stream_id:
        raise RuntimeError("The page did not expose a supported playback playlist.")
    master_url = urljoin(BASE_STREAM, stream_id + "/playlist.m3u8")
    playlist = s.get(master_url, timeout=30)
    playlist.raise_for_status()
    qualities = []
    for line in playlist.text.splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        variant_url = urljoin(master_url, line)
        quality_match = re.search(r"(\d{3,4}p)", line, re.I)
        if not quality_match:
            quality_match = re.search(r"(\d{3,4}p)", variant_url, re.I)
        if quality_match:
            quality = quality_match.group(1).lower()
            if not any(item["quality"] == quality for item in qualities):
                qualities.append({"quality": quality, "url": variant_url})
    if not qualities:
        raise RuntimeError("No quality playlists were listed by the page's playback playlist.")
    qualities.sort(key=lambda item: int(item["quality"][:-1]))
    return s, title, qualities


def playlist_duration(session, playlist_url):
    response = session.get(playlist_url, timeout=30)
    response.raise_for_status()
    return sum(float(value) for value in re.findall(r"#EXTINF:([0-9.]+)", response.text))


def download(page_url, quality, output_dir):
    session, title, qualities = discover(page_url)
    selected = next((item for item in qualities if item["quality"] == quality.lower()), None)
    if not selected:
        raise ValueError("That quality is not available on this page.")
    if not shutil.which("ffmpeg"):
        raise RuntimeError("ffmpeg is not installed in this GitHub Actions runner.")
    output = Path(output_dir)
    output.mkdir(parents=True, exist_ok=True)
    target = output / (safe_name(title) + " - " + selected["quality"] + ".mp4")
    duration = playlist_duration(session, selected["url"])
    headers = "Referer: " + page_url + "\r\nUser-Agent: " + UA + "\r\n"
    command = [
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-headers", headers, "-i", selected["url"],
        "-c", "copy", "-movflags", "+faststart",
        "-progress", "pipe:1", "-nostats", str(target)
    ]
    proc = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            text=True, bufsize=1)
    assert proc.stdout is not None
    for line in proc.stdout:
        line = line.strip()
        if line.startswith("out_time_ms=") and duration > 0:
            try:
                seconds = int(line.split("=", 1)[1]) / 1_000_000
                print("Progress: " + str(min(99.9, seconds / duration * 100)), flush=True)
            except ValueError:
                pass
        elif line == "progress=end":
            print("Progress: 100", flush=True)
    stderr = proc.stderr.read() if proc.stderr else ""
    code = proc.wait()
    if code != 0:
        target.unlink(missing_ok=True)
        raise RuntimeError(stderr[-1200:] or "ffmpeg failed to download the selected stream.")
    if not target.exists() or target.stat().st_size == 0:
        raise RuntimeError("The stream download produced an empty file.")
    print("Saved: " + str(target), flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("url")
    parser.add_argument("--inspect", action="store_true")
    parser.add_argument("--quality")
    parser.add_argument("-o", "--output", default=".")
    args = parser.parse_args()
    try:
        _, title, qualities = discover(args.url)
        if args.inspect:
            print(json.dumps({"title": title, "qualities": [q["quality"] for q in qualities]}))
            return
        if not args.quality:
            raise ValueError("Choose a quality with --quality.")
        download(args.url, args.quality, args.output)
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        raise SystemExit(1)


if __name__ == "__main__":
    main()
