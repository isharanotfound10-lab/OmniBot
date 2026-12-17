#!/usr/bin/env python3
"""Search HentaiFox and capture the visible search results."""
import argparse
import json
import re
import sys
from pathlib import Path
from playwright.sync_api import sync_playwright

BASE = "https://hentaifox.com/"
UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"


def extract_results(page):
    return page.evaluate("""() => {
      const clean = s => (s || '').replace(/\\s+/g, ' ').trim();
      const seen = new Set(), out = [];
      const cards = [...document.querySelectorAll('.lc_galleries .thumb')];

      for (const card of cards) {
        const galleryLink = card.querySelector('a[href*="/gallery/"]');
        if (!galleryLink) continue;
        const u = new URL(galleryLink.href, location.href);
        if (u.origin !== location.origin || !/^\\/gallery\\/\\d+\\/?$/.test(u.pathname)) continue;
        const canonicalUrl = new URL(u.pathname.endsWith('/') ? u.pathname : u.pathname + '/', location.origin).href;
        if (seen.has(canonicalUrl)) continue;
        seen.add(canonicalUrl);

        const titleLink = card.querySelector('.caption .g_title a, .g_title a, h2 a');
        const img = card.querySelector('.inner_thumb img, img');
        const title = clean(titleLink?.innerText || titleLink?.getAttribute('title') ||
                            galleryLink.getAttribute('title') || img?.alt);
        if (!title) continue;

        out.push({
          title,
          url: canonicalUrl,
          metadata: clean(card.innerText),
          cover: img?.currentSrc || img?.src || ''
        });
      }

      // Fallback for markup variants that retain gallery links but not .thumb cards.
      if (!cards.length) {
        for (const a of document.querySelectorAll('a[href*="/gallery/"]')) {
          const u = new URL(a.href, location.href);
          if (u.origin !== location.origin || !/^\\/gallery\\/\\d+\\/?$/.test(u.pathname)) continue;
          const canonicalUrl = new URL(u.pathname.endsWith('/') ? u.pathname : u.pathname + '/', location.origin).href;
          if (seen.has(canonicalUrl)) continue;
          const card = a.closest('.thumb') || a.parentElement;
          const titleLink = card?.querySelector('.caption .g_title a, .g_title a, h2 a');
          const img = card?.querySelector('img') || a.querySelector('img');
          const title = clean(titleLink?.innerText || titleLink?.getAttribute('title') ||
                              a.innerText || a.getAttribute('title') || img?.alt);
          if (!title) continue;
          seen.add(canonicalUrl);
          out.push({title, url:canonicalUrl, metadata:clean(card?.innerText || a.innerText), cover:img?.currentSrc || img?.src || ''});
        }
      }
      return out;
    }""")

def capture_results(page, screenshot_path):
    # Capture only HentaiFox's gallery-results container.
    results = page.locator(".lc_galleries").first
    results.wait_for(state="visible", timeout=15000)
    results.screenshot(path=str(screenshot_path), animations="disabled", timeout=20000)


def dismiss_age_gate(page):
    """Click HentaiFox's explicit 18+ Continue control when the gate is shown."""
    controls = page.locator("button, a, [role='button'], input[type='button'], input[type='submit']")
    for index in range(min(controls.count(), 80)):
        control = controls.nth(index)
        try:
            if not control.is_visible() or not control.is_enabled():
                continue
            label = control.evaluate("""el => (el.innerText || el.value ||
                el.getAttribute('aria-label') || el.getAttribute('title') || '')
                .replace(/\\s+/g, ' ').trim()""")
            if re.search(r"I\\s+am\\s+18\\s+years\\s+or\\s+older\\s*[-–—]\\s*Continue", label, re.I):
                control.click(timeout=10000)
                try:
                    page.wait_for_load_state("domcontentloaded", timeout=15000)
                except Exception:
                    pass
                page.wait_for_timeout(1000)
                return True
        except Exception:
            continue
    return False


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("query")
    parser.add_argument("--page", type=int, default=1)
    parser.add_argument("--screenshot", required=True)
    args = parser.parse_args()
    query = args.query.strip()
    if not query or args.page < 1 or args.page > 50:
        raise ValueError("Enter a search query and a valid page number.")
    shot = Path(args.screenshot).resolve()
    shot.parent.mkdir(parents=True, exist_ok=True)

    with sync_playwright() as p:
        browser = p.chromium.launch()
        try:
            page = browser.new_page(viewport={"width": 1440, "height": 1100}, user_agent=UA)
            page.goto(BASE, wait_until="domcontentloaded", timeout=60000)
            # Accept the site's explicit age gate before searching.
            dismiss_age_gate(page)
            fields = page.locator('input[type="search"], input[name*="search" i], input[name="q"], input[name="s"], form input[type="text"]')
            field = None
            for i in range(min(fields.count(), 12)):
                item = fields.nth(i)
                try:
                    if item.is_visible() and item.is_enabled():
                        field = item
                        break
                except Exception:
                    continue
            if field is None:
                raise RuntimeError("Could not locate HentaiFox's search box; the site layout may have changed.")
            field.fill(query)
            field.press("Enter")
            page.wait_for_load_state("domcontentloaded", timeout=30000)
            dismiss_age_gate(page)
            page.wait_for_timeout(1200)

            for _ in range(args.page - 1):
                next_link = page.locator('a[rel="next"]:visible').first
                if not next_link.count():
                    raise RuntimeError("No further HentaiFox search page is available.")
                next_link.click()
                page.wait_for_load_state("domcontentloaded", timeout=30000)
                page.wait_for_timeout(700)

            # Dismiss any gate shown on the search-results navigation before capture.
            dismiss_age_gate(page)
            # Wait for the actual gallery grid and its cards to finish rendering.
            grid = page.locator(".lc_galleries").first
            grid.wait_for(state="visible", timeout=30000)
            page.wait_for_function(
                "() => document.querySelectorAll('.lc_galleries .thumb').length > 0",
                timeout=20000,
            )
            page.wait_for_timeout(1800)
            # Force lazy-loaded thumbnails to load by scrolling through the
            # whole results element, then wait for its images before parsing.
            page.evaluate("""async () => {
              const grid = document.querySelector(".lc_galleries");
              if (!grid) return;
              const images = [...grid.querySelectorAll("img")];
              for (const img of images) {
                img.loading = "eager";
                img.setAttribute("loading", "eager");
              }
              const top = grid.getBoundingClientRect().top + window.scrollY;
              const bottom = top + grid.scrollHeight;
              const step = Math.max(450, Math.floor(window.innerHeight * 0.7));
              for (let y = top; y < bottom; y += step) {
                window.scrollTo(0, y);
                await new Promise(resolve => setTimeout(resolve, 250));
              }
              window.scrollTo(0, bottom);
              await new Promise(resolve => setTimeout(resolve, 900));
              for (const img of images) {
                img.scrollIntoView({block: "center"});
                await Promise.race([
                  new Promise(resolve => {
                    if (img.complete) return resolve();
                    img.addEventListener("load", resolve, {once:true});
                    img.addEventListener("error", resolve, {once:true});
                  }),
                  new Promise(resolve => setTimeout(resolve, 1800))
                ]);
              }
              window.scrollTo(0, top);
              await new Promise(resolve => setTimeout(resolve, 400));
            }""")
            results = extract_results(page)
            capture_results(page, shot)
            diagnostic = None if results else {
                "title": page.title(),
                "url": page.url,
                "message": "HentaiFox returned no gallery results for this search."
            }
        finally:
            browser.close()

    print(json.dumps({
        "query": query,
        "page": args.page,
        "results": results,
        "diagnostic": diagnostic,
        "screenshot": str(shot)
    }, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print("ERROR: " + str(exc), file=sys.stderr)
        sys.exit(1)
