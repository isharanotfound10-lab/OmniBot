import argparse,json,re,sys
from urllib.parse import urljoin,urlparse
from playwright.sync_api import sync_playwright
UA="Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36"
def emit(s): print("STATUS:"+s,flush=True)
def options(page):
 return page.evaluate("""() => [...document.querySelectorAll('a[href*="/download/"]')].filter(a=>a.querySelector('b')||/quality/i.test(a.innerText)).map(a=>({href:a.href,title:(a.querySelector('b')?.innerText||a.innerText||'').trim(),detail:(a.querySelector('small')?.innerText||'').trim()})).filter(x=>x.href&&x.title)""")
def main():
 p=argparse.ArgumentParser();p.add_argument("mode",choices=["options","resolve"]);p.add_argument("url");p.add_argument("--index",type=int,default=0);a=p.parse_args()
 u=urlparse(a.url)
 if u.scheme!="https" or u.hostname not in ("javhd.today","www.javhd.today") or not re.match(r"^/\d+/",u.path): raise ValueError("Only HTTPS javhd.today video URLs are supported.")
 with sync_playwright() as pw:
  b=pw.chromium.launch(headless=True);c=b.new_context(user_agent=UA);page=c.new_page();page.set_default_timeout(12000)
  try:
   emit("Opening JavHD video page…");page.goto(a.url,wait_until="domcontentloaded",timeout=60000)
   video_title=page.evaluate("""() => (document.querySelector('meta[property="og:title"]')?.content || document.querySelector('h1')?.innerText || document.title || '').trim()""")
   video_title=re.sub(r"\s*[-|–—]\s*JavHD.*$","",video_title,flags=re.I).strip()
   page.locator("#download").click()
   ext=page.locator("a.external-download-link").first;ext.wait_for(state="visible",timeout=20000);target=urljoin(page.url,ext.get_attribute("href") or "")
   if urlparse(target).hostname not in ("mycloudz.cc","www.mycloudz.cc"): raise RuntimeError("Unexpected external download host.")
   emit("Opening Mycloudz quality list…");page.goto(target,wait_until="domcontentloaded",timeout=60000);page.wait_for_function("document.querySelectorAll('a[href*=\"/download/\"]').length>0",timeout=20000)
   opts=options(page)
   for x in opts: x["href"]=urljoin(page.url,x["href"]);x["title"]=re.sub(r"\s+"," ",x["title"]).strip();x["detail"]=re.sub(r"\s+"," ",x["detail"]).strip()
   if not opts: raise RuntimeError("No quality options found.")
   if a.mode=="options": print("RESULT:"+json.dumps({"options":opts}),flush=True);return
   if not 0<=a.index<len(opts): raise RuntimeError("Selected quality is unavailable.")
   if urlparse(opts[a.index]["href"]).hostname not in ("mycloudz.cc","www.mycloudz.cc"): raise RuntimeError("Invalid quality link.")
   emit("Opening selected quality…");page.goto(opts[a.index]["href"],wait_until="domcontentloaded",timeout=60000)
   emit("Waiting for download control…");btn=page.locator("button.submit-btn").first;btn.wait_for(state="visible",timeout=45000);page.wait_for_timeout(5000)
   challenge=page.locator('iframe[src*="/recaptcha/api2/bframe"],iframe[src*="/recaptcha/enterprise/bframe"],.rc-imageselect,.rc-audiochallenge,[id="rc-imageselect"],[id="rc-audio"]')
   if any(challenge.nth(i).is_visible() for i in range(challenge.count())): raise RuntimeError("A CAPTCHA challenge appeared; it must be completed manually.")
   emit("Clicking Mycloudz download control…");btn.click()
   link=page.locator('a.btn.submit-btn[href*="acek-cdn.com"],a.btn.submit-btn:has-text("Direct Download Link")').first;link.wait_for(state="visible",timeout=30000)
   href=link.get_attribute("href")
   if not href or urlparse(href).scheme!="https": raise RuntimeError("Direct Download Link was not available.")
   # Build the filename from the JavHD URL slug, not the Mycloudz/player title.
   slug=urlparse(a.url).path.rstrip("/").split("/")[-1]
   match=re.match(r"^([a-z]+-\d+)-(.+)$",slug,re.I)
   if match:
    code=match.group(1).upper()
    words=re.sub(r"-s-","'s ",match.group(2),flags=re.I).replace("-"," ").split()
    title=" ".join(w if w.isupper() else w[:1].upper()+w[1:].lower() for w in words)
    filename=code+" "+title
   else:
    filename=video_title or "javhd-video"
   filename=re.sub(r'[\\/:*?"<>|\x00-\x1f]',' ',filename)
   filename=re.sub(r"\s+"," ",filename).strip(" .") or "javhd-video"
   if not re.search(r"\.(mp4|mkv|webm|mov|avi)$",filename,re.I): filename += ".mp4"
   print("RESULT:"+json.dumps({"url":urljoin(page.url,href),"filename":filename[:170],"quality":opts[a.index]["title"]}),flush=True)
  finally:c.close();b.close()
if __name__=="__main__":
 try:main()
 except Exception as e:print("ERROR:"+str(e),file=sys.stderr,flush=True);sys.exit(1)
