#!/usr/bin/env python3
"""Hentai2Read series downloader, adapted from the supplied downloader script."""
from __future__ import annotations
import concurrent.futures, json, re, sys, time, zipfile
from pathlib import Path
from urllib.parse import urljoin, urlparse
import requests
from bs4 import BeautifulSoup

HOST = "hentai2read.com"
EXTS = (".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif")
SESSION = requests.Session()
SESSION.headers.update({"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36", "Accept": "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8"})

def get(url, stream=False):
    last_error = None
    for attempt in range(1, 4):
        response = None
        try:
            response = SESSION.get(url, timeout=(15, 50), stream=stream)
            response.raise_for_status()
            return response
        except requests.RequestException as exc:
            last_error = exc
            if response is not None:
                response.close()
            if attempt < 3:
                time.sleep(attempt * 1.5)
    raise RuntimeError(f"Request failed after 3 attempts: {last_error}")

def clean(value):
    value = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "", str(value))
    return re.sub(r"\s+", " ", value).strip(" .-_")[:100] or "Series"

def validate(url):
    p = urlparse(url)
    h = (p.hostname or "").lower()
    if p.scheme not in ("http", "https") or not (h == HOST or h.endswith("." + HOST)):
        raise ValueError("Only hentai2read.com URLs are accepted.")
    return url

def payload(html):
    soup = BeautifulSoup(html, "html.parser")
    node = soup.select_one("script[data-page='app'], script[data-page]")
    if node:
        raw = node.get("data-page") or node.string or node.get_text()
        try: return json.loads(raw)
        except (ValueError, TypeError): pass
    m = re.search(r'<script[^>]*data-page=["\']app["\'][^>]*>(.*?)</script>', html, re.I | re.S)
    if m:
        try: return json.loads(m.group(1))
        except ValueError: pass
    return {}

def props(data):
    p = data.get("props", {})
    return p if isinstance(p, dict) else {}

def chapters(html, page_url):
    data = payload(html); found = []
    for item in props(data).get("chapters", []) if isinstance(props(data).get("chapters"), list) else []:
        if not isinstance(item, dict): continue
        href = item.get("url") or item.get("href")
        if not isinstance(href, str) or not href.strip(): continue
        url = urljoin(page_url, href.strip())
        label = str(item.get("title") or item.get("name") or "")
        if item.get("number") not in (None, ""): label = f"Ch. {item['number']} - {label}".strip(" -")
        found.append((url, label or url.rstrip("/").split("/")[-1]))
    if not found:
        soup = BeautifulSoup(html, "html.parser")
        for a in soup.select('li[id^="chapter-"] a, a[href*="/doujinshi/"]'):
            href = a.get("href")
            if href:
                url = urljoin(page_url, href)
                if url.rstrip("/") != page_url.rstrip("/"):
                    found.append((url, a.get_text(" ", strip=True) or url.rstrip("/").split("/")[-1]))
    unique = {}
    for url, label in found: unique[url.split("#", 1)[0]] = label
    result = list(unique.items())
    def key(item):
        m = re.search(r"(?:ch(?:apter)?\.?\s*)?(\d+(?:\.\d+)?)", item[1], re.I)
        return (0, float(m.group(1))) if m else (1, item[1].lower())
    if result and all(key(x)[0] == 0 for x in result): result.sort(key=key)
    else: result.reverse()
    return result

def collect(value, out):
    if isinstance(value, str):
        v = value.strip().replace("\\/", "/")
        if v.startswith(("https://", "http://", "//", "/")): out.append(v)
    elif isinstance(value, list):
        for x in value: collect(x, out)
    elif isinstance(value, dict):
        for k, v in value.items():
            if k.lower() in {"images","avif","image","imageurl","image_url","src","url","pages","page"} or isinstance(v, (dict,list)):
                collect(v, out)

def reader_images(html, chapter_url):
    data = payload(html); p = props(data); raw = []
    for key in ("images", "avif"):
        if isinstance(p.get(key), list) and p[key]:
            collect(p[key], raw)
            if raw: break
    if not raw: collect(data, raw)
    urls = []
    for value in raw:
        u = urljoin(chapter_url, value.strip()); parsed = urlparse(u)
        if parsed.scheme in ("http","https") and parsed.hostname and parsed.path.lower().endswith(EXTS):
            urls.append(u)
    if not urls:
        soup = BeautifulSoup(html, "html.parser")
        for img in soup.select("#arf-reader img, .reader img, img"):
            src = img.get("data-src") or img.get("data-lazy-src") or img.get("data-original") or img.get("src")
            if src and not src.startswith("data:"):
                u = urljoin(chapter_url, src); parsed = urlparse(u)
                if parsed.scheme in ("http","https") and parsed.hostname and parsed.path.lower().endswith(EXTS): urls.append(u)
    return list(dict.fromkeys(urls))

def chapter_data(url):
    html = get(url).text; data = payload(html); p = props(data)
    chapter = p.get("chapter") if isinstance(p.get("chapter"), dict) else {}
    soup = BeautifulSoup(html, "html.parser")
    title = chapter.get("title") or (soup.select_one("h1, title").get_text(" ", strip=True) if soup.select_one("h1, title") else urlparse(url).path.rstrip("/").split("/")[-1])
    return clean(title), reader_images(html, url)

def download_one(job):
    index, url, dest = job; target = None
    try:
        r = get(url, stream=True); ctype = r.headers.get("content-type", "").lower()
        suffix = Path(urlparse(url).path).suffix.lower()
        if suffix not in EXTS:
            suffix = {"image/jpeg":".jpg","image/png":".png","image/webp":".webp","image/gif":".gif","image/avif":".avif"}.get(ctype.split(";",1)[0], ".img")
        if not ctype.startswith("image/") and suffix == ".img": return index, False, "not an image response"
        target = dest / f"{index:03d}{suffix}"
        with target.open("wb") as f:
            for chunk in r.iter_content(131072):
                if chunk: f.write(chunk)
        if not target.stat().st_size: target.unlink(missing_ok=True); return index, False, "empty response"
        return index, True, target.name
    except Exception as e:
        if target: target.unlink(missing_ok=True)
        return index, False, str(e)

def main():
    if len(sys.argv) < 3: raise SystemExit("Usage: downloader.py URL OUTPUT_DIR")
    series_url = validate(sys.argv[1]); root = Path(sys.argv[2]).resolve(); root.mkdir(parents=True, exist_ok=True)
    print("Fetching series page...", flush=True)
    html = get(series_url).text; data = payload(html); manga = props(data).get("manga", {})
    soup = BeautifulSoup(html, "html.parser"); node = soup.select_one("h1, title")
    title_value = (manga.get("title") or manga.get("name")) if isinstance(manga, dict) else None
    title = clean(title_value or (node.get_text(" ",strip=True) if node else "") or urlparse(series_url).path.rstrip("/").split("/")[-1])
    listing = chapters(html, series_url)
    if not listing: raise RuntimeError("No chapters found; Hentai2Read page structure may have changed.")
    print(f"Found {len(listing)} chapter(s): {title}", flush=True)
    work = root / (title + "_files"); work.mkdir(exist_ok=True)
    failures=[]; total=0
    for n,(url,label) in enumerate(listing,1):
        print(f"Chapter {n}/{len(listing)}: {label}", flush=True)
        try:
            chapter_title, urls = chapter_data(url)
            if not urls: failures.append(f"{url}: no page images found"); continue
            folder = work / f"{n:03d}_{clean(chapter_title)}"; folder.mkdir(parents=True, exist_ok=True)
            jobs=[(i,u,folder) for i,u in enumerate(urls,1)]
            with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool: results=list(pool.map(download_one,jobs))
            ok=sum(1 for _,success,_ in results if success); total += ok
            failures.extend(f"{chapter_title} page {i}: {detail}" for i,success,detail in results if not success)
            print(f"  Downloaded {ok}/{len(urls)} page(s)", flush=True); time.sleep(.35)
        except Exception as e: failures.append(f"{url}: {e}")
    if not total: raise RuntimeError("No pages were downloaded.")
    archive=root/(title+".zip")
    with zipfile.ZipFile(archive,"w",compression=zipfile.ZIP_DEFLATED) as z:
        for f in sorted(work.rglob("*")):
            if f.is_file(): z.write(f,f.relative_to(work).as_posix())
    print(f"DONE: {total} page(s) across {len(listing)} chapter(s).")
    print(f"ZIP: {archive}")
    if failures:
        print(f"WARNING: {len(failures)} page/chapter issue(s).")
        for detail in failures[:12]:
            print(f"  FAILED: {detail}")
        if len(failures) > 12:
            print(f"  ... and {len(failures) - 12} more issue(s).")
if __name__ == "__main__":
    try: main()
    except Exception as exc: print(f"ERROR: {exc}", file=sys.stderr); raise SystemExit(1)
