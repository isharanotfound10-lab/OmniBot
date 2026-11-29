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

export function createMessageHandler({ sock, commandHandler, rateLimiter, config, logger }) {
  return async function onMessage({ messages, type }) {
    if (type !== "notify") return;
    for (const msg of messages || []) {
      if (!msg.message || msg.key?.remoteJid === "status@broadcast") continue;
      const chat = msg.key.remoteJid;
      const senderJid = msg.key.participant || (msg.key?.fromMe ? sock.user?.id : chat) || chat;
      const sender = senderJid.split("@")[0].split(":")[0];
      const owner = isOwner(sender, config.ownerNumber);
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