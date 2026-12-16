#!/usr/bin/env python3
"""Search HentaiFox and screenshot the filtered gallery-result grid."""
import argparse, json, re, sys
from pathlib import Path
from playwright.sync_api import sync_playwright
from hentaifox_common import load_user_blocklist, is_blocked

BASE = "https://hentaifox.com/"
UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("query")
    parser.add_argument("--page", type=int, default=1)
    parser.add_argument("--screenshot", required=True)
    args = parser.parse_args()
    query = args.query.strip()
    if not query or args.page < 1 or args.page > 50:
        raise ValueError("Enter a search query and a valid page number.")
    shot = Path(args.screenshot).resolve(); shot.parent.mkdir(parents=True, exist_ok=True)
    blocked = load_user_blocklist()
    with sync_playwright() as p:
        browser = p.chromium.launch()
        try:
            page = browser.new_page(viewport={"width": 1440, "height": 1100}, user_agent=UA)
            page.goto(BASE, wait_until="domcontentloaded", timeout=60000)
            fields = page.locator('input[type="search"], input[name*="search" i], input[name="q"], input[name="s"], form input[type="text"]')
            field = None
            for i in range(min(fields.count(), 12)):
                item = fields.nth(i)
                try:
                    if item.is_visible() and item.is_enabled(): field = item; break
                except Exception: pass
            if field is None:
                raise RuntimeError("Could not locate HentaiFox's search box; the site layout may have changed.")
            field.fill(query)
            field.press("Enter")
            page.wait_for_load_state("domcontentloaded", timeout=30000)
            page.wait_for_timeout(1200)
            if args.page > 1:
                candidates = page.locator('a[rel="next"], .pagination a, a.page-numbers')
                for _ in range(args.page - 1):
                    next_link = page.locator('a[rel="next"]')
                    if not next_link.count():
                        raise RuntimeError("No further HentaiFox search page is available.")
                    next_link.first.click(); page.wait_for_load_state("domcontentloaded", timeout=30000); page.wait_for_timeout(700)
            extracted = page.evaluate("""() => {
              const clean = s => (s || '').replace(/\\s+/g, ' ').trim();
              const links = [...document.querySelectorAll('a[href*="/gallery/"]')];
              const seen = new Set(), out = [];
              for (const a of links) {
                const u = new URL(a.href, location.href);
                if (u.origin !== location.origin || !/^\\/gallery\\/\\d+\\/?$/.test(u.pathname) || seen.has(u.href)) continue;
                seen.add(u.href);
                let card = a;
                for (let n=0; n<5 && card.parentElement; n++) {
                  if (card.querySelector('img') && (card.innerText || '').trim().length > 8) { card = card.parentElement; }
                  else break;
                }
                const title = clean(a.innerText || a.getAttribute('title') || a.querySelector('img')?.alt || card.querySelector('img')?.alt);
                const metadata = clean(card.innerText);
                const img = card.querySelector('img');
                if (title) out.push({title, url:u.href, metadata, cover:img?.currentSrc || img?.src || ''});
              }
              return out;
            }""")
            results = []
            for item in extracted:
                if not is_blocked(item.get("title"), item.get("metadata"), user_terms=blocked):
                    results.append(item)
            # Screenshot the real result-card container, after removing blocked cards and unrelated page chrome.
            if results:
                allowed = {x["url"] for x in results}
                page.evaluate("""allowed => {
                  const links = [...document.querySelectorAll('a[href*="/gallery/"]')];
                  for (const a of links) {
                    const u = new URL(a.href, location.href);
                    if (!allowed.includes(u.href)) {
                      let card = a;
                      for (let n=0; n<4 && card.parentElement; n++) {
                        if (card.parentElement.querySelectorAll('a[href*="/gallery/"]').length <= 1) card = card.parentElement; else break;
                      }
                      card.remove();
                    }
                  }
                }""", list(allowed))
                root = page.locator('a[href*="/gallery/"]').first
                for _ in range(4):
                    try:
                        parent = root.locator("xpath=..")
                        if parent.locator('a[href*="/gallery/"]').count() >= min(2, len(results)): root = parent
                        else: break
                    except Exception: break
                page.evaluate("""async () => {
                  const imgs=[...document.querySelectorAll('a[href*="/gallery/"] img')];
                  for (const img of imgs) { img.loading='eager'; img.scrollIntoView({block:'center'}); await Promise.race([
                    new Promise(r=>{if(img.complete) return r(); img.addEventListener('load',r,{once:true}); img.addEventListener('error',r,{once:true});}),
                    new Promise(r=>setTimeout(r,2500))]); }
                  window.scrollTo(0,0);
                }""")
                root.screenshot(path=str(shot), animations="disabled")
            else:
                page.locator("main").first.screenshot(path=str(shot), animations="disabled")
            diagnostic = None if results else {"title":page.title(),"url":page.url,"message":"No results survived the safety and blacklist filters."}
        finally:
            browser.close()
    print(json.dumps({"query":query,"page":args.page,"results":results,"diagnostic":diagnostic,"screenshot":str(shot)}, ensure_ascii=False))

if __name__ == "__main__":
    try: main()
    except Exception as exc: print("ERROR: " + str(exc), file=sys.stderr); sys.exit(1)
