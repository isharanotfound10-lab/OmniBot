import {spawn} from "node:child_process";
import {mkdtemp,rm,stat} from "node:fs/promises";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {sessionKey,storeSession} from "../../core/reply-session.js";
const resolver=fileURLToPath(new URL("../../../scripts/javhd_downloader.py",import.meta.url));
const downloader=fileURLToPath(new URL("../../../scripts/direct_file_downloader.py",import.meta.url));
const pending=new Map(),active=new Set(),TTL=20*60*1000;
const keyFor=c=>c.chat+":"+(c.senderJid||c.sender);
const extract=s=>(s.match(/https?:\/\/[^\s<>\]]+/i)?.[0]||"").replace(/[),.]+$/,"");
function run(script,args,onStatus){
 return new Promise((resolve,reject)=>{const p=spawn("python3",[script,...args],{stdio:["ignore","pipe","pipe"]});let out="",err="",buf="";
 p.stdout.on("data",d=>{out+=d;buf+=d;const lines=buf.split(/[\r\n]+/);buf=lines.pop()||"";for(const l of lines){if(l.startsWith("STATUS:"))Promise.resolve(onStatus?.(l.slice(7))).catch(()=>{});else if(l.startsWith("PROGRESS:")){const m=l.match(/^PROGRESS:(\\d+):(\\d+):(\\d+)$/);if(m)Promise.resolve(onStatus?.("Downloading video… "+m[1]+"%")).catch(()=>{});}}});
 p.stderr.on("data",d=>err+=d);p.on("error",reject);p.on("close",code=>code===0?resolve(out):reject(new Error((err||out||"JavHD helper failed").trim().slice(-1100))));});
}
async function edit(sock,chat,key,text){if(key)try{await sock.sendMessage(chat,{text,edit:key});}catch{}}
function menu(items){return ["🎬 JAVHD — choose a quality","",...items.map((x,i)=>(i+1)+". "+x.title+(x.detail?" · "+x.detail:"")),"","Reply with a quality number.","Selection expires in 20 minutes."].join("\n");}
export default {name:"jhd",aliases:["javhd"],category:"download",description:"Download JavHD videos through Mycloudz",async execute(ctx){
 const {args,reply,sock,chat,config,msg}=ctx,fallback=keyFor(ctx),rkey=sessionKey(ctx,fallback),current=pending.get(rkey);
 if(args[0]?.toLowerCase()==="reply"){
  if(!current||Date.now()-current.createdAt>TTL){pending.delete(rkey);return reply("⌛ JAVHD selection expired. Send the link again.");}
  const n=args.slice(1).join(" ").trim();if(!/^\d+$/.test(n))return reply("❌ Reply with a quality number.");
  const index=Number(n)-1;if(index<0||index>=current.options.length)return reply("❌ Choose a number from 1 to "+current.options.length+".");
  if(active.has(fallback))return reply("⏳ Your JAVHD download is already running.");active.add(fallback);
  const dir=await mkdtemp(path.join(config.tempDir,"javhd-")),status=await reply("🎬 JAVHD — preparing "+current.options[index].title+"…");
  try{
   const raw=await run(resolver,["resolve",current.url,"--index",String(index)],m=>edit(sock,chat,status?.key,"🎬 JAVHD — "+m));
   const line=raw.split(/\r?\n/).find(x=>x.startsWith("RESULT:"));if(!line)throw Error("No direct download details returned.");
   const resolved=JSON.parse(line.slice(7));
   const result=await run(downloader,[resolved.url,"--output",dir,"--connections","16","--referer","https://mycloudz.cc/"],m=>edit(sock,chat,status?.key,"📥 JAVHD — "+m));
   const dl=result.split(/\r?\n/).find(x=>x.startsWith("RESULT:"));if(!dl)throw Error("Downloader returned no file result.");
   const file=JSON.parse(dl.slice(7)),filePath=path.resolve(file.path);
   if(!filePath.startsWith(path.resolve(dir)+path.sep))throw Error("Invalid download output path.");
   const info=await stat(filePath);if(!info.size)throw Error("Downloaded file is empty.");
   await edit(sock,chat,status?.key,"📤 JAVHD — uploading video…");
   const sent=await sock.sendMessage(chat,{document:{url:filePath},mimetype:file.mimetype||"video/mp4",fileName:path.basename(filePath),caption:"✅ JAVHD · "+resolved.quality},{quoted:msg});
   if(!sent?.key?.id)throw Error("WhatsApp did not confirm upload.");
   await edit(sock,chat,status?.key,"✅ JAVHD video sent successfully.");
  }catch(e){await edit(sock,chat,status?.key,"❌ JAVHD download failed.\n"+String(e.message||e).slice(0,850));}
  finally{await rm(dir,{recursive:true,force:true});active.delete(fallback);}return;
 }
 const url=extract(args.join(" ").trim());let parsed;try{parsed=new URL(url);}catch{return reply("ℹ️ Usage: .jhd https://javhd.today/<video-id>/<slug>/");}
 if(parsed.protocol!=="https:"||!["javhd.today","www.javhd.today"].includes(parsed.hostname)||!/^\/\d+\//.test(parsed.pathname))return reply("❌ Only HTTPS javhd.today video links are supported.");
 if(active.has(fallback))return reply("⏳ Your JAVHD task is already running.");active.add(fallback);
 const status=await reply("🎬 JAVHD — opening video page…"),dir=await mkdtemp(path.join(config.tempDir,"javhd-options-"));
 try{
  const raw=await run(resolver,["options",url],m=>edit(sock,chat,status?.key,"🎬 JAVHD — "+m));
  const line=raw.split(/\r?\n/).find(x=>x.startsWith("RESULT:"));if(!line)throw Error("No quality options returned.");
  const data=JSON.parse(line.slice(7));if(!data.options?.length)throw Error("No downloadable qualities found.");
  const prompt=await reply(menu(data.options));storeSession(pending,fallback,prompt?.key,{url,options:data.options,createdAt:Date.now()});
  await edit(sock,chat,status?.key,"✅ JAVHD — quality options ready. Reply with a number.");
 }catch(e){await edit(sock,chat,status?.key,"❌ JAVHD could not load options.\n"+String(e.message||e).slice(0,800));}
 finally{await rm(dir,{recursive:true,force:true});active.delete(fallback);}
}};
