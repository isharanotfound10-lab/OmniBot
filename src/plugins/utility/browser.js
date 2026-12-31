import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import directDownload from "../download/d.js";
const script=fileURLToPath(new URL("../../../scripts/remote_browser.py",import.meta.url));
let active=null;
export default {
 name:"browser",aliases:[],category:"utility",description:"Start a private remote browser with an Elements inspector",
 async execute({args,reply,sock,chat,msg,config,isOwner}){
  if(!isOwner)return reply("❌ Only the bot owner can use the remote browser.");
  const action=(args[0]||"start").toLowerCase();
  if(action==="stop"){if(!active)return reply("No remote browser is running.");active.child.kill("SIGTERM");active=null;return reply("🛑 Remote browser stopped.");}
  if(action==="status")return reply(active?.url?"🌐 Browser running:\n"+active.url:"No remote browser is running.");
  if(active)return reply("A remote browser is already running:\n"+(active.url||"Starting…")+"\nUse .browser stop to restart it.");
  const token=randomBytes(24).toString("hex"),port=18000+Math.floor(Math.random()*20000);
  const child=spawn("python3",[script,"--port",String(port),"--token",token],{stdio:["ignore","pipe","pipe"]});
  const session={child,url:null};active=session;let buffer="",err="";
  child.stdout.setEncoding("utf8");child.stderr.setEncoding("utf8");
  child.stdout.on("data",chunk=>{buffer+=chunk;let lines=buffer.split(/\r?\n/);buffer=lines.pop()||"";for(const line of lines){
   if(line.startsWith("READY:")){try{session.url=JSON.parse(line.slice(6)).url;void sock.sendMessage(chat,{text:"🌐 *Remote browser ready*\n"+session.url+"\n\nBrowse the site, tap *Select element*, then tap the element on the page. In Elements, inspect its attributes and press *Select this URL* to download it and send it here."},{quoted:msg});}catch{}}
   if(line.startsWith("SELECTED:")){try{const v=JSON.parse(line.slice(9));void directDownload.execute({args:[v.url,v.referer],downloadCookies:v.cookies,reply:t=>sock.sendMessage(chat,{text:String(t)},{quoted:msg}),sock,chat,msg,config});}catch(e){void sock.sendMessage(chat,{text:"❌ Selected URL failed: "+e.message});}}
  }});
  child.stderr.on("data",c=>{err=(err+c).slice(-5000)});
  child.once("error",e=>{if(active===session)active=null;void sock.sendMessage(chat,{text:"❌ Browser startup failed: "+e.message},{quoted:msg})});
  child.once("exit",code=>{if(active===session)active=null;if(code!==0)void sock.sendMessage(chat,{text:"⚠️ Remote browser stopped.\n"+(err.trim().slice(-700)||"Exit code "+code)},{quoted:msg})});
  await reply("🚀 Starting GitHub Chromium and the private Elements inspector. I'll send the access link when ready.");
 }
};