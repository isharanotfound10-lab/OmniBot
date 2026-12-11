#!/usr/bin/env python3
"""Download a direct HTTP(S) file URL, using byte ranges when supported."""
from __future__ import annotations

import argparse
import concurrent.futures
import email.message
import ipaddress
import json
import os
import re
import shutil
import socket
import sys
import tempfile
import threading
from pathlib import Path
from urllib.parse import unquote, urlparse

import requests

USER_AGENT = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
              "AppleWebKit/537.36 (KHTML, like Gecko) "
              "Chrome/131.0.0.0 Safari/537.36")
MEDIA_EXTENSIONS = {".mp4", ".m4v", ".mkv", ".webm", ".mov", ".avi", ".mp3", ".m4a", ".aac", ".ogg", ".opus", ".wav", ".flac", ".zip", ".rar", ".7z", ".pdf"}
MAX_CONNECTIONS = 32
CHUNK_BYTES = 8 * 1024 * 1024
PRINT_LOCK = threading.Lock()


def validate_public_url(url: str) -> None:
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise ValueError("Only public HTTP or HTTPS direct-download URLs are supported.")
    host = parsed.hostname
    try:
        addresses = {ipaddress.ip_address(host)}
    except ValueError:
        try:
            addresses = {ipaddress.ip_address(item[4][0]) for item in socket.getaddrinfo(host, None)}
        except socket.gaierror as exc:
            raise ValueError(f"Could not resolve download host: {host}") from exc
    for address in addresses:
        if (address.is_private or address.is_loopback or address.is_link_local or
                address.is_multicast or address.is_reserved or address.is_unspecified):
            raise ValueError("The URL resolves to a non-public network address and was blocked.")


def validate_response_urls(response: requests.Response) -> None:
    for item in [*response.history, response]:
        validate_public_url(item.url)


def filename_from_response(response: requests.Response) -> str:
    header = response.headers.get("Content-Disposition", "")
    message = email.message.Message()
    message["content-disposition"] = header
    name = message.get_filename()
    if name:
        name = unquote(name)
    if not name:
        name = Path(urlparse(response.url).path).name
    name = Path(name or "download.bin").name
    name = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "_", name).strip(" .")
    return name[:180] or "download.bin"


def is_html_response(content_type: str, sample: bytes) -> bool:
    if "text/html" in (content_type or "").lower():
        return True
    probe = sample.lstrip().lower()[:1024]
    return (probe.startswith(b"<!doctype html") or probe.startswith(b"<html") or
            (probe.startswith(b"<?xml") and b"<html" in probe))


def looks_like_media_url(url: str) -> bool:
    return Path(urlparse(url).path).suffix.lower() in MEDIA_EXTENSIONS


def html_response_error(response: requests.Response, content_type: str) -> RuntimeError:
    return RuntimeError(
        f"Expected a file, but the server returned HTML ({response.status_code}, "
        f"{content_type or 'unknown content type'}). The host may require a browser "
        "session, cookies, or a page-specific Referer."
    )


def html_filename(filename: str) -> str:
    if Path(filename).suffix.lower() not in (".html", ".htm"):
        filename = f"{filename}.html" if Path(filename).suffix else f"{filename or 'index'}.html"
    return filename


def download_single_response(session: requests.Session, url: str, destination: Path) -> str:
    response = session.get(url, stream=True, timeout=(20, 180), allow_redirects=True)
    try:
        response.raise_for_status()
        validate_response_urls(response)
        content_type = response.headers.get("Content-Type", "application/octet-stream").split(";")[0].strip()
        sample = next(response.iter_content(chunk_size=4096), b"")
        if is_html_response(content_type, sample):
            if looks_like_media_url(url):
                raise html_response_error(response, content_type)
            content_type = "text/html"
        with destination.open("wb") as output:
            if sample:
                output.write(sample)
            done = len(sample)
            for block in response.iter_content(1024 * 1024):
                if block:
                    output.write(block)
                    done += len(block)
                    emit_progress(done, None)
        if not done:
            raise RuntimeError("The server returned an empty response.")
        return content_type
    finally:
        response.close()


def emit_progress(done: int, total: int | None) -> None:
    with PRINT_LOCK:
        if total:
            percent = min(100, done * 100 // total)
            print(f"PROGRESS:{percent}:{done}:{total}", flush=True)
        else:
            print(f"PROGRESS:0:{done}:0", flush=True)


def make_session() -> requests.Session:
    session = requests.Session()
    session.headers.update({
        "User-Agent": USER_AGENT,
        "Accept": "*/*",
        "Accept-Encoding": "identity",
        "Accept-Language": "en-US,en;q=0.9",
        "Connection": "keep-alive",
        "DNT": "1",
    })
    return session


def download(url: str, output_dir: Path, connections: int = MAX_CONNECTIONS, referer: str | None = None) -> dict:
    validate_public_url(url)
    output_dir.mkdir(parents=True, exist_ok=True)
    session = make_session()
    if referer:
        validate_public_url(referer)
        session.headers["Referer"] = referer
    probe = session.get(url, headers={"Range": "bytes=0-4095"}, stream=True,
                        timeout=(20, 90), allow_redirects=True)
    try:
        probe.raise_for_status()
        validate_response_urls(probe)
        content_type = probe.headers.get("Content-Type", "application/octet-stream").split(";")[0].strip()
        filename = filename_from_response(probe)
        sample = next(probe.iter_content(chunk_size=4096), b"")
        is_html = is_html_response(content_type, sample)
        if is_html and looks_like_media_url(url):
            # Retry once with browser-like headers and the source site's origin
            # as Referer. Never treat an HTML challenge page as the media file.
            probe.close()
            parsed = urlparse(url)
            session.headers.setdefault("Referer", f"{parsed.scheme}://{parsed.netloc}/")
            probe = session.get(url, headers={"Range": "bytes=0-4095"}, stream=True,
                                timeout=(20, 90), allow_redirects=True)
            probe.raise_for_status()
            validate_response_urls(probe)
            content_type = probe.headers.get("Content-Type", "application/octet-stream").split(";")[0].strip()
            filename = filename_from_response(probe)
            sample = next(probe.iter_content(chunk_size=4096), b"")
            is_html = is_html_response(content_type, sample)
            if is_html:
                raise html_response_error(probe, content_type)
        if is_html:
            content_type = "text/html"
            filename = html_filename(filename)
        content_range = probe.headers.get("Content-Range", "")
        range_match = re.fullmatch(r"bytes\s+(\d+)-(\d+)/(\d+)", content_range.strip(), re.I)
        destination = output_dir / filename

        if probe.status_code == 206 and not range_match:
            raise RuntimeError("The server returned a malformed byte-range response.")
        if probe.status_code == 206 and range_match:
            start, end, total = map(int, range_match.groups())
            if start != 0 or end < start or total <= end:
                raise RuntimeError("The server returned an invalid byte-range response.")
            probe.close()
            ranges = [(offset, min(total - 1, offset + CHUNK_BYTES - 1))
                      for offset in range(0, total, CHUNK_BYTES)]
            temp_dir = Path(tempfile.mkdtemp(prefix=".omnibot-download-", dir=output_dir))
            try:
                def fetch_range(item: tuple[int, int]) -> tuple[int, Path]:
                    begin, finish = item
                    validate_public_url(url)
                    local = make_session()
                    if referer:
                        local.headers["Referer"] = referer
                    try:
                        response = local.get(url, headers={"Range": f"bytes={begin}-{finish}"},
                                             stream=True, timeout=(20, 180), allow_redirects=True)
                        try:
                            response.raise_for_status()
                            validate_response_urls(response)
                            expected = f"bytes {begin}-{finish}/{total}"
                            if response.status_code != 206 or response.headers.get("Content-Range", "").lower() != expected.lower():
                                raise RuntimeError("The server stopped honoring byte-range downloads.")
                            part = temp_dir / f"{begin:016d}.part"
                            written = 0
                            with part.open("wb") as output:
                                for block in response.iter_content(1024 * 1024):
                                    if block:
                                        output.write(block)
                                        written += len(block)
                            if written != finish - begin + 1:
                                raise RuntimeError("A parallel download segment was incomplete.")
                            return begin, part
                        finally:
                            response.close()
                    finally:
                        local.close()

                try:
                    done = 0
                    with concurrent.futures.ThreadPoolExecutor(max_workers=min(connections, len(ranges))) as pool:
                        futures = [pool.submit(fetch_range, item) for item in ranges]
                        parts = []
                        for future in concurrent.futures.as_completed(futures):
                            begin, part = future.result()
                            parts.append((begin, part))
                            done += part.stat().st_size
                            emit_progress(done, total)
                    with destination.open("wb") as output:
                        for _, part in sorted(parts):
                            with part.open("rb") as source:
                                shutil.copyfileobj(source, output, 1024 * 1024)
                    if destination.stat().st_size != total:
                        raise RuntimeError("The completed file size did not match the server's Content-Range.")
                except Exception:
                    # A flaky or partially compatible range server gets a normal
                    # single-connection retry instead of failing the whole command.
                    destination.unlink(missing_ok=True)
                    content_type = download_single_response(session, url, destination)
                    if content_type == "text/html":
                        filename = html_filename(filename)
                        renamed = output_dir / filename
                        if renamed != destination:
                            destination.rename(renamed)
                            destination = renamed
            finally:
                shutil.rmtree(temp_dir, ignore_errors=True)
        else:
            # The server ignored Range or did not advertise a usable total.
            # The original response is still the full 200 response; save it once.
            done = len(sample)
            with destination.open("wb") as output:
                if sample:
                    output.write(sample)
                for block in probe.iter_content(1024 * 1024):
                    if block:
                        output.write(block)
                        done += len(block)
                        emit_progress(done, None)
            if done == 0:
                raise RuntimeError("The server returned an empty response.")
        size = destination.stat().st_size
        if not size:
            raise RuntimeError("The server returned an empty file.")
        return {"path": str(destination.resolve()), "filename": filename,
                "size": size, "mimetype": content_type or "application/octet-stream"}
    except Exception:
        try:
            if "destination" in locals():
                destination.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    finally:
        probe.close()
        session.close()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("url")
    parser.add_argument("-o", "--output", required=True)
    parser.add_argument("--connections", type=int, default=MAX_CONNECTIONS)
    parser.add_argument("--referer", help="Optional public source-page URL sent as the HTTP Referer")
    args = parser.parse_args()
    if not 1 <= args.connections <= MAX_CONNECTIONS:
        parser.error("--connections must be between 1 and 32")
    try:
        result = download(args.url, Path(args.output), args.connections, args.referer)
        print("RESULT:" + json.dumps(result, ensure_ascii=False), flush=True)
        return 0
    except KeyboardInterrupt:
        print("ERROR:Download cancelled.", file=sys.stderr)
        return 130
    except Exception as exc:
        print("ERROR:" + str(exc), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
