import { isOwner } from "./permissions.js";
import { readFile } from "node:fs/promises";
import path from "node:path";

async function getSettings(dataDir) {
  try { return JSON.parse(await readFile(path.join(dataDir, "settings.json"), "utf8")); }
  catch (error) { if (error.code === "ENOENT") return { mode: "public", blocked: [] }; throw error; }
}

function getText(message) {
  const m = message?.message;
  return m?.conversation || m?.extendedTextMessage?.text || m?.imageMessage?.caption
    || m?.videoMessage?.caption || m?.documentMessage?.caption || "";
}

function matchesOwnerNumber(jid, ownerNumber) {
  if (!jid || !ownerNumber) return false;
  const number = String(jid).split("@")[0].split(":")[0].replace(/\D/g, "");
  return number === String(ownerNumber).replace(/\D/g, "");
}

export function createMessageHandler({ sock, commandHandler, rateLimiter, config, logger }) {
  return async function onMessage({ messages, type }) {
    if (type !== "notify") return;
    for (const msg of messages || []) {
      if (!msg.message || msg.key?.remoteJid === "status@broadcast") continue;
      const chat = msg.key.remoteJid;
      const senderJid = msg.key.participant || (msg.key?.fromMe ? sock.user?.id : chat) || chat;
      const sender = senderJid.split("@")[0].split(":")[0];
      // WhatsApp groups may identify the same person with an LID and a phone JID.
      // A message sent by the linked account itself (fromMe) is also the bot owner.
      const owner = Boolean(msg.key?.fromMe) ||
        isOwner(sender, config.ownerNumber) ||
        matchesOwnerNumber(msg.key?.participantAlt, config.ownerNumber) ||
        matchesOwnerNumber(sock.user?.id, config.ownerNumber) ||
        matchesOwnerNumber(sock.user?.lid, config.ownerNumber);
      if (msg.key?.fromMe && !owner) continue;
      const text = getText(msg);
      const settings = await getSettings(config.dataDir);
      const activePrefix = settings.prefix || config.prefix;
      if (!text.startsWith(activePrefix)) continue;
      if (!owner && settings.blocked?.includes(sender)) continue;
      if (!owner && settings.mode === "private") continue;
      const isGroup = chat.endsWith("@g.us");
      const limited = rateLimiter.check(chat + ":" + sender);
      const reply = async (content, options = {}) =>
        sock.sendMessage(chat, { text: String(content), ...options }, { quoted: msg });
      if (!limited.allowed && !owner) {
        await reply("⏳ Please wait " + Math.ceil(limited.retryAfterMs / 1000) + "s before using another command.");
        continue;
      }
      await commandHandler({ sock, msg, chat, sender, senderJid, text, isGroup, isOwner: owner, reply, logger, prefix: activePrefix });
    }
  };
}