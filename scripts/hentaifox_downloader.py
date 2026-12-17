#!/usr/bin/env python3
"""Download one HentaiFox gallery with gallery-dl and package it as a ZIP."""
import re
import subprocess
import sys
import zipfile
import requests
from bs4 import BeautifulSoup
from pathlib import Path

from hentaifox_common import validate_gallery_url


def main():
    if len(sys.argv) not in (3, 4):
        raise SystemExit("Usage: hentaifox_downloader.py GALLERY_URL OUTPUT_DIR [GALLERY_TITLE]")

    url = validate_gallery_url(sys.argv[1])
    gallery_id = url.rstrip("/").rsplit("/", 1)[-1]
    root = Path(sys.argv[2]).resolve()
    root.mkdir(parents=True, exist_ok=True)
    target = root / "gallery"
    target.mkdir(exist_ok=True)

    command = [
        sys.executable, "-m", "gallery_dl",
        "--directory", str(target),
        "--no-mtime",
        url,
    ]
    print("Starting HentaiFox gallery download...", flush=True)
    try:
        proc = subprocess.run(
            command,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            timeout=7200,
        )
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError("HentaiFox download timed out after 2 hours.") from exc

    if proc.stdout:
        print(proc.stdout[-12000:], flush=True)
    if proc.returncode != 0:
        raise RuntimeError(
            "gallery-dl could not download this gallery. "
            "The site may have changed or may require an authenticated session."
        )

    files = sorted(path for path in target.rglob("*") if path.is_file())
    if not files:
        raise RuntimeError("gallery-dl completed but returned no image files.")

    title = (sys.argv[3] if len(sys.argv) >= 4 else "").strip()
    if not title:
        try:
            response = requests.get(url, headers={"User-Agent": "Mozilla/5.0"}, timeout=(15, 30))
            response.raise_for_status()
            soup = BeautifulSoup(response.text, "html.parser")
            node = soup.select_one(".g_title, h1, .gallery-title, title")
            title = node.get_text(" ", strip=True) if node else ""
        except Exception:
            title = ""
    title = " ".join(title.split())
    title = "".join("_" if ch in '<>:"/\\\\|?*' or ord(ch) < 32 else ch for ch in title).strip(" ._")
    title = re.sub(r'[<>:"/\\\\|?*\\x00-\\x1f]', "_", title).strip(" ._")
    if not title:
        title = "HentaiFox-" + re.sub(r"[^0-9]", "", gallery_id)
    archive = root / (title[:160] + ".zip")
    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_STORED) as output:
        for file in files:
            output.write(file, file.relative_to(target).as_posix())

    print("DONE: " + str(len(files)) + " image(s)", flush=True)
    print("ZIP: " + str(archive), flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print("ERROR: " + str(exc), file=sys.stderr)
        sys.exit(1)
