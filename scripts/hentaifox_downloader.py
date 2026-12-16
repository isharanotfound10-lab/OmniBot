#!/usr/bin/env python3
"""Download one HentaiFox gallery with gallery-dl and package it as a ZIP."""
import re
import subprocess
import sys
import zipfile
from pathlib import Path

from hentaifox_common import validate_gallery_url


def main():
    if len(sys.argv) != 3:
        raise SystemExit("Usage: hentaifox_downloader.py GALLERY_URL OUTPUT_DIR")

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

    archive = root / ("HentaiFox-" + re.sub(r"[^0-9]", "", gallery_id) + ".zip")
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
