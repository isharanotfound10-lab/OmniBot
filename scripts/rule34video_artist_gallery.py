#!/usr/bin/env python3
"""Rule34Video artist gallery listing and lossless ZIP downloader."""
import argparse
import concurrent.futures
import json
import re
import shutil
import sys
import zipfile
from pathlib import Path
from urllib.parse import quote, urljoin, urlparse

import requests
from bs4 import BeautifulSoup

BASE = "https://rule34video.com"
UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

def session():
    s = requests.Session()
    s.headers.update({"User-Agent": UA, "Accept": "text/html,application/json,*/*;q=0.8",
                      "Accept-Language": "en-US,en;q=0.9", "Referer": BASE + "/"})
    return s

def clean(value):
    return re.sub(r"\s+", " ", value or "").strip()

def slugify(value):
    return re.sub(r"[^\w]+", "-", value.strip().lower(), flags=re.UNICODE).strip("-")

def artist_suggestions(query):
    response = session().get(BASE + "/models_json.php", params={"q": query}, timeout=(15, 30))
    response.raise_for_status()
    data = response.json()
    if isinstance(data, dict):
        data = data.get("items") or data.get("results") or data.get("data") or []
    items = []
    for row in data if isinstance(data, list) else []:
        if not isinstance(row, dict):
            continue
        title = clean(str(row.get("title") or row.get("name") or ""))
        ident = str(row.get("id") or "").strip()
        directory = str(row.get("dir") or "").strip()
        if title and (ident or directory):
            items.append({"id": ident, "title": title, "dir": directory,
                          "slug": slugify(directory or title)})
    return items[:15]

def parse_video_cards(soup):
    cards = soup.select("#custom_list_videos_videos_list_search_items .item.thumb")
    if not cards:
        cards = soup.select(".item.thumb")
    results, seen = [], set()
    for card in cards:
        a = (card.select_one("a.th.js-open-popup[href]") or
             card.select_one("a[href*='/video/']") or
             card.select_one("a[href*='/videos/']"))
        if not a:
            continue
        url = urljoin(BASE, a.get("href", "").strip())
        parsed = urlparse(url)
        if parsed.hostname not in ("rule34video.com", "www.rule34video.com"):
            continue
        if not re.match(r"^/videos?/\d+", parsed.path) or url in seen:
            continue
        img = card.select_one("img.thumb")
        title = clean(a.get("title") or a.get_text(" ", strip=True) or (img.get("alt") if img else ""))
        if not title:
            title = "Rule34Video " + re.search(r"\d+", parsed.path).group(0)
        seen.add(url)
        results.append({"title": title, "url": url})
    return results

def artist_gallery(slug):
    if not re.fullmatch(r"[\w-]{1,180}", slug, re.UNICODE):
        raise ValueError("Invalid artist slug.")
    s = session()
    first_url = f"{BASE}/models/{quote(slug, safe='-_')}/"
    response = s.get(first_url, timeout=(20, 45))
    response.raise_for_status()
    soup = BeautifulSoup(response.text, "html.parser")
    pages = [int(x.get("data-page")) for x in soup.select("nav.fs-ui.fs-pages [data-page]")
             if str(x.get("data-page", "")).isdigit()]
    if not pages:
        pages = [int(x.get_text(strip=True)) for x in soup.select("a[href]")
                 if x.get_text(strip=True).isdigit() and int(x.get_text(strip=True)) < 1000]
    total_pages = max(pages, default=1)
    first = parse_video_cards(soup)
    return {"artist_slug": slug, "total_pages": total_pages, "videos": first}

def page_videos(slug, page):
    if not re.fullmatch(r"[\w-]{1,180}", slug, re.UNICODE) or not 1 <= page <= 1000:
        raise ValueError("Invalid artist page.")
    url = f"{BASE}/models/{quote(slug, safe='-_')}/" + (f"{page}/" if page > 1 else "")
    response = session().get(url, timeout=(20, 45))
    response.raise_for_status()
    soup = BeautifulSoup(response.text, "html.parser")
    return parse_video_cards(soup)

def quality_options(video_url):
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import rule34video_downloader as downloader
    s = downloader.make_session(None)
    return [{"quality": x["quality"], "size": x["size"], "label": x["label"]}
            for x in downloader.find_options(s, video_url)]

def download_gallery(slug, artist, pages, quality, output):
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import rule34video_downloader as downloader
    output = Path(output).resolve()
    output.mkdir(parents=True, exist_ok=True)
    all_videos = []
    for page in pages:
        videos = page_videos(slug, page)
        for video in videos:
            video["page"] = page
        all_videos.extend(videos)
    if not all_videos:
        raise RuntimeError("No videos were found on the selected artist page(s).")
    work = output / "videos"
    work.mkdir(exist_ok=True)
    failed, completed = [], []
    for index, video in enumerate(all_videos, 1):
        try:
            s = downloader.make_session(None)
            options = downloader.find_options(s, video["url"])
            selected = next((x for x in options if x["quality"] == quality), None)
            if not selected:
                failed.append(video["title"] + " (quality unavailable)")
                continue
            saved = downloader.download_option(s, video["url"], selected, work, connections=32)
            safe = re.sub(r'[\\/:*?"<>|]+', "_", video["title"]).strip(" .")[:100] or f"video_{index}"
            target = work / f"{index:04d}_p{video['page']}_{safe}{saved.suffix.lower()}"
            if saved != target:
                saved.replace(target)
            completed.append(target)
            print(json.dumps({"type": "progress", "done": index, "total": len(all_videos),
                              "title": video["title"], "completed": len(completed),
                              "failed": len(failed)}), flush=True)
        except Exception as exc:
            failed.append(video["title"] + " (" + str(exc)[:180] + ")")
            print(json.dumps({"type": "progress", "done": index, "total": len(all_videos),
                              "title": video["title"], "completed": len(completed),
                              "failed": len(failed)}), flush=True)
    if not completed:
        raise RuntimeError("No videos could be downloaded. " + "; ".join(failed[:5]))
    safe_artist = re.sub(r'[\\/:*?"<>|]+', "_", artist).strip(" .")[:90] or "artist"
    archive = output / f"Rule34Video_{safe_artist}_{quality}.zip"
    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_STORED, allowZip64=True) as zf:
        for file in completed:
            zf.write(file, file.name)
    # WhatsApp parts are byte-exact segments. Reassemble in numeric order before extraction.
    part_size = 1_000_000_000
    parts = []
    size = archive.stat().st_size
    if size > 1_800_000_000:
        with archive.open("rb") as source:
            part_index = 1
            while True:
                chunk = source.read(part_size)
                if not chunk:
                    break
                part = output / f"{archive.name}.part{part_index:03d}"
                part.write_bytes(chunk)
                parts.append(str(part))
                part_index += 1
        archive.unlink()
    else:
        parts = [str(archive)]
    shutil.rmtree(work, ignore_errors=True)
    print(json.dumps({"type": "complete", "files": parts, "video_count": len(completed),
                      "failed": failed, "size": sum(Path(x).stat().st_size for x in parts)}), flush=True)

def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="mode", required=True)
    a = sub.add_parser("artists"); a.add_argument("--query", required=True)
    g = sub.add_parser("gallery"); g.add_argument("--slug", required=True)
    p = sub.add_parser("page"); p.add_argument("--slug", required=True); p.add_argument("--page", type=int, required=True)
    q = sub.add_parser("qualities"); q.add_argument("--url", required=True)
    d = sub.add_parser("download"); d.add_argument("--slug", required=True); d.add_argument("--artist", required=True)
    d.add_argument("--pages", required=True); d.add_argument("--quality", required=True); d.add_argument("--output", required=True)
    args = parser.parse_args()
    if args.mode == "artists": result = {"items": artist_suggestions(args.query)}
    elif args.mode == "gallery": result = artist_gallery(args.slug)
    elif args.mode == "page": result = {"videos": page_videos(args.slug, args.page)}
    elif args.mode == "qualities": result = {"options": quality_options(args.url)}
    else:
        download_gallery(args.slug, args.artist, [int(x) for x in args.pages.split(",") if x],
                         args.quality, args.output)
        return
    print(json.dumps(result, ensure_ascii=False))

if __name__ == "__main__":
    try: main()
    except Exception as exc:
        print("ERROR: " + str(exc), file=sys.stderr)
        sys.exit(1)
