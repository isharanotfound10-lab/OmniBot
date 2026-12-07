#!/usr/bin/env python3
"""Extract Rule34Video search results using the site's search-card markup."""
import argparse,json,re,sys
from urllib.parse import quote,urljoin,urlparse
import requests
from bs4 import BeautifulSoup
BASE="https://rule34video.com"
UA="Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
def clean(v): return re.sub(r"\s+"," ",v or "").strip()
def main():
 p=argparse.ArgumentParser();p.add_argument("query");p.add_argument("--page",type=int,default=1);a=p.parse_args()
 q=a.query.strip()
 if not q: raise ValueError("Enter a search query.")
 if not 1<=a.page<=100: raise ValueError("Invalid Rule34Video search page.")
 url=f"{BASE}/search/{quote(q,safe='')}/"+(f"?from_videos={a.page}" if a.page>1 else "")
 s=requests.Session();s.headers.update({"User-Agent":UA,"Accept-Language":"en-US,en;q=0.9"})
 r=s.get(url,timeout=(20,45));r.raise_for_status();soup=BeautifulSoup(r.text,"html.parser")
 results=[];seen=set()
 for card in soup.select("#custom_list_videos_videos_list_search_items .item.thumb"):
  link=card.select_one("a.th.js-open-popup[href]") or card.select_one("a[href*='/video/']")
  if not link: continue
  href=urljoin(BASE,link.get("href","").strip());u=urlparse(href)
  if u.hostname not in {"rule34video.com","www.rule34video.com"} or not re.match(r"^/videos?/\d+",u.path) or href in seen: continue
  img=card.select_one("img.thumb");title=clean(link.get("title") or link.get_text(" ",strip=True) or (img.get("alt") if img else ""))
  if not title: continue
  seen.add(href);thumb=(img.get("data-src") or img.get("data-original") or img.get("src") or "") if img else ""
  results.append({"title":title,"url":href,"thumbnail":urljoin(BASE,thumb) if thumb else ""})
 pages=[int(x["data-page"]) for x in soup.select("nav.fs-ui.fs-pages [data-page]") if str(x.get("data-page","")).isdigit()]
 print(json.dumps({"query":q,"page":a.page,"total_pages":max(pages,default=a.page),"results":results,"diagnostic":None if results else {"title":clean(soup.title.get_text(" ",strip=True)) if soup.title else "","body":clean(soup.get_text(" ",strip=True)[:500])}},ensure_ascii=False))
if __name__=="__main__":
 try:main()
 except Exception as e:print("ERROR: "+str(e),file=sys.stderr);sys.exit(1)
