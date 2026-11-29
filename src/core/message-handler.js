import {isOwner} from "./permissions.js";
import {readFile} from "node:fs/promises";
import path from "node:path";
const messageCache=new Map();
async function readJson(file,fallback){try{return JSON.parse(await readFile(file,"utf8"));}catch(e){if(e.code==="ENOENT")return fallback;throw e;}}
function getText(message){const m=message?.message;return m?.conversation||m?.extendedTextMessage?.text||m?.imageMessage?.caption||m?.videoMessage?.caption||m?.documentMessage?.caption||"";}
function matchesOwnerNumber(jid,number){if(!jid||!number)return false;return String(jid).split("@")[0].split(":")[0].replace(/\D/g,"")===String(number).replace(/\D/g,"");}
export function createMessageHandler({sock,commandHandler,rateLimiter,config,logger}){
 const dataFile=path.join(config.dataDir,"settings.json"),groupsFile=path.join(config.dataDir,"groups.json");
 sock.ev.on("group-participants.update",async update=>{
  try{const groups=await readJson(groupsFile,{});const setting=groups[update.id]||{};const added=update.action==="add",text=added?setting.welcome:setting.goodbye;if(!text)return;
   for(const jid of update.participants||[]){const message=String(text).replace(/@user/gi,"@"+jid.split("@")[0]);await sock.sendMessage(update.id,{text:message,mentions:[jid]});}
  }catch(e){logger.warn({err:e},"Could not send group welcome/goodbye");}
 });
 sock.ev.on("messages.update",async updates=>{
  for(const item of updates||[]){const protocol=item.update?.message?.protocolMessage;if(protocol?.type!==0&&protocol?.type!=="REVOKE")continue;
   const key=protocol.key;const cached=messageCache.get(key?.remoteJid+":"+key?.id);if(!cached)continue;
   try{const settings=await readJson(dataFile,{});if(!settings.antidelete)continue;const text=getText(cached);if(text)await sock.sendMessage(key.remoteJid,{text:"🛡️ *Deleted message recovered*\n"+text});else await sock.sendMessage(key.remoteJid,{forward:cached});}
   catch(e){logger.warn({err:e},"Could not recover deleted message");}
  }
 });
 return async function onMessage({messages,type}){
  if(type!=="notify")return;
  for(const msg of messages||[]){
   if(!msg.message||msg.key?.remoteJid==="status@broadcast")continue;
   const chat=msg.key.remoteJid;
   const isGroup=chat.endsWith("@g.us");
   const revoke=msg.message?.protocolMessage;
   if(revoke&&(revoke.type===0||revoke.type==="REVOKE")){
    const original=revoke.key;const cached=messageCache.get(original?.remoteJid+":"+original?.id);
    if(cached){try{const settings=await readJson(dataFile,{});if(settings.antidelete){const deletedText=getText(cached);if(deletedText)await sock.sendMessage(original.remoteJid,{text:"🛡️ *Deleted message recovered*\n"+deletedText});else await sock.sendMessage(original.remoteJid,{forward:cached});}}catch(e){logger.warn({err:e},"Could not recover deleted message");}}
    continue;
   }
   const cacheKey=chat+":"+msg.key.id;messageCache.set(cacheKey,msg);
   if(messageCache.size>3000)messageCache.delete(messageCache.keys().next().value);
   const senderJid=msg.key.participant||(msg.key?.fromMe?sock.user?.id:chat)||chat;
   const sender=senderJid.split("@")[0].split(":")[0];
   const owner=Boolean(msg.key?.fromMe)||isOwner(sender,config.ownerNumber)||matchesOwnerNumber(msg.key?.participantAlt,config.ownerNumber)||matchesOwnerNumber(sock.user?.id,config.ownerNumber)||matchesOwnerNumber(sock.user?.lid,config.ownerNumber);
   if(msg.key?.fromMe&&!owner)continue;
   const text=getText(msg);const settings=await readJson(dataFile,{mode:"public",blocked:[]});
   if(settings.autoread)try{await sock.readMessages([msg.key]);}catch{}
   const activePrefix=settings.prefix||config.prefix;
   const reply=async(content,options={})=>sock.sendMessage(chat,{text:String(content),...options},{quoted:msg});
   const react=async(emoji)=>{try{await sock.sendMessage(chat,{react:{text:emoji,key:msg.key}});}catch(error){logger.debug({err:error},"Could not react to command message");}};
   if(!text.startsWith(activePrefix)){
    await commandHandler({sock,msg,chat,sender,senderJid,text,isGroup,isOwner:owner,reply,react,logger,prefix:activePrefix});
    continue;
   }
   if(!owner&&(settings.maintenance||settings.mode==="private"))continue;
   if(!owner&&settings.blocked?.includes(sender))continue;
   if(isGroup&&!owner){const groups=await readJson(groupsFile,{});if(groups[chat]?.muted&&text.slice(activePrefix.length).trim().split(/\s+/)[0].toLowerCase()!=="unmute")continue;}
   const limited=rateLimiter.check(chat+":"+sender);
   if(!limited.allowed&&!owner){await reply("⏳ Please wait "+Math.ceil(limited.retryAfterMs/1000)+"s before using another command.");continue;}
   await commandHandler({sock,msg,chat,sender,senderJid,text,isGroup,isOwner:owner,reply,react,logger,prefix:activePrefix});
  }
 };
}