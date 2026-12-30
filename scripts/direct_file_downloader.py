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
import time
from pathlib import Path
from urllib.parse import unquote, urlparse

import requests

USER_AGENT = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
              "AppleWebKit/537.36 (KHTML, like Gecko) "
              "Chrome/131.0.0.0 Safari/537.36")
MEDIA_EXTENSIONS = {".mp4", ".m4v", ".mkv", ".webm", ".mov", ".avi", ".mp3", ".m4a", ".aac", ".ogg", ".opus", ".wav", ".flac", ".zip", ".rar", ".7z", ".pdf"}
MAX_CONNECTIONS = 128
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
    # URL path segments are percent-encoded; decode before exposing the
    # suggested filename to WhatsApp (e.g. "Episode%201.mp4" -> "Episode 1.mp4").
    name = unquote(name)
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
        f"{content_type or 'unknown content type'}). The host may be rejecting automated requests or requiring a different request context."
    )


def html_filename(filename: str) -> str:
    if Path(filename).suffix.lower() not in (".html", ".htm"):
        filename = f"{filename}.html" if Path(filename).suffix else f"{filename or 'index'}.html"
    return filename


def request_with_retry(session: requests.Session, url: str, **kwargs) -> requests.Response:
    """Retry transient HTTP/network failures without hiding persistent host outages."""
    retry_statuses = {429, 500, 502, 503, 504}
    last_error = None
    for attempt in range(4):
        response = None
        try:
            response = session.get(url, **kwargs)
            if response.status_code not in retry_statuses or attempt == 3:
                return response
            retry_after = response.headers.get("Retry-After", "")
            response.close()
            try:
                delay = min(10.0, max(0.0, float(retry_after)))
            except (TypeError, ValueError):
                delay = min(8.0, 1.0 * (2 ** attempt))
            time.sleep(delay)
        except requests.RequestException as exc:
            last_error = exc
            if response is not None:
                response.close()
            if attempt == 3:
                raise
            time.sleep(min(8.0, 1.0 * (2 ** attempt)))
    if last_error is not None:
        raise last_error
    raise RuntimeError("The download host remained unavailable after retries.")


def download_single_response(session: requests.Session, url: str, destination: Path) -> str:
    response = request_with_retry(session, url, stream=True, timeout=(20, 180), allow_redirects=True)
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


class BrowserRedirectSession(requests.Session):
    """Add a browser-like Referer when following redirects, unless caller supplied one."""

    def rebuild_auth(self, prepared_request, response):
        super().rebuild_auth(prepared_request, response)
        if "Referer" in prepared_request.headers:
            return
        source = urlparse(response.request.url)
        target = urlparse(prepared_request.url)
        if (source.scheme, source.netloc) == (target.scheme, target.netloc):
            referer = response.request.url
        else:
            # Match the common strict-origin-when-cross-origin browser policy;
            # don't leak signed query strings to a different host.
            referer = f"{source.scheme}://{source.netloc}/"
        prepared_request.headers["Referer"] = referer



def safe_download_filename(name: str) -> str:
    name = Path(name or "download.bin").name
    name = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "_", name).strip(" .")
    return name[:180] or "download.bin"


def download_with_browser(url: str, output_dir: Path,
                          referer: str | None = None,
                          cookies: list[dict] | None = None) -> dict:
    """Retry a failed HTTP download through a real headless Chromium navigation."""
    validate_public_url(url)
    try:
        from playwright.sync_api import sync_playwright
    except ImportError as exc:
        raise RuntimeError(
            "Chromium fallback is unavailable because Playwright is not installed."
        ) from exc

    output_dir.mkdir(parents=True, exist_ok=True)
    browser = None
    destination: Path | None = None
    browser_download = None
    final_response = None
    navigation_error = None

    def guard_public_requests(route):
        # Apply the same SSRF protection to every browser request and redirect,
        # not just the original URL.
        try:
            validate_public_url(route.request.url)
            route.continue_()
        except Exception:
            route.abort()

    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(
                headless=True,
                args=["--no-sandbox", "--disable-dev-shm-usage"]
            )
            context = browser.new_context(
                accept_downloads=True,
                user_agent=USER_AGENT,
                extra_http_headers={
                    "Accept": "*/*",
                    "Accept-Language": "en-US,en;q=0.9",
                    **({"Referer": referer} if referer else {})
                },
                service_workers="block"
            )
            if cookies:
                context.add_cookies(cookies)
            context.route("**/*", guard_public_requests)
            page = context.new_page()
            downloads = []
            page.on("download", lambda item: downloads.append(item))

            try:
                final_response = page.goto(
                    url, wait_until="commit", timeout=90_000
                )
            except Exception as exc:
                # Chromium reports navigation-aborted for a normal attachment
                # download; the download event is the authoritative signal.
                navigation_error = exc

            if not downloads:
                # Some hosts initiate a download only after a browser-style
                # anchor click. Register the download waiter BEFORE clicking;
                # waiting after the click can miss the event and leave a
                # pending Playwright future when navigation closes the page.
                try:
                    with page.expect_download(timeout=15_000) as download_info:
                        page.evaluate(
                            """target => {
                                const link = document.createElement('a');
                                link.href = target;
                                link.download = '';
                                link.rel = 'noopener';
                                document.body.appendChild(link);
                                link.click();
                                link.remove();
                            }""",
                            url
                        )
                    downloads.append(download_info.value)
                except Exception as exc:
                    # A page/context closing during the attempt is a normal
                    # fallback failure; surface a concise error instead of
                    # leaving an un-awaited event future behind.
                    navigation_error = navigation_error or exc

            if downloads:
                browser_download = downloads[0]
            else:
                response_type = ""
                final_url = url
                if final_response is not None:
                    response_type = final_response.headers.get("content-type", "")
                    final_url = final_response.url
                validate_public_url(final_url)
                raise RuntimeError(
                    "Chromium opened the URL but the server did not start a file "
                    "download. It may have returned a webpage/player instead of "
                    "a downloadable file."
                ) from navigation_error

            suggested = safe_download_filename(
                browser_download.suggested_filename
            )
            destination = output_dir / suggested
            browser_download.save_as(str(destination))
            failure = browser_download.failure()
            if failure:
                raise RuntimeError(f"Chromium download failed: {failure}")

            if not destination.is_file() or destination.stat().st_size == 0:
                raise RuntimeError("Chromium produced an empty download.")

            with destination.open("rb") as downloaded_file:
                sample = downloaded_file.read(4096)
            content_type = ""
            if final_response is not None:
                content_type = final_response.headers.get("content-type", "")
            if is_html_response(content_type, sample):
                if looks_like_media_url(url):
                    raise RuntimeError(
                        "Chromium received an HTML page instead of the requested media file."
                    )
                suggested = html_filename(suggested)
                renamed = output_dir / suggested
                if renamed != destination:
                    destination.rename(renamed)
                    destination = renamed
                content_type = "text/html"
            elif not content_type:
                content_type = "application/octet-stream"

            size = destination.stat().st_size
            return {
                "path": str(destination.resolve()),
                "filename": destination.name,
                "size": size,
                "mimetype": content_type.split(";", 1)[0].strip()
                    or "application/octet-stream"
            }
    except Exception:
        if destination is not None:
            try:
                destination.unlink(missing_ok=True)
            except OSError:
                pass
        raise
    finally:
        if browser is not None:
            try:
                browser.close()
            except Exception:
                pass


def download_with_fallback(url: str, output_dir: Path,
                           connections: int = MAX_CONNECTIONS,
                           referer: str | None = None,
                           cookies: list[dict] | None = None) -> dict:
    """Use the fast requests downloader first; retry with Chromium on failure."""
    try:
        return download(url, output_dir, connections, referer, cookies)
    except Exception as normal_error:
        print(
            "BROWSER_FALLBACK:Normal download failed; retrying with Chromium.",
            flush=True
        )
        try:
            return download_with_browser(url, output_dir, referer, cookies)
        except Exception as browser_error:
            raise RuntimeError(
                "Normal download failed: "
                f"{str(normal_error)[:350]}. "
                "Chromium fallback failed: "
                f"{str(browser_error)[:650]}"
            ) from browser_error


def make_session(cookies: list[dict] | None = None) -> requests.Session:
    session = BrowserRedirectSession()
    session.headers.update({
        "User-Agent": USER_AGENT,
        "Accept": "*/*",
        "Accept-Encoding": "identity",
        "Accept-Language": "en-US,en;q=0.9",
        "Connection": "keep-alive",
        "DNT": "1",
    })
    for cookie in cookies or []:
        if not isinstance(cookie, dict) or not cookie.get("name") or cookie.get("value") is None:
            continue
        domain = str(cookie.get("domain") or "").lstrip(".")
        if domain and re.fullmatch(r"[A-Za-z0-9.-]+", domain):
            session.cookies.set(str(cookie["name"]), str(cookie["value"]), domain=domain,
                                path=str(cookie.get("path") or "/"), secure=bool(cookie.get("secure")))
    return session


def download(url: str, output_dir: Path, connections: int = MAX_CONNECTIONS, referer: str | None = None, cookies: list[dict] | None = None) -> dict:
    """Fetch normally first, then use parallel ranges only after verifying support."""
    validate_public_url(url)
    output_dir.mkdir(parents=True, exist_ok=True)
    session = make_session(cookies)
    if referer:
        validate_public_url(referer)
        session.headers["Referer"] = referer

    destination: Path | None = None
    response: requests.Response | None = None

    def inspect_response(item: requests.Response) -> tuple[str, str, bytes, object]:
        item.raise_for_status()
        validate_response_urls(item)
        kind = item.headers.get("Content-Type", "application/octet-stream").split(";")[0].strip()
        name = filename_from_response(item)
        iterator = item.iter_content(chunk_size=1024 * 1024)
        first = next(iterator, b"")
        return kind, name, first, iterator

    def save_stream(item: requests.Response, iterator, first: bytes, path: Path,
                    kind: str, total: int | None = None) -> None:
        written = 0
        with path.open("wb") as output:
            if first:
                output.write(first)
                written += len(first)
            for block in iterator:
                if block:
                    output.write(block)
                    written += len(block)
                    emit_progress(written, total)
        if written == 0:
            raise RuntimeError("The server returned an empty response.")
        if total is not None and written != total:
            raise RuntimeError(
                f"The download was incomplete ({written} of {total} bytes received)."
            )

    try:
        # A normal GET is deliberate: some download hosts reject or alter Range
        # requests even though a browser's ordinary download request succeeds.
        response = request_with_retry(
            session, url, stream=True, timeout=(20, 180), allow_redirects=True
        )
        kind, filename, first, iterator = inspect_response(response)
        if is_html_response(kind, first):
            if looks_like_media_url(url):
                raise html_response_error(response, kind)
            kind = "text/html"
            filename = html_filename(filename)
            destination = output_dir / filename
            save_stream(response, iterator, first, destination, kind)
            size = destination.stat().st_size
            return {"path": str(destination.resolve()), "filename": filename,
                    "size": size, "mimetype": kind}

        destination = output_dir / filename
        length_header = response.headers.get("Content-Length", "")
        try:
            total = int(length_header) if length_header else None
        except ValueError:
            total = None

        # Small files are faster as a single stream; don't pay for extra requests.
        if not total or total <= CHUNK_BYTES:
            save_stream(response, iterator, first, destination, kind, total)
        else:
            range_supported = "bytes" in response.headers.get("Accept-Ranges", "").lower()
            response.close()
            response = None

            # If the server doesn't advertise ranges, verify with a tiny probe.
            # If it ignores the probe and returns 200, that response is the full file.
            if not range_supported:
                probe = None
                try:
                    probe = request_with_retry(
                        session, url, headers={"Range": "bytes=0-0"}, stream=True,
                        timeout=(20, 90), allow_redirects=True
                    )
                    probe.raise_for_status()
                    validate_response_urls(probe)
                    if probe.status_code == 206:
                        match = re.fullmatch(
                            r"bytes\s+0-0/(\d+)",
                            probe.headers.get("Content-Range", "").strip(), re.I
                        )
                        if match:
                            total = int(match.group(1))
                            range_supported = True
                        else:
                            probe.close()
                    elif probe.status_code == 200:
                        kind, probe_name, first, iterator = inspect_response(probe)
                        if is_html_response(kind, first):
                            if looks_like_media_url(url):
                                raise html_response_error(probe, kind)
                            kind = "text/html"
                            filename = html_filename(probe_name)
                            destination = output_dir / filename
                        else:
                            filename = probe_name
                        save_stream(probe, iterator, first, destination, kind,
                                    int(probe.headers["Content-Length"])
                                    if probe.headers.get("Content-Length", "").isdigit()
                                    else None)
                        probe.close()
                        size = destination.stat().st_size
                        return {"path": str(destination.resolve()), "filename": filename,
                                "size": size, "mimetype": kind}
                    else:
                        probe.close()
                except Exception:
                    # A failed probe is not fatal; retry with a plain full GET below.
                    range_supported = False
                    if probe is not None:
                        probe.close()
                finally:
                    if probe is not None:
                        probe.close()

            if range_supported:
                ranges = [
                    (offset, min(total - 1, offset + CHUNK_BYTES - 1))
                    for offset in range(0, total, CHUNK_BYTES)
                ]
                temp_dir = Path(tempfile.mkdtemp(
                    prefix=".omnibot-download-", dir=output_dir
                ))

                def fetch_range(item: tuple[int, int]) -> tuple[int, Path]:
                    begin, finish = item
                    local = make_session(cookies)
                    if referer:
                        local.headers["Referer"] = referer
                    try:
                        part_response = request_with_retry(
                            local, url, headers={"Range": f"bytes={begin}-{finish}"},
                            stream=True, timeout=(20, 180), allow_redirects=True
                        )
                        try:
                            part_response.raise_for_status()
                            validate_response_urls(part_response)
                            expected = f"bytes {begin}-{finish}/{total}"
                            actual = part_response.headers.get("Content-Range", "").strip()
                            if (part_response.status_code != 206 or
                                    actual.lower() != expected.lower()):
                                raise RuntimeError(
                                    "The server did not consistently honor byte-range requests."
                                )
                            part_path = temp_dir / f"{begin:016d}.part"
                            written = 0
                            with part_path.open("wb") as output:
                                for block in part_response.iter_content(1024 * 1024):
                                    if block:
                                        output.write(block)
                                        written += len(block)
                            if written != finish - begin + 1:
                                part_path.unlink(missing_ok=True)
                                raise RuntimeError("A parallel download segment was incomplete.")
                            return begin, part_path
                        finally:
                            part_response.close()
                    finally:
                        local.close()

                try:
                    # Keep successful chunks on disk. If a host starts returning
                    # 429/503 under load, retry only the failed chunks with fewer
                    # simultaneous connections instead of throwing away progress.
                    completed = {}
                    pending = list(ranges)
                    workers = min(connections, len(ranges))
                    max_rounds = 6
                    for round_number in range(max_rounds):
                        if not pending:
                            break
                        failed = []
                        round_done = 0
                        with concurrent.futures.ThreadPoolExecutor(
                            max_workers=max(1, workers)
                        ) as pool:
                            future_items = {
                                pool.submit(fetch_range, item): item for item in pending
                            }
                            for future in concurrent.futures.as_completed(future_items):
                                item = future_items[future]
                                try:
                                    begin, part_path = future.result()
                                    completed[begin] = part_path
                                    round_done += part_path.stat().st_size
                                    emit_progress(
                                        sum(path.stat().st_size for path in completed.values()),
                                        total
                                    )
                                except Exception:
                                    failed.append(item)
                        pending = failed
                        if pending:
                            workers = max(1, workers // 2)
                            time.sleep(min(8, 2 ** round_number))

                    if pending:
                        # Only use the single-stream fallback after adaptive
                        # range retries are exhausted; completed chunks are retained
                        # until the fallback has succeeded.
                        fallback_path = temp_dir / "fallback.download"
                        kind = download_single_response(session, url, fallback_path)
                        if kind == "text/html":
                            filename = html_filename(filename)
                            destination = output_dir / filename
                        shutil.move(str(fallback_path), str(destination))
                    else:
                        with destination.open("wb") as output:
                            for begin, _ in ranges:
                                part_path = completed[begin]
                                with part_path.open("rb") as source:
                                    shutil.copyfileobj(source, output, 1024 * 1024)
                        if destination.stat().st_size != total:
                            raise RuntimeError(
                                "The assembled file size did not match Content-Range."
                            )
                finally:
                    shutil.rmtree(temp_dir, ignore_errors=True)
            else:
                # Range support is absent or inconsistent: use a clean normal GET.
                kind = download_single_response(session, url, destination)
                if kind == "text/html":
                    filename = html_filename(filename)
                    renamed = output_dir / filename
                    if renamed != destination:
                        destination.rename(renamed)
                        destination = renamed

        size = destination.stat().st_size
        if not size:
            raise RuntimeError("The server returned an empty file.")
        return {"path": str(destination.resolve()), "filename": filename,
                "size": size, "mimetype": kind}
    except Exception:
        if destination is not None:
            try:
                destination.unlink(missing_ok=True)
            except OSError:
                pass
        raise
    finally:
        if response is not None:
            response.close()
        session.close()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("url")
    parser.add_argument("-o", "--output", required=True)
    parser.add_argument("--connections", type=int, default=MAX_CONNECTIONS)
    parser.add_argument("--referer", help="Optional public source-page URL sent as the HTTP Referer")
    parser.add_argument("--cookies-json", help="JSON array of cookies scoped to the selected media URL")\n    parser.add_argument("--cookies-file", help="Path to a temporary JSON cookie file (keeps secrets out of process arguments)")
    args = parser.parse_args()
    if not 1 <= args.connections <= MAX_CONNECTIONS:
        parser.error("--connections must be between 1 and 128")
    try:
        if args.cookies_json and args.cookies_file:\n            raise ValueError("Use only one cookie input option.")\n        cookies = (json.loads(Path(args.cookies_file).read_text(encoding="utf-8"))\n                   if args.cookies_file else (json.loads(args.cookies_json) if args.cookies_json else None))
        if cookies is not None and not isinstance(cookies, list):
            raise ValueError("--cookies-json must contain a JSON array.")
        result = download_with_fallback(args.url, Path(args.output), args.connections, args.referer, cookies)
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
