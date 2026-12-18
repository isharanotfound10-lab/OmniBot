import {spawn} from "node:child_process";
import {mkdtemp,rm,stat,rename,readFile} from "node:fs/promises";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {sessionKey,storeSession} from "../../core/reply-session.js";

const resolver=fileURLToPath(new URL("../../../scripts/javhd_downloader.py",import.meta.url));
const searcher=fileURLToPath(new URL("../../../scripts/javhd_search.py",import.meta.url));
const downloader=fileURLToPath(new URL("../../../scripts/direct_file_downloader.py",import.meta.url));
const pending=new Map(),active=new Set(),TTL=20*60*1000;
const keyFor=c=>c.chat+":"+(c.senderJid||c.sender);
const extract=s=>(s.match(/https?:\/\/[^\s<>\]]+/i)?.[0]||"").replace(/[),.]+$/,"");

function runSearch(query,screenshot){
 return new Promise((resolve,reject)=>{
  const p=spawn("python3",[searcher,query,"--page","1","--screenshot",screenshot],{stdio:["ignore","pipe","pipe"]});
  let out="",err="";
  p.stdout.on("data",d=>out+=d);
  p.stderr.on("data",d=>err+=d);
  p.on("error",reject);
  p.on("close",code=>{
   if(code!==0)return reject(new Error((err||"JAVHD search failed").trim().slice(-900)));
   try{resolve(JSON.parse(out));}catch{reject(new Error("JAVHD search returned invalid data."));}
  });
 });
}
function run(script,args,onStatus){
 return new Promise((resolve,reject)=>{
  const p=spawn("python3",[script,...args],{stdio:["ignore","pipe","pipe"]});
  let out="",err="",buf="";
  p.stdout.on("data",d=>{
   out+=d;buf+=d;
   const lines=buf.split(/[\r\n]+/);buf=lines.pop()||"";
   for(const l of lines){
    if(l.startsWith("STATUS:"))Promise.resolve(onStatus?.(l.slice(7))).catch(()=>{});
    else if(l.startsWith("PROGRESS:")){
     const m=l.match(/^PROGRESS:(\d+):(\d+):(\d+)$/);
     if(m&&m[3]!=="0")Promise.resolve(onStatus?.("Downloading video… "+m[1]+"%")).catch(()=>{});
    }
   }
  });
  p.stderr.on("data",d=>err+=d);
  p.on("error",reject);
  p.on("close",code=>code===0?resolve(out):reject(new Error((err||out||"JAVHD helper failed").trim().slice(-1100))));
 });
}
async function edit(sock,chat,key,text){if(key)try{await sock.sendMessage(chat,{text,edit:key});}catch{}}
function progressLabel(message){
 const value=String(message||"").toLowerCase();
 if(value.includes("opening javhd")||value.includes("opening mycloudz"))return "⏳ Fetching qualities…";
 if(value.includes("selected quality")||value.includes("download control"))return "⏳ Preparing download…";
 if(value.includes("clicking mycloudz"))return "⏳ Starting download…";
 if(value.startsWith("downloading video"))return "📥 "+message;
 return "⏳ Working…";
}
function menu(items){
 return ["🎬 JAVHD — choose a quality","",...items.map((x,i)=>(i+1)+". "+x.title+(x.detail?" · "+x.detail:"")),"","Reply to this message with a number."].join("\n");
}
function searchMenu(data){
 return ["🔎 JAVHD — search results","",...data.results.map((x,i)=>(i+1)+". "+x.title+(x.duration?" · "+x.duration:"")),"","Reply to this message with a number to download."].join("\n");
}

export default {
 name:"jhd",aliases:["javhd"],category:"download",
 description:"Search JavHD or download a video-page link",
 async execute(ctx){
  const {args,reply,sock,chat,config,msg}=ctx;
  const fallback=keyFor(ctx),rkey=sessionKey(ctx,fallback),current=pending.get(rkey);
  if(/^\d+$/.test(args[0]||"")){
   if(!current||Date.now()-current.createdAt>TTL){pending.delete(rkey);return reply("⌛ JAVHD selection expired. Search or send the link again.");}
   if(current.mode==="search"){
    const index=Number(args[0])-1;
    if(index<0||index>=current.results.length)return reply("❌ Choose a result from 1 to "+current.results.length+".");
    const plugin=ctx.plugins?.find(p=>p.name==="jhd");
    if(!plugin)return reply("❌ JAVHD downloader is unavailable.");
    return plugin.execute({...ctx,args:[current.results[index].url],command:"jhd"});
   }
   const index=Number(args[0])-1;
   if(index<0||index>=current.options.length)return reply("❌ Choose a quality from 1 to "+current.options.length+".");
   if(active.has(fallback))return reply("⏳ Your JAVHD download is already running.");
   active.add(fallback);
   const dir=await mkdtemp(path.join(config.tempDir,"javhd-")),statusKey=current.promptKey;
   await edit(sock,chat,statusKey,"⏳ Preparing "+current.options[index].title+"…");
   try{
    const raw=await run(resolver,["resolve",current.url,"--index",String(index)],m=>edit(sock,chat,statusKey,progressLabel(m)));
    const line=raw.split(/\r?\n/).find(x=>x.startsWith("RESULT:"));
    if(!line)throw Error("No direct download details returned.");
    const resolved=JSON.parse(line.slice(7));
    const result=await run(downloader,[resolved.url,"--output",dir,"--connections","16","--referer","https://mycloudz.cc/"],m=>edit(sock,chat,statusKey,progressLabel(m)));
    const dl=result.split(/\r?\n/).find(x=>x.startsWith("RESULT:"));
    if(!dl)throw Error("Downloader returned no file result.");
    const file=JSON.parse(dl.slice(7));let filePath=path.resolve(file.path);
    if(!filePath.startsWith(path.resolve(dir)+path.sep))throw Error("Invalid download output path.");
    const desired=String(resolved.filename||"javhd-video.mp4").replace(/[\\/:*?"<>|\x00-\x1f]/g,"_").replace(/^\.+|\s+$/g,"").slice(0,170)||"javhd-video.mp4";
    if(path.basename(filePath)!==desired){const renamed=path.join(dir,desired);await rename(filePath,renamed);filePath=renamed;}
    const info=await stat(filePath);if(!info.size)throw Error("Downloaded file is empty.");
    await edit(sock,chat,statusKey,"📤 Uploading video…");
    const sent=await sock.sendMessage(chat,{document:{url:filePath},mimetype:file.mimetype||"video/mp4",fileName:path.basename(filePath),caption:resolved.quality},{quoted:msg});
    if(!sent?.key?.id)throw Error("WhatsApp did not confirm upload.");
    await edit(sock,chat,statusKey,"✅ Video sent.");
   }catch(e){await edit(sock,chat,statusKey,"❌ Download failed.\n"+String(e.message||e).slice(0,850));}
   finally{await rm(dir,{recursive:true,force:true});active.delete(fallback);}
   return;
  }

  const input=args.join(" ").trim(),url=extract(input);
  if(!url&&input){
   if(active.has(fallback))return reply("⏳ Your JAVHD search is already running.");
   active.add(fallback);
   const work=await mkdtemp(path.join(config.tempDir,"javhd-search-"));
   const status=await reply("🔎 Searching JAVHD…");
   try{
    const screenshot=path.join(work,"javhd-results.png");
    const data=await runSearch(input,screenshot);
    if(!data.results?.length){await edit(sock,chat,status?.key,"❌ No matching JAVHD videos found.");return;}
    const image=await readFile(screenshot);
    await sock.sendMessage(chat,{image,caption:"JAVHD search thumbnails"});
    await edit(sock,chat,status?.key,"✅ Screenshot uploaded.");
    const resultsMessage=await sock.sendMessage(chat,{text:searchMenu(data)});
    const promptKey=resultsMessage?.key||status?.key;
    storeSession(pending,fallback,promptKey,{mode:"search",results:data.results,promptKey,createdAt:Date.now()});
   }catch(e){await edit(sock,chat,status?.key,"❌ JAVHD search failed.\n"+String(e.message||e).slice(0,700));}
   finally{await rm(work,{recursive:true,force:true});active.delete(fallback);}
   return;
  }

  let parsed;
  try{parsed=new URL(url);}catch{return reply("ℹ️ Usage: .jhd <search words> or .jhd https://javhd.today/<video-id>/<slug>/");}
  if(parsed.protocol!=="https:"||!["javhd.today","www.javhd.today"].includes(parsed.hostname)||!/^\/\d+\//.test(parsed.pathname))return reply("❌ Only HTTPS javhd.today video links are supported.");
  if(active.has(fallback))return reply("⏳ Your JAVHD task is already running.");
  active.add(fallback);
  const status=await reply("⏳ Fetching qualities…"),dir=await mkdtemp(path.join(config.tempDir,"javhd-options-"));
  try{
   const raw=await run(resolver,["options",url],()=>edit(sock,chat,status?.key,"⏳ Fetching qualities…"));
   const line=raw.split(/\r?\n/).find(x=>x.startsWith("RESULT:"));
   if(!line)throw Error("No quality options returned.");
   const data=JSON.parse(line.slice(7));
   if(!data.options?.length)throw Error("No downloadable qualities found.");
   await edit(sock,chat,status?.key,menu(data.options));
   storeSession(pending,fallback,status?.key,{mode:"quality",url,options:data.options,promptKey:status?.key,createdAt:Date.now()});
  }catch(e){await edit(sock,chat,status?.key,"❌ Could not fetch qualities.\n"+String(e.message||e).slice(0,800));}
  finally{await rm(dir,{recursive:true,force:true});active.delete(fallback);}
 }
};
