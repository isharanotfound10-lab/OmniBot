import {readFile,writeFile,mkdir} from "node:fs/promises";
import path from "node:path";
async function readSettings(dir){try{return JSON.parse(await readFile(path.join(dir,"settings.json"),"utf8"));}catch(e){if(e.code==="ENOENT")return {mode:"public",blocked:[]};throw e;}}
async function save(dir,data){await mkdir(dir,{recursive:true});await writeFile(path.join(dir,"settings.json"),JSON.stringify(data,null,2),{mode:0o600});}
export default {
 name:"mode",aliases:["restart","shutdown","setprefix","block","unblock","broadcast","enable","disable","plugins","pluginlist","setname","setbio","setpp","maintenance","antidelete","autoread"],
 category:"owner",description:"Owner-only bot controls",
 async execute({reply,args,command,isOwner,config,sock,msg,logger}) {
  if(!isOwner)return reply("🔒 *Bot owner only!* This command is for the person who owns OmniBot.");
  const s=await readSettings(config.dataDir);
  if(command==="mode"){const v=(args[0]||"").toLowerCase();if(!["public","private"].includes(v))return reply("Use .mode public or .mode private. Current: "+(s.mode||"public"));s.mode=v;await save(config.dataDir,s);return reply(v==="private"?"🔒 Private mode enabled.":"🌍 Public mode enabled.");}
  if(command==="setprefix"){const v=args[0]||"";if(!v||v.length>4||/\s/.test(v))return reply("Use .setprefix ! (1–4 symbols).");s.prefix=v;await save(config.dataDir,s);return reply("✅ Prefix changed to *"+v+"*");}
  if(command==="block"||command==="unblock"){const n=(args[0]||"").replace(/\D/g,"");if(!n)return reply("Use ."+command+" 947XXXXXXXX");s.blocked||=[];s.blocked=command==="block"?[...new Set([...s.blocked,n])]:s.blocked.filter(x=>x!==n);await save(config.dataDir,s);return reply(command==="block"?"🚫 Number blocked.":"✅ Number unblocked.");}
  if(command==="setname"){const v=args.join(" ").trim();if(!v)return reply("Use .setname New bot name");await sock.updateProfileName(v);s.botName=v;await save(config.dataDir,s);return reply("✅ WhatsApp profile name updated. Restart to update menu branding.");}
  if(command==="setbio"){const v=args.join(" ").trim();if(!v)return reply("Use .setbio Your status text");await sock.updateProfileStatus(v);return reply("✅ WhatsApp profile bio updated.");}
  if(command==="setpp"){
   const ctx=msg?.message?.extendedTextMessage?.contextInfo||{};const image=ctx.quotedMessage?.imageMessage||msg?.message?.imageMessage;
   if(!image)return reply("🖼️ Reply to an image with .setpp, or send an image with the caption .setpp.");
   try{const {downloadMediaMessage}=await import("@whiskeysockets/baileys");const source=ctx.quotedMessage?{key:{remoteJid:msg.key.remoteJid,id:ctx.stanzaId,participant:ctx.participant},message:ctx.quotedMessage}:msg;const buffer=await downloadMediaMessage(source,"buffer",{}, {logger});await sock.updateProfilePicture(sock.user.id,buffer);return reply("✅ Profile picture updated.");}
   catch(e){return reply("❌ I couldn't update the picture: "+String(e.message||e).slice(0,120));}
  }
  if(command==="maintenance"){const v=(args[0]||"").toLowerCase();if(!["on","off"].includes(v))return reply("Use .maintenance on or .maintenance off");s.maintenance=v==="on";await save(config.dataDir,s);return reply(s.maintenance?"🛠️ Maintenance mode enabled. Only the owner can use commands.":"✅ Maintenance mode disabled.");}
  if(command==="antidelete"||command==="autoread"){const v=(args[0]||"").toLowerCase();if(!["on","off"].includes(v))return reply("Use ."+command+" on or ."+command+" off");s[command]=v==="on";await save(config.dataDir,s);return reply("✅ "+(command==="antidelete"?"Anti-delete":"Auto-read")+(s[command]?" enabled.":" disabled."));}
  if(command==="plugins"||command==="pluginlist")return reply("🧩 Plugin controls are not implemented yet. Use .menu to browse commands.");
  if(command==="enable"||command==="disable")return reply("🧩 Per-plugin enable/disable is not available yet.");
  if(command==="broadcast")return reply("📣 Broadcast is disabled until an opt-in recipient list is implemented.");
  if(command==="restart"||command==="shutdown"){await reply(command==="restart"?"♻️ Restarting OmniBot.":"🛑 Shutting OmniBot down.");setTimeout(()=>process.exit(0),500);}
 }
};