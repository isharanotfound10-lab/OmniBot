function jidFrom(input) {
  const value=String(input||"").trim();
  if(/^\d{5,20}@(s\.whatsapp\.net|g\.us)$/.test(value)) return value;
  if(/^\d{5,20}$/.test(value)) return value+"@s.whatsapp.net";
  return null;
}
export default {
  name:"jid", aliases:["forward"], category:"utility",
  description:"Show a chat/sender JID or forward a replied message to a JID",
  async execute({sock,chat,msg,args,reply,command,isGroup}) {
    const info=msg?.message?.extendedTextMessage?.contextInfo||{};
    if(command==="jid") {
      const mentioned=info.mentionedJid||[];
      const lines=["🆔 *WhatsApp JID details*","", "💬 Chat: "+chat];
      if(isGroup) lines.push("👤 Sender: "+(msg.key.participant||"Not available"));
      if(info.participant) lines.push("↩️ Replied sender: "+info.participant);
      if(mentioned.length) lines.push("🏷️ Mentioned: "+mentioned.join(", "));
      lines.push("","Tip: reply to someone's message with *.jid* to see their JID.");
      return reply(lines.join("\n"));
    }
    const target=jidFrom(args[0]);
    if(!target) return reply("📨 *How to use:* .forward 947XXXXXXXX\nYou can use a phone number, a personal JID, or a group JID ending in @g.us.");
    if(target==="status@broadcast"||target===chat&&target.endsWith("@g.us")===false) return reply("⚠️ That destination is not allowed.");
    const quoted=info.quotedMessage;
    if(!quoted) return reply("↩️ Reply to the message or file you want to forward, then send *.forward <jid>*.");
    const quotedMessage={
      key:{remoteJid:chat,id:info.stanzaId,participant:info.participant,fromMe:false},
      message:quoted
    };
    try {
      await sock.sendMessage(target,{forward:quotedMessage});
      return reply("✅ *Forward sent!*\nDestination: "+target+"\nI forwarded the original message without intentionally saving its media to local storage. WhatsApp may still need to retrieve unavailable media.");
    } catch(error) {
      return reply("❌ I couldn't forward that message. It may have expired, be unavailable, or not be supported.\nDetails: "+String(error?.message||"Unknown error").slice(0,140));
    }
  }
};