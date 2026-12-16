#!/usr/bin/env python3
"""Validate and download one HentaiFox gallery into a ZIP archive."""
import re, subprocess, sys, zipfile
from pathlib import Path
from urllib.parse import urljoin
import requests
from bs4 import BeautifulSoup
from hentaifox_common import validate_gallery_url, load_user_blocklist, is_blocked

HEADERS = {"User-Agent":"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36"}

def main():
    if len(sys.argv) != 3: raise SystemExit("Usage: hentaifox_downloader.py GALLERY_URL OUTPUT_DIR")
    url = validate_gallery_url(sys.argv[1]); root = Path(sys.argv[2]).resolve(); root.mkdir(parents=True, exist_ok=True)
    response = requests.get(url, headers=HEADERS, timeout=45); response.raise_for_status()
    soup = BeautifulSoup(response.text, "html.parser")
    title_node = soup.select_one("h1, .gallery-title, title")
    title = title_node.get_text(" ", strip=True) if title_node else ""
    tags = [x.get_text(" ", strip=True) for x in soup.select('a[href*="/tag/"], a[href*="/tags/"]')]
    metadata = " ".join([title] + tags)
    if not title or len(tags) == 0:
        raise RuntimeError("Gallery metadata was incomplete; refusing download because its content could not be safety-checked.")
    if is_blocked(metadata, user_terms=load_user_blocklist()):
        raise RuntimeError("Gallery blocked by the built-in safety filter or settings/hentaifox-blacklist.txt.")
    # Use gallery-dl's maintained HentaiFox extractor; it supports gallery URLs and handles image variants.
    target = root / "gallery"; target.mkdir(exist_ok=True)
    command = [sys.executable, "-m", "gallery_dl", "--directory", str(target), "--no-mtime", url]
    print("Starting HentaiFox gallery download...", flush=True)
    proc = subprocess.run(command, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=7200)
    if proc.stdout: print(proc.stdout[-12000:], flush=True)
    if proc.returncode != 0: raise RuntimeError("gallery-dl could not download this gallery. The site may require a logged-in account or may have changed its access rules.")
    files = [p for p in target.rglob("*") if p.is_file()]
    if not files: raise RuntimeError("gallery-dl completed but returned no image files.")
    safe = re.sub(r'[^A-Za-z0-9._ -]+', '', title).strip(" .")[:90] or "HentaiFox-Gallery"
    archive = root / (safe + ".zip")
    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_STORED) as z:
        for file in sorted(files): z.write(file, file.relative_to(target).as_posix())
    print("DONE: " + str(len(files)) + " image(s)")
    print("ZIP: " + str(archive))

if __name__ == "__main__":
    try: main()
    except Exception as exc: print("ERROR: " + str(exc), file=sys.stderr); sys.exit(1)
