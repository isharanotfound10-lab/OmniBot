import { isOwner } from "./permissions.js";

function getText(message) {
  const m = message?.message;
  return m?.conversation || m?.extendedTextMessage?.text || m?.imageMessage?.caption
    || m?.videoMessage?.caption || m?.documentMessage?.caption || "";
}

export function createMessageHandler({ sock, commandHandler, rateLimiter, config, logger }) {
  return async function onMessage({ messages, type }) {
    if (type !== "notify") return;
    for (const msg of messages || []) {
      if (!msg.message || msg.key?.fromMe || msg.key?.remoteJid === "status@broadcast") continue;
      const chat = msg.key.remoteJid;
      const senderJid = msg.key.participant || chat;
      const sender = senderJid.split("@")[0].split(":")[0];
      const text = getText(msg);
      if (!text.startsWith(config.prefix)) continue;
      const isGroup = chat.endsWith("@g.us");
      const owner = isOwner(sender, config.ownerNumber);
      const limited = rateLimiter.check(chat + ":" + sender);
      const reply = async (content, options = {}) =>
        sock.sendMessage(chat, { text: String(content) }, { quoted: msg, ...options });
      if (!limited.allowed && !owner) {
        await reply("⏳ Please wait " + Math.ceil(limited.retryAfterMs / 1000) + "s before using another command.");
        continue;
      }
      await commandHandler({ sock, msg, chat, sender, senderJid, text, isGroup, isOwner: owner, reply, logger });
    }
  };
}
