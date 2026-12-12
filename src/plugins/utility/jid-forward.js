function getQuotedMessage(msg) {
  const context = msg?.message?.extendedTextMessage?.contextInfo
    || msg?.message?.imageMessage?.contextInfo
    || msg?.message?.videoMessage?.contextInfo
    || msg?.message?.documentMessage?.contextInfo
    || msg?.message?.audioMessage?.contextInfo
    || msg?.message?.stickerMessage?.contextInfo;
  if (!context?.quotedMessage) return null;
  return {
    key: {
      remoteJid: msg.key.remoteJid,
      id: context.stanzaId,
      participant: context.participant,
      fromMe: false
    },
    message: context.quotedMessage
  };
}

function resolveTarget(input) {
  const value = String(input || "").trim();
  if (!value) throw new Error("Enter a WhatsApp JID or phone number.");

  if (/^[^\s@]+@(s\.whatsapp\.net|g\.us|lid)$/.test(value)) return value;

  const digits = value.replace(/[\s()+-]/g, "");
  if (!/^\d{7,15}$/.test(digits)) {
    throw new Error("That doesn't look like a valid WhatsApp JID or phone number.");
  }

  // Accept Sri Lankan local format (07XXXXXXXX) and international format (947XXXXXXXX).
  const international = digits.startsWith("0") ? "94" + digits.slice(1) : digits;
  return international + "@s.whatsapp.net";
}

export default {
  name: "jid",
  aliases: ["forward"],
  category: "utility",
  description: "Show the current chat JID or forward a replied message to a JID/number",
  async execute({ reply, args, command, sock, msg, chat, senderJid }) {
    if (command === "jid") {
      const jid = chat.endsWith("@g.us") ? chat : (senderJid || chat);
      return sock.sendMessage(chat, { text: jid }, { quoted: msg });
    }

    if (!args.length) {
      return reply("📨 *How to use:* .forward <jid or phone number>\nReply to the message you want to forward, then send the command.\nExample: .forward 94761234567");
    }

    const quoted = getQuotedMessage(msg);
    if (!quoted) return reply("❌ Reply to the message you want to forward, then use .forward <jid or number>.");

    let target;
    try {
      target = resolveTarget(args.join(" "));
    } catch (error) {
      return reply("❌ " + error.message);
    }

    try {
      await sock.sendMessage(target, { forward: quoted });
      return reply("✅ Message forwarded.");
    } catch (error) {
      return reply("❌ I couldn't forward that message. Check the destination JID/number and try again.");
    }
  }
};
