#!/usr/bin/env python3
"""Search AllPornComic through its homepage search form and capture the results grid."""
import argparse, json, re, sys
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
from playwright.sync_api import sync_playwright, TimeoutError as PlaywrightTimeoutError

BASE = "https://allporncomic.com/"
UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

def clean(value):
    return re.sub(r"\s+", " ", value or "").strip()

def page_number(url):
    match = re.search(r"/page/(\d+)/?", urlsplit(url).path, re.I)
    return int(match.group(1)) if match else 1

def make_page_url(search_url, number):
    parts = urlsplit(search_url)
    params = parse_qsl(parts.query, keep_blank_values=True)
    if not any(k == "s" for k, _ in params):
        raise ValueError("Search URL did not contain the query parameter.")
    if not any(k == "post_type" for k, _ in params):
        params.append(("post_type", "wp-manga"))
    return urlunsplit((parts.scheme or "https", parts.netloc or "allporncomic.com",
                       f"/page/{number}/", urlencode(params), ""))

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("query")
    parser.add_argument("--page", type=int, default=1)
    parser.add_argument("--screenshot", required=True)
    parser.add_argument("--search-url", default="")
    args = parser.parse_args()
    query = args.query.strip()
    if not query: raise ValueError("Enter a search query.")
    if args.page < 1 or args.page > 100: raise ValueError("Invalid search page.")
    screenshot = Path(args.screenshot).resolve()
    screenshot.parent.mkdir(parents=True, exist_ok=True)
    search_url = args.search_url
    diagnostic = None
    with sync_playwright() as p:
        browser = p.chromium.launch()
        try:
            page = browser.new_page(viewport={"width": 1440, "height": 1200},
                                    device_scale_factor=1, user_agent=UA)
            if search_url:
                page.goto(make_page_url(search_url, args.page), wait_until="domcontentloaded", timeout=60000)
            else:
                page.goto(BASE, wait_until="domcontentloaded", timeout=60000)

                # The theme may render more than one search widget, and its
                # visible input is not guaranteed to keep the .orig class.
                search_input_selectors = [
                    "form[role='search'] input.orig:not([disabled])",
                    "form[role='search'] input[name='phrase']:not([disabled])",
                    "input.orig:not([disabled])",
                    "input[name='phrase']:not([disabled])",
                    "input[type='search']:not([disabled])",
                ]
                search_input = None
                deadline = __import__("time").monotonic() + 45
                while __import__("time").monotonic() < deadline and search_input is None:
                    for selector in search_input_selectors:
                        candidate = page.locator(selector)
                        for index in range(min(candidate.count(), 8)):
                            item = candidate.nth(index)
                            try:
                                if item.is_visible() and item.is_enabled():
                                    search_input = item
                                    break
                            except Exception:
                                continue
                        if search_input is not None:
                            break
                    if search_input is None:
                        page.wait_for_timeout(500)

                if search_input is None:
                    # Preserve evidence from the actual page instead of only
                    # returning a generic locator timeout.
                    page.screenshot(path=str(screenshot), full_page=True)
                    details = page.evaluate("""() => ({
                      title: document.title,
                      url: location.href,
                      readyState: document.readyState,
                      inputs: [...document.querySelectorAll('input')].slice(0, 30).map(x => ({
                        type:x.type, name:x.name, className:String(x.className),
                        placeholder:x.placeholder, disabled:x.disabled,
                        visible:!!(x.getClientRects().length)
                      })),
                      body:(document.body?.innerText || '').slice(0, 900)
                    })""")
                    raise RuntimeError("Could not find a visible AllPornComic search input. Page details: " +
                                       json.dumps(details, ensure_ascii=False))

                search_input.fill(query)
                search_form = search_input.locator("xpath=ancestor::form[1]")
                magnifier = search_form.locator("button.promagnifier")
                if not magnifier.count():
                    magnifier = page.locator("button.promagnifier:visible")
                if magnifier.count():
                    magnifier.first.click()
                else:
                    submit = search_form.locator("button[type='submit'], input[type='submit']")
                    if submit.count():
                        submit.first.click()
                    else:
                        search_input.press("Enter")
            try:
                page.wait_for_selector(".mdr-sr-grid", state="attached", timeout=35000)
            except PlaywrightTimeoutError:
                pass
            try:
                page.wait_for_function("() => document.querySelectorAll('.mdr-sr-grid article.mdr-sr-card').length > 0", timeout=25000)
            except PlaywrightTimeoutError:
                pass
            page.wait_for_timeout(900)
            if not search_url: search_url = page.url
            actual_page = page_number(page.url)
            data = page.evaluate("""() => {
              const clean = v => (v || '').replace(/\\s+/g, ' ').trim();
              const root = document.querySelector('.mdr-sr-grid');
              if (!root) return {containerFound:false, results:[]};
              const seen = new Set(), results = [];
              for (const card of root.querySelectorAll('article.mdr-sr-card')) {
                const a = card.querySelector('.mdr-sr-title a[href]');
                if (!a) continue;
                const url = new URL(a.getAttribute('href'), location.href).href;
                if (seen.has(url)) continue;
                seen.add(url);
                const img = card.querySelector('.mdr-sr-cover img, img');
                const rate = card.querySelector('.mdr-sr-rate');
                const age = card.querySelector('.mdr-sr-age');
                const tags = [...card.querySelectorAll('.mdr-sr-tags span')].map(x => clean(x.innerText)).filter(Boolean);
                const chapters = [...card.querySelectorAll('.mdr-sr-chapters a')].map(x => ({
                  title: clean(x.innerText), url: new URL(x.getAttribute('href'), location.href).href
                }));
                results.push({title:clean(a.innerText), url,
                  image:img ? (img.currentSrc || img.src || img.getAttribute('data-src') || '') : '',
                  rating:rate ? clean(rate.innerText) : '', updated:age ? clean(age.innerText) : '',
                  tags, chapters});
              }
              return {containerFound:true, results};
            }""")
            root = page.locator(".mdr-sr-grid").first
            if root.count() and root.is_visible():
                page.evaluate("""async () => {
                  const root = document.querySelector('.mdr-sr-grid');
                  if (!root) return;
                  for (const img of [...root.querySelectorAll('img')]) {
                    img.loading = 'eager';
                    if (img.dataset.src && (!img.currentSrc || img.currentSrc.startsWith('data:'))) img.src = img.dataset.src;
                    img.scrollIntoView({block:'center'});
                    await Promise.race([
                      new Promise(resolve => {
                        if (img.complete && img.naturalWidth) return resolve();
                        img.addEventListener('load', resolve, {once:true});
                        img.addEventListener('error', resolve, {once:true});
                      }), new Promise(resolve => setTimeout(resolve, 3500))
                    ]);
                  }
                  window.scrollTo(0,0);
                  await new Promise(resolve => setTimeout(resolve,700));
                }""")
                root.screenshot(path=str(screenshot), animations="disabled")
            else:
                page.screenshot(path=str(screenshot), full_page=True)
            if not data["results"]:
                try: body = page.locator("body").inner_text(timeout=5000)
                except Exception: body = ""
                diagnostic = {"title":page.title(),"final_url":page.url,
                              "body":clean(body[:650]),"container_found":data["containerFound"]}
            final_url = page.url
        finally:
            browser.close()
    print(json.dumps({"query":query,"requested_page":args.page,"actual_page":actual_page,
      "redirected_to_previous_page":actual_page < args.page,"search_url":search_url,
      "final_url":final_url,"results":data["results"],"diagnostic":diagnostic,
      "screenshot":str(screenshot)}, ensure_ascii=False))

if __name__ == "__main__":
    try: main()
    except Exception as exc:
        print("ERROR: " + str(exc), file=sys.stderr)
        sys.exit(1)
