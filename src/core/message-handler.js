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

function getQuotedText(message) {
  const quoted = message?.message?.extendedTextMessage?.contextInfo?.quotedMessage;
  return quoted?.conversation || quoted?.extendedTextMessage?.text || quoted?.imageMessage?.caption || quoted?.videoMessage?.caption || quoted?.documentMessage?.caption || "";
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
      const owner = Boolean(msg.key?.fromMe) ||
        isOwner(sender, config.ownerNumber) ||
        matchesOwnerNumber(msg.key?.participantAlt, config.ownerNumber) ||
        matchesOwnerNumber(sock.user?.id, config.ownerNumber) ||
        matchesOwnerNumber(sock.user?.lid, config.ownerNumber);
      if (msg.key?.fromMe && !owner) continue;

      let text = getText(msg);
      const settings = await getSettings(config.dataDir);
      const activePrefix = settings.prefix || config.prefix;

      // Interpret downloader selections only when they reply to the matching bot menu.
      const quotedText = getQuotedText(msg);
      if (owner && /^(?:next|\\d+)$/i.test(text.trim()) &&
          /Rule34Video\\s*[—-]\\s*search results/i.test(quotedText)) {
        text = activePrefix + "r34 reply " + text.trim();
      } else if (owner && /^\\d+(?:\\+\\d+)*(?:\\s*,\\s*\\d+(?:\\+\\d+)*)*$/.test(text.trim()) &&
          /Rule34Video\\s*[—-]\\s*filter selection/i.test(quotedText)) {
        text = activePrefix + "r34 reply " + text.trim();
      } else if (owner && /^(?:next|\d+)$/i.test(text.trim()) &&
          /Hentai2Read\s*[—-]\s*search results/i.test(quotedText)) {
        text = activePrefix + "h2r reply " + text.trim();
      } else if (owner && /^(?:next|\d+)$/i.test(text.trim()) &&
          /Hitomi\.la\s*[—-]\s*search results/i.test(quotedText)) {
        text = activePrefix + "hitomi reply " + text.trim();
      } else if (owner && /^\d+$/.test(text.trim()) &&
          /XAnime\s*[—-]\s*search results/i.test(quotedText)) {
        text = activePrefix + "xanime reply " + text.trim();
      } else if (owner && /^[1-4]$/.test(text.trim()) &&
          /Rule34Video\s*[—-]\s*choose a quality/i.test(quotedText)) {
        text = activePrefix + "r34dl " + text.trim();
      } else if (owner && /^\d+$/.test(text.trim()) &&
          /XAnime\s*[—-]\s*choose a quality/i.test(quotedText)) {
        text = activePrefix + "xanimedl reply " + text.trim();
      } else if (owner && /^(?:all|all episodes|all eps|\d+(?:[\s,]+\d+)*)$/i.test(text.trim()) &&
          /XAnime\s*[—-]\s*choose an episode/i.test(quotedText)) {
        text = activePrefix + "xanimedl reply " + text.trim();
      } else if (owner && /^(?:480p|720p|1080p)$/i.test(text.trim()) &&
          /XAnime\s*[—-]\s*choose a quality/i.test(quotedText)) {
        text = activePrefix + "xanimedl reply " + text.trim();
      }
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

      // Acknowledge commands and recognized menu replies. Keep ping's distinctive reaction.
      const commandName = text.slice(activePrefix.length).trim().split(/\s+/)[0]?.toLowerCase();
      const reaction = ["ping", "p"].includes(commandName) ? "🏓" : "👀";
      try {
        await sock.sendMessage(chat, { react: { text: reaction, key: msg.key } });
      } catch (error) {
        logger.warn({ err: error }, "Could not react to incoming command");
      }

      await commandHandler({ sock, msg, chat, sender, senderJid, text, isGroup, isOwner: owner, reply, logger, prefix: activePrefix });
    }
  };
}
