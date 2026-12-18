import argparse,json,sys
from pathlib import Path
from urllib.parse import quote_plus,urlparse
from playwright.sync_api import sync_playwright

UA="Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

def main():
 p=argparse.ArgumentParser()
 p.add_argument("query")
 p.add_argument("screenshot")
 p.add_argument("page",nargs="?",type=int,default=1)
 a=p.parse_args()
 page_number=max(1,a.page)
 shot=Path(a.screenshot).resolve()
 shot.parent.mkdir(parents=True,exist_ok=True)
 base="https://saradahentai.com/"
 search_url=base if page_number==1 else base+"page/"+str(page_number)+"/"
 search_url += "?s="+quote_plus(a.query)
 with sync_playwright() as pw:
  browser=pw.chromium.launch(headless=True)
  ctx=browser.new_context(user_agent=UA,viewport={"width":1365,"height":950})
  page=ctx.new_page()
  page.set_default_timeout(20000)
  try:
   page.goto(search_url,wait_until="domcontentloaded",timeout=60000)
   gate=page.locator("#age-enter")
   try:
    if gate.count() and gate.first.is_visible():
     gate.first.click()
     page.wait_for_timeout(1200)
   except Exception: pass
   page.wait_for_selector(".sd-grid article.sd-card",timeout=30000)
   page.wait_for_timeout(1000)
   rows=page.locator(".sd-grid article.sd-card").evaluate_all("""cards=>cards.map(card=>{
    const a=card.querySelector('.sd-card-title a')||card.querySelector('a.sd-card-thumb');
    const im=card.querySelector('img.sd-card-img');
    return {title:(a?.innerText||im?.alt||'').trim(),url:a?.href||'',image:im?.getAttribute('data-fallback-src')||im?.currentSrc||im?.src||''};
   }).filter(x=>x.title&&x.url)""")
   results=[]
   seen=set()
   for item in rows:
    u=urlparse(item["url"])
    if u.scheme=="https" and u.hostname in ("saradahentai.com","www.saradahentai.com") and item["url"] not in seen:
     seen.add(item["url"])
     results.append(item)
   page.evaluate("window.scrollTo(0,0)")
   page.wait_for_timeout(250)
   page.screenshot(path=str(shot),full_page=True,animations="disabled")
   print(json.dumps({"screenshot":str(shot),"results":results[:15],"page":page_number,"has_results":len(results)>0},ensure_ascii=False))
  finally:
   ctx.close()
   browser.close()

if __name__=="__main__":
 try: main()
 except Exception as exc:
  print("SaradaHentai search failed: "+str(exc),file=sys.stderr)
  sys.exit(1)
