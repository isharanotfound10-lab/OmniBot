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

function getJidContext(msg) {
  return msg?.message?.extendedTextMessage?.contextInfo
    || msg?.message?.imageMessage?.contextInfo
    || msg?.message?.videoMessage?.contextInfo
    || msg?.message?.documentMessage?.contextInfo
    || msg?.message?.audioMessage?.contextInfo
    || msg?.message?.stickerMessage?.contextInfo
    || null;
}

function canonicalJid(jid) {
  return String(jid || "").replace(/:\\d+(?=@)/, "");
}

function resolveTarget(input) {
  const value = String(input || "").trim();
  if (!value) throw new Error("Enter a WhatsApp JID or phone number.");
  if (/^[^\\s@]+@(s\\.whatsapp\\.net|g\\.us|lid)$/.test(value)) return value;
  const digits = value.replace(/[\\s()+-]/g, "");
  if (!/^\\d{7,15}$/.test(digits)) {
    throw new Error("That doesn't look like a valid WhatsApp JID or phone number.");
  }
  const international = digits.startsWith("0") ? "94" + digits.slice(1) : digits;
  return international + "@s.whatsapp.net";
}

export default {
  name: "jid",
  aliases: ["forward"],
  category: "utility",
  description: "Show a chat JID or forward one or multiple original messages",
  async execute({ reply, args, command, sock, msg, chat, senderJid, messageCache, text }) {
    if (command === "jid") {
      const jidContext = getJidContext(msg);
      // A DM's remoteJid is the contact, never senderJid (which is the bot on its own messages).
      // In groups, show the group unless the command is a reply to a participant's message.
      const jid = chat.endsWith("@g.us")
        ? (jidContext?.participant || jidContext?.participantAlt || chat)
        : chat;
      return sock.sendMessage(chat, { text: canonicalJid(jid) }, { quoted: msg });
    }

    const rawCommand = String(text || "").trim();
    const targetInput = args[0];
    let target;
    try {
      target = resolveTarget(targetInput);
    } catch (error) {
      return reply("❌ " + error.message);
    }

    // Keep everything after the destination intact, including pasted newlines.
    const targetPosition = rawCommand.indexOf(String(targetInput), rawCommand.indexOf(command) + command.length);
    const pastedText = targetPosition >= 0
      ? rawCommand.slice(targetPosition + String(targetInput).length).trim()
      : "";

    if (pastedText) {
      if (!messageCache) return reply("❌ Multi-message forwarding cache is unavailable.");
      const result = await messageCache.find(chat, pastedText);
      if (result.error) {
        return reply("❌ " + result.error + "\\nNothing was forwarded.");
      }
      let sent = 0;
      try {
        for (const original of result.messages) {
          await sock.sendMessage(target, { forward: original });
          sent += 1;
        }
      } catch (error) {
        return reply(`⚠️ Forwarding stopped after ${sent}/${result.messages.length} messages. Check the destination and try again.`);
      }
      return reply(`✅ Forwarded all ${sent} original messages in the copied order.`);
    }

    const quoted = getQuotedMessage(msg);
    if (!quoted) {
      return reply(
        "📨 *How to use*\\n" +
        "• Single: reply to a message, then send .forward <number/JID>\\n" +
        "• One copied message: .forward <number/JID> <copied message text>\\n" +
        "• Multiple: .forward <number/JID> followed by the copied messages.\\n" +
        "Copied text is matched against messages cached from this chat; ambiguous matches are rejected."
      );
    }

    try {
      await sock.sendMessage(target, { forward: quoted });
      return reply("✅ Message forwarded.");
    } catch (error) {
      return reply("❌ I couldn't forward that message. Check the destination JID/number and try again.");
    }
  }
};
