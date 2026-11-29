import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
async function settingsFor(dataDir){const file=path.join(dataDir,"groups.json");try{return JSON.parse(await readFile(file,"utf8"));}catch(e){if(e.code==="ENOENT")return {};throw e;}}
async function save(dataDir,data){await mkdir(dataDir,{recursive:true});await writeFile(path.join(dataDir,"groups.json"),JSON.stringify(data,null,2),{mode:0o600});}
export default {
 name:"groupinfo",
 aliases:["admins","tagall","hidetag","kick","add","promote","demote","welcome","goodbye","warn","warnings","mute","unmute","delete","lock","unlock","groupname","groupdesc","setwelcome","setgoodbye"],
 category:"group",description:"Group administration, moderation and settings",
 async execute({sock,chat,args,reply,isGroup,isOwner,senderJid,command,msg,config}) {
  if(!isGroup)return reply("👥 This command only works inside a WhatsApp group.");
  const metadata=await sock.groupMetadata(chat), participants=metadata.participants||[];
  const digits=v=>String(v||"").split("@")[0].split(":")[0].replace(/\D/g,"");
  const senderParticipant=participants.find(p=>p.id===senderJid||p.phoneNumber===senderJid||(digits(p.id)&&digits(p.id)===digits(senderJid)));
  const senderAdmin=Boolean(senderParticipant?.admin)||isOwner;
  const bot=participants.find(p=>p.id===sock.user?.id||digits(p.id)===digits(sock.user?.id));
  const botAdmin=Boolean(bot?.admin);
  const data=await settingsFor(config.dataDir);data[chat] ||= {warnings:{},muted:false};
  const state=data[chat];
  const mentioned=msg?.message?.extendedTextMessage?.contextInfo?.mentionedJid||[];
  const quoted=msg?.message?.extendedTextMessage?.contextInfo||{};
  const target=mentioned[0]||quoted.participant;
  const targetDigits=digits(target);
  const requireAdmin=()=>{if(!senderAdmin){reply("🔒 Only a group admin can use this command.");return false;}return true;};
  if(command==="groupinfo")return reply("👥 *Group info*\nName: "+metadata.subject+"\nMembers: "+participants.length+"\nAdmins: "+participants.filter(p=>p.admin).length);
  if(command==="admins"){const a=participants.filter(p=>p.admin);return reply("🛡️ *Group admins*\n"+a.map(p=>"• @"+p.id.split("@")[0]).join("\n"),{mentions:a.map(p=>p.id)});}
  if(command==="tagall"||command==="hidetag"){if(!requireAdmin())return;const ms=participants.map(p=>p.id).filter(Boolean);const txt=args.join(" ")||"Hello everyone!";return sock.sendMessage(chat,{text:(command==="tagall"?"📢 "+txt+"\n"+ms.map(j=>"@"+j.split("@")[0]).join(" "):txt),mentions:ms});}
  if(command==="warn"||command==="warnings"){
   if(command==="warn"&&!requireAdmin())return;
   if(command==="warn"&&!target)return reply("⚠️ Reply to a member or mention them: .warn @member [reason]");
   if(command==="warnings"&&!target)return reply("ℹ️ Reply to a member or mention them: .warnings @member");
   const key=targetDigits||target;
   state.warnings[key] ||= [];
   if(command==="warn"){state.warnings[key].push({at:new Date().toISOString(),reason:args.slice(1).join(" ")||"No reason given",by:senderJid});await save(config.dataDir,data);return reply("⚠️ Warning added. @"+key+" now has "+state.warnings[key].length+" warning(s).",{mentions:[target]});}
   return reply("📋 *Warnings for @"+key+"*\n"+(state.warnings[key].length?state.warnings[key].map((w,i)=>(i+1)+". "+w.reason+" ("+w.at.slice(0,10)+")").join("\n"):"No warnings recorded."),{mentions:[target]});
  }
  if(command==="mute"||command==="unmute"){if(!requireAdmin())return;state.muted=command==="mute";await save(config.dataDir,data);return reply(command==="mute"?"🔇 Bot commands are now muted in this group. Use .unmute to re-enable them.":"🔔 Bot commands are active again in this group.");}
  if(command==="lock"||command==="unlock"){if(!requireAdmin())return;if(!botAdmin)return reply("⚠️ I need to be a group admin to change group permissions.");await sock.groupSettingUpdate(chat,command==="lock"?"announcement":"not_announcement");return reply(command==="lock"?"🔒 Only admins can send messages now.":"🔓 All members can send messages again.");}
  if(command==="groupname"){if(!requireAdmin())return;const name=args.join(" ").trim();if(!name)return reply("Use: .groupname New group name");await sock.groupUpdateSubject(chat,name);return reply("✅ Group name updated.");}
  if(command==="groupdesc"){if(!requireAdmin())return;const desc=args.join(" ").trim();if(!desc)return reply("Use: .groupdesc New description");await sock.groupUpdateDescription(chat,desc);return reply("✅ Group description updated.");}
  if(command==="setwelcome"||command==="setgoodbye"){if(!requireAdmin())return;const text=args.join(" ").trim();state[command==="setwelcome"?"welcome":"goodbye"]=text;await save(config.dataDir,data);return reply(text?"✅ Message saved. (Automatic join/leave delivery will be enabled in the next event-handler update.)":"ℹ️ Provide message text to save, e.g. ."+command+" Welcome @user!");}
  if(command==="delete"){if(!requireAdmin())return;const key=quoted.stanzaId;if(!key)return reply("↩️ Reply to a message with .delete.");const participant=quoted.participant;const fromMe=participant===sock.user?.id||(!participant&&msg.key.fromMe);if(!fromMe)return reply("⚠️ WhatsApp only lets the bot delete messages it sent. Ask the sender or a group admin to delete this one.");return sock.sendMessage(chat,{delete:{remoteJid:chat,id:key,participant,fromMe}});}
  if(["kick","add","promote","demote"].includes(command)){
   if(!requireAdmin())return;const raw=(args[0]||"").replace(/\D/g,"");let person=target?participants.find(p=>p.id===target||p.phoneNumber===target)||{id:target}:participants.find(p=>digits(p.id)===raw||digits(p.phoneNumber)===raw);
   if(!person?.id&&command==="add"&&raw)person={id:raw+"@s.whatsapp.net"};
   if(!person?.id)return reply("Use ."+command+" @member (or a phone number for .add).");
   if(command!=="add"&&!participants.some(p=>p.id===person.id))return reply("❌ That person is not in this group.");
   const action={kick:"remove",add:"add",promote:"promote",demote:"demote"}[command];
   try{const result=await sock.groupParticipantsUpdate(chat,[person.id],action);const status=result?.[0]?.status;if(status==="200"||status===200)return reply("✅ "+({kick:"Member removed.",add:"Invite request sent.",promote:"Member promoted.",demote:"Admin role removed."}[command]));return reply("⚠️ WhatsApp did not confirm the action. Status: "+(status||"unknown"));}
   catch(e){return reply("❌ Action failed: "+String(e.message||e).slice(0,140));}
  }
  if(command==="welcome"||command==="goodbye")return reply("👋 Set the message with .set"+command+" Your message");
 }
};