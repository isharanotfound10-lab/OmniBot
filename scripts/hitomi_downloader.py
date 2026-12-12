#!/usr/bin/env python3
"""Download every image in a Hitomi.la gallery and package them into one ZIP."""
import argparse
import concurrent.futures
import json
import random
import re
import shutil
import sys
import time
import email.utils
import datetime
import urllib.error
import urllib.request
import zipfile
from pathlib import Path
from urllib.parse import urlparse

LTN = "https://ltn.gold-usergeneratedcontent.net"
IMG_DOMAIN = "gold-usergeneratedcontent.net"
HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
    "Referer": "https://hitomi.la/",
}

def retry_delay(attempt, response=None):
    """Honor Retry-After when present; otherwise use capped exponential backoff with jitter."""
    if response is not None:
        value = response.headers.get("Retry-After")
        if value:
            try:
                return min(12.0, max(0.0, float(value)))
            except (TypeError, ValueError):
                try:
                    retry_at = email.utils.parsedate_to_datetime(value)
                    if retry_at.tzinfo is None:
                        retry_at = retry_at.replace(tzinfo=datetime.timezone.utc)
                    return min(12.0, max(0.0, (retry_at - datetime.datetime.now(datetime.timezone.utc)).total_seconds()))
                except (TypeError, ValueError, OverflowError):
                    pass
    return min(4.0, 0.4 * (2 ** attempt)) + random.uniform(0.0, 0.25)


def http_get(url, timeout=35, retries=5):
    """GET with bounded retries for transient CDN/server failures."""
    last_error = None
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, headers=HEADERS)
            with urllib.request.urlopen(req, timeout=timeout) as response:
                data = response.read()
                if not data:
                    raise RuntimeError(f"Empty response from {url}")
                return data
        except urllib.error.HTTPError as exc:
            if exc.code in (403, 404):
                raise
            last_error = exc
            delay = retry_delay(attempt, exc)
        except (urllib.error.URLError, TimeoutError, ConnectionError) as exc:
            last_error = exc
            delay = retry_delay(attempt)
        except Exception as exc:
            last_error = exc
            delay = retry_delay(attempt)
        if attempt + 1 < retries:
            time.sleep(delay)
    if isinstance(last_error, urllib.error.HTTPError):
        raise last_error
    raise RuntimeError(f"Request failed: {url}: {last_error}")

def gallery_id(value):
    value = value.strip()
    if value.isdigit():
        return int(value)
    parsed = urlparse(value)
    if parsed.hostname not in ("hitomi.la", "www.hitomi.la"):
        raise ValueError("Please use a hitomi.la gallery URL or numeric gallery ID.")
    match = re.search(r"(\d+)\.html$", parsed.path)
    if not match:
        raise ValueError("Could not find a gallery ID in that URL.")
    return int(match.group(1))

def parse_gallery(gid):
    raw = http_get(f"{LTN}/galleries/{gid}.js").decode("utf-8", "replace")
    start = raw.find("{")
    if start < 0:
        raise RuntimeError("Hitomi returned an unexpected gallery response.")
    data, _ = json.JSONDecoder().raw_decode(raw[start:])
    if not data.get("files"):
        raise RuntimeError("No image files were listed for this gallery.")
    return data

class ImageServers:
    def refresh(self):
        text = http_get(f"{LTN}/gg.js").decode("utf-8", "replace")
        self.cases = {int(n) for n in re.findall(r"case\s+(\d+)\s*:", text)}
        match = re.search(r"""b\s*:\s*['"]([^'"]+)['"]""", text)
        if not match:
            raise RuntimeError("Could not parse Hitomi image-server configuration.")
        self.b = match.group(1)
        default = re.search(r"var\s+o\s*=\s*(\d)", text)
        self.default_o = int(default.group(1)) if default else 1

    @staticmethod
    def shard(file_hash):
        return int(file_hash[-1] + file_hash[-3:-1], 16)

    def url(self, file_hash, fmt):
        shard = self.shard(file_hash)
        mapped = 1 - self.default_o if shard in self.cases else self.default_o
        prefix = "a" if fmt == "avif" else "w"
        return f"https://{prefix}{1 + mapped}.{IMG_DOMAIN}/{self.b}{shard}/{file_hash}.{fmt}"

def safe_name(value):
    value = re.sub(r'[\\/:*?"<>|\r\n\t]', " ", value)
    return re.sub(r"\s+", " ", value).strip(" .")[:140] or "hitomi_gallery"

def main():
    parser = argparse.ArgumentParser(description="Download a Hitomi.la gallery as a ZIP archive.")
    parser.add_argument("gallery", help="Hitomi.la gallery URL or gallery ID")
    parser.add_argument("-o", "--output", default="downloads")
    parser.add_argument("-t", "--threads", type=int, default=6)
    parser.add_argument("--format", choices=("webp", "avif"), default="webp")
    args = parser.parse_args()
    try:
        gid = gallery_id(args.gallery)
        info = parse_gallery(gid)
        files = info.get("files") or []
        if not isinstance(files, list) or not files:
            raise RuntimeError("Gallery metadata has no usable image list.")
        title = info.get("title") or info.get("japanese_title") or str(gid)
        raw_artists = info.get("artists") or []
        artists = []
        if isinstance(raw_artists, list):
            for item in raw_artists:
                name = (item.get("artist") or item.get("name")) if isinstance(item, dict) else item if isinstance(item, str) else None
                if name:
                    artists.append(str(name))
        prefix = f"[{', '.join(artists[:3])}] " if artists else ""
        name = safe_name(f"{prefix}{title} ({gid})")
        output = Path(args.output).expanduser().resolve()
        output.mkdir(parents=True, exist_ok=True)
        zip_path = output / f"{name}.zip"
        if zip_path.exists():
            print(f"Already downloaded: {zip_path}")
            return 0
        work = output / f"{name}.part"
        work.mkdir(parents=True, exist_ok=True)
        servers = ImageServers()
        servers.refresh()
        total = len(files)
        width = max(3, len(str(total)))
        threads = max(1, min(args.threads, 8))
        print(f"[{gid}] {title} — {total} pages", flush=True)

        def fetch(item):
            index, entry = item
            if not isinstance(entry, dict) or not entry.get("hash"):
                raise RuntimeError(f"Invalid image entry at page {index + 1}.")
            ext = "avif" if args.format == "avif" and entry.get("hasavif") else "webp"
            target = work / f"{index + 1:0{width}d}.{ext}"
            if target.exists() and target.stat().st_size:
                return
            image_url = servers.url(entry["hash"], ext)
            data = None
            last_error = None
            # Each image gets up to ten complete attempts. Keep the retry
            # budget per image so one bad CDN response cannot cancel the gallery.
            for attempt in range(10):
                try:
                    # Allow slow CDN responses enough time to finish downloading the image.
                    data = http_get(image_url, timeout=90, retries=1)
                    break
                except Exception as exc:
                    last_error = exc
                    if isinstance(exc, urllib.error.HTTPError):
                        if exc.code == 403:
                            # Hitomi periodically rotates its image-server routing.
                            try:
                                servers.refresh()
                                image_url = servers.url(entry["hash"], ext)
                            except Exception as refresh_error:
                                last_error = refresh_error
                        elif exc.code in (500, 502, 503, 504):
                            # Retry the same image through the other CDN edge.
                            alternate = "w2." if "w1." in image_url else "w1."
                            image_url = re.sub(r"[wa][12]\\.", alternate, image_url, count=1)
                    if attempt < 9:
                        delay = retry_delay(attempt, exc if isinstance(exc, urllib.error.HTTPError) else None)
                        time.sleep(delay)
            if data is None:
                raise RuntimeError(f"Page {index + 1} failed after 10 attempts: {last_error}") from last_error
            temp = target.with_suffix(target.suffix + ".tmp")
            temp.write_bytes(data)
            temp.replace(target)

        failures = []
        completed = 0
        with concurrent.futures.ThreadPoolExecutor(max_workers=threads) as pool:
            futures = {pool.submit(fetch, item): item[0] for item in enumerate(files)}
            for future in concurrent.futures.as_completed(futures):
                try:
                    future.result()
                except Exception as exc:
                    failures.append((futures[future] + 1, str(exc)))
                completed += 1
                print(f"\rProgress: {completed}/{total} tasks | {len(failures)} failed", end="", flush=True)
        print()

        # Package every image that succeeded. A few flaky CDN pages must not
        # discard an otherwise useful large gallery download.
        downloaded = []
        missing_pages = []
        for index in range(total):
            matches = [p for p in work.glob(f"{index + 1:0{width}d}.*")
                       if not p.name.endswith(".tmp") and p.is_file() and p.stat().st_size]
            if matches:
                downloaded.append(matches[0])
            else:
                missing_pages.append(index + 1)

        if not downloaded:
            for page_number, error in failures[:5]:
                print(f" - Page {page_number}: {error}", file=sys.stderr)
            raise RuntimeError(f"All {total} gallery images failed; there is no partial ZIP to send.")

        temp_zip = zip_path.with_suffix(".zip.part")
        with zipfile.ZipFile(temp_zip, "w", compression=zipfile.ZIP_STORED) as archive:
            for image_path in downloaded:
                archive.write(image_path, image_path.name)
            if missing_pages:
                manifest = (
                    f"Hitomi gallery {gid} — partial download\n"
                    f"Downloaded: {len(downloaded)}/{total} images\n"
                    f"Missing page numbers: {', '.join(map(str, missing_pages))}\n"
                    "Run the same gallery download again to retry missing pages.\n"
                )
                archive.writestr("MISSING PAGES.txt", manifest)
        temp_zip.replace(zip_path)
        shutil.rmtree(work, ignore_errors=True)

        if missing_pages:
            print(
                f"PARTIAL: {len(downloaded)}/{total} pages downloaded; "
                f"missing pages: {', '.join(map(str, missing_pages))}",
                flush=True,
            )
            for page_number, error in failures[:5]:
                print(f" - Page {page_number}: {error}", file=sys.stderr)
        else:
            print(f"Finished: {zip_path}")
        return 0
    except KeyboardInterrupt:
        print("Cancelled.", file=sys.stderr)
        return 130
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

if __name__ == "__main__":
    raise SystemExit(main())
