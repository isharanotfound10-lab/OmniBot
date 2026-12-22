import argparse,base64,json,re,secrets,subprocess,sys,time,threading,signal
from http.server import BaseHTTPRequestHandler,HTTPServer
from urllib.parse import urlparse,parse_qs
from pathlib import Path
from playwright.sync_api import sync_playwright
HTML=Path(__file__).with_name("remote_browser.html").read_text()
class App:
 def __init__(self,port,token):
  self.port=port;self.token=token;self.lock=threading.RLock();self.stopped=False;self.pw=sync_playwright().start();self.browser=self.pw.chromium.launch(headless=True,args=["--no-sandbox","--disable-dev-shm-usage"]);self.context=self.browser.new_context(viewport={"width":1280,"height":800});self.page=self.context.new_page();self.page.goto("https://example.com",wait_until="domcontentloaded",timeout=45000);self.tunnel=None
 def tree(self):
  return self.page.evaluate("""()=>{let count=0;window.__omniSeq=window.__omniSeq||0;function walk(e,d){if(!e||d>16||count>4000)return null;let id=e.getAttribute('data-omni-id');if(!id){id=String(++window.__omniSeq);e.setAttribute('data-omni-id',id)}count++;let children=[];for(let c of e.children){let n=walk(c,d+1);if(n)children.push(n)}return{id,tag:e.tagName.toLowerCase(),children}}let n=walk(document.body||document.documentElement,0);return{tree:n?[n]:[],count}}""")
 def element(self,i):
  return self.page.evaluate("""id=>{let e=document.querySelector('[data-omni-id="'+CSS.escape(id)+'"]');if(!e)return null;let attrs={};for(let a of e.attributes)if(a.name!=='data-omni-id')attrs[a.name]=a.value;let urls=[];for(let [k,v] of Object.entries(attrs)){if(/(src|href|url|file|stream|video)/i.test(k)){for(let item of String(v).split(',').map(x=>x.trim().split(/\s+/)[0]))if(/^https?:/i.test(item))urls.push(item)}}if(e.currentSrc)urls.push(e.currentSrc);if(e.src)urls.push(e.src);return{id,tag:e.tagName.toLowerCase(),attrs,urls:[...new Set(urls)]}}""",i)
 def pick(self,x,y):
  return self.page.evaluate("""p=>{let e=document.elementFromPoint(p.x,p.y);if(!e)return null;if(e.nodeType!==1)e=e.parentElement;if(!e)return null;let id=e.getAttribute('data-omni-id');if(!id){window.__omniSeq=(window.__omniSeq||0)+1;id=String(window.__omniSeq);e.setAttribute('data-omni-id',id)}return{id}}""",{"x":x,"y":y})
 def stop(self):
  if self.stopped:return
  self.stopped=True
  if self.tunnel and self.tunnel.poll() is None:self.tunnel.terminate()
  try:self.browser.close()
  finally:self.pw.stop()
app=None
class H(BaseHTTPRequestHandler):
 def log_message(self,*a):pass
 def auth(self):return secrets.compare_digest(parse_qs(urlparse(self.path).query).get("k",[""])[0],app.token)
 def out(self,obj,code=200):
  b=json.dumps(obj).encode();self.send_response(code);self.send_header("content-type","application/json");self.send_header("cache-control","no-store");self.send_header("content-length",str(len(b)));self.end_headers();self.wfile.write(b)
 def do_GET(self):
  if not self.auth():return self.out({"error":"Unauthorized"},403)
  p=urlparse(self.path).path
  if p=="/":
   b=HTML.encode();self.send_response(200);self.send_header("content-type","text/html; charset=utf-8");self.send_header("content-length",str(len(b)));self.end_headers();self.wfile.write(b);return
  with app.lock:
   if p=="/api/state":return self.out({"title":app.page.title(),"url":app.page.url,"width":1280,"height":800,"image":base64.b64encode(app.page.screenshot(type="jpeg",quality=65)).decode()})
   if p=="/api/dom":return self.out(app.tree())
  return self.out({"error":"Not found"},404)
 def do_POST(self):
  if not self.auth():return self.out({"error":"Unauthorized"},403)
  try:
   n=int(self.headers.get("content-length","0"));d=json.loads(self.rfile.read(n) or b"{}");p=urlparse(self.path).path
   with app.lock:
    if p=="/api/navigate":
     u=d.get("url","");v=urlparse(u)
     if v.scheme not in ("http","https") or not v.netloc:raise ValueError("Only HTTP/HTTPS URLs are supported.")
     app.page.goto(u,wait_until="domcontentloaded",timeout=60000);return self.out({"ok":True})
    if p=="/api/reload":app.page.reload(wait_until="domcontentloaded",timeout=60000);return self.out({"ok":True})
    if p=="/api/click":app.page.mouse.click(float(d["x"]),float(d["y"]));return self.out({"ok":True})
    if p=="/api/pick":
     v=app.pick(float(d["x"]),float(d["y"]))
     if not v:raise ValueError("No element at that position.")
     return self.out(v)
    if p=="/api/element":
     v=app.element(str(d.get("id","")))
     if not v:raise ValueError("Element changed; refresh and select it again.")
     return self.out(v)
    if p=="/api/highlight":
     app.page.evaluate("""id=>{document.querySelectorAll('[data-omni-highlight]').forEach(e=>{e.style.outline='';e.removeAttribute('data-omni-highlight')});let e=document.querySelector('[data-omni-id="'+CSS.escape(id)+'"]');if(e){e.setAttribute('data-omni-highlight','1');e.style.outline='3px solid #2998ff';e.scrollIntoView({block:'center'})}}""",str(d.get("id","")));return self.out({"ok":True})
    if p=="/api/select":
     u=d.get("url","")
     if urlparse(u).scheme not in ("http","https"):raise ValueError("Invalid URL")
     cookies=app.context.cookies([u])
     cookie_data=[{"name":c["name"],"value":c["value"],"domain":c.get("domain"),"path":c.get("path","/"),"secure":c.get("secure",False)} for c in cookies]
     print("SELECTED:"+json.dumps({"url":u,"referer":d.get("referer") or app.page.url,"cookies":cookie_data}),flush=True);return self.out({"ok":True})
   return self.out({"error":"Not found"},404)
  except Exception as e:return self.out({"error":str(e)[:500]},400)
def main():
 global app
 a=argparse.ArgumentParser();a.add_argument("--port",type=int,required=True);a.add_argument("--token",required=True);x=a.parse_args();app=App(x.port,x.token)
 s=HTTPServer(("127.0.0.1",x.port),H);s.daemon_threads=True
 signal.signal(signal.SIGTERM,lambda *_:(app.stop(),sys.exit(0)))
 app.tunnel=subprocess.Popen(["cloudflared","tunnel","--no-autoupdate","--url","http://127.0.0.1:"+str(x.port)],stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,text=True)
 end=time.time()+50;url=None
 while time.time()<end:
  line=app.tunnel.stderr.readline()
  m=re.search(r"https://[a-z0-9-]+\.trycloudflare\.com",line or "",re.I)
  if m:url=m.group(0);break
  if app.tunnel.poll() is not None:break
 if not url:app.stop();raise RuntimeError("Cloudflare tunnel did not return a public URL.")
 print("READY:"+json.dumps({"url":url+"/?k="+x.token}),flush=True)
 try:s.serve_forever()
 finally:s.server_close();app.stop()
if __name__=="__main__":main()
