import { isOwner } from "./permissions.js";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { requestSupervisor } from "./supervisor-client.js";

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

function matchesOwnerNumber(jid, ownerNumbers) {
  if (!jid || !ownerNumbers) return false;
  const number = String(jid).split("@")[0].split(":")[0].replace(/\D/g, "");
  const owners = Array.isArray(ownerNumbers) ? ownerNumbers : [ownerNumbers];
  return owners.some(owner => number === String(owner || "").replace(/\D/g, ""));
}

export function createMessageHandler({ sock, commandHandler, rateLimiter, config, logger, messageCache, pendingMessageHandler }) {
  return async function onMessage({ messages, type }) {
    if (type !== "notify" && type !== "append") return;
    try {
      await messageCache?.add(messages || []);
    } catch (error) {
      logger.warn({ err: error }, "Could not persist recent WhatsApp messages for .forward");
    }
    if (type !== "notify") return;
    for (const msg of messages || []) {
      if (!msg.message || msg.key?.remoteJid === "status@broadcast") continue;
      const chat = msg.key.remoteJid;
      const senderJid = msg.key.participant || (msg.key?.fromMe ? sock.user?.id : chat) || chat;
      const sender = senderJid.split("@")[0].split(":")[0];
      const owner = Boolean(msg.key?.fromMe) ||
        isOwner(sender, config.ownerNumbers) ||
        matchesOwnerNumber(msg.key?.participantAlt, config.ownerNumbers) ||
        matchesOwnerNumber(sock.user?.id, config.ownerNumbers) ||
        matchesOwnerNumber(sock.user?.lid, config.ownerNumbers);
      if (msg.key?.fromMe && !owner) continue;

      let text = getText(msg);
      const settings = await getSettings(config.dataDir);
      const activePrefix = settings.prefix || config.prefix;

      // Route selections using the exact quoted menu, not the latest search.
      const quotedText = getQuotedText(msg);
      const selection = text.trim();
      const numeric = /^(?:next(?:\s+page)?|\d+(?:\+\d+)*(?:\s*,\s*\d+(?:\+\d+)*)*)$/i.test(selection);
      const xAnimeSpecial = /^(?:all|all episodes|all eps|480p|720p|1080p|yes|no|y|n|cancel)$/i.test(selection);
      if (owner && (numeric || xAnimeSpecial)) {
        const routes = [
          [/Rule34Video Artist Gallery\s*[—-]\s*(?:choose an artist|choose a quality|choose pages)/i, "r34gdl"],
          [/Rule34Video\s*[—-]\s*search quality/i, "r34"],
          [/Rule34Video\s*[—-]\s*choose a quality/i, "r34dl"],
          [/Rule34Video\s*[—-]\s*(?:search results|filter selection|page\s+\d+)/i, "r34"],
          [/Hentai2Read\s*[—-]\s*search results/i, "h2r"],
          [/Hitomi\.la\s*[—-]\s*search results/i, "hitomi"],
          [/HentaiFox\s*[—-]\s*search results/i, "hentaifox"],
          [/HentaiGasm\s*[—-]\s*(?:search results|choose episodes|confirm download)/i, "hentaigasm"],
          [/XAnime\s*[—-]\s*search results/i, "xanime"],
          [/XAnime\s*[—-]\s*choose an episode/i, "xanimedl"],
          [/XAnime\s*[—-]\s*choose a quality/i, "xanimedl"],
          [/SaradaHentai\s*[—-]\s*search results/i, "sara"],
          [/CPORN\s*[—-]\s*search results/i, "cporn"],
          [/HentaiPRN\s*[—-]\s*search results/i, "hprn"],
          [/JAV\.GURU\s*[—-]\s*search results/i, "jguru"],
          [/JAVHD\s*[—-]\s*(?:choose a quality|search results)/i, "jhd"]
        ];
        if (/OmniBot branch selection/i.test(quotedText)) {
          const branchChoices = [...quotedText.matchAll(/^\s*(\d+)\.\s+([^\r\n]+)\s*$/gm)];
          const chosen = branchChoices.find(([, number]) => Number(number) === Number(selection));
          if (chosen) text = activePrefix + "runbranch " + chosen[2].trim();
        }
        const route = routes.find(([pattern]) => pattern.test(quotedText));
        if (route) text = route[1] === "jhd" ? activePrefix + "jhd " + selection : activePrefix + route[1] + " reply " + selection;
      }
      if (!text.startsWith(activePrefix)) {\n        const reply = async (content, options = {}) =>\n          sock.sendMessage(chat, { text: String(content), ...options }, { quoted: msg });\n        if (owner && pendingMessageHandler) {\n          const handled = await pendingMessageHandler({ msg, chat, sender, owner, sock, config, reply });\n          if (handled) continue;\n        }\n        continue;\n      }
      if (!owner && settings.blocked?.includes(sender)) continue;
      if (!owner && settings.mode === "private") continue;

      const control = text.slice(activePrefix.length).trim().match(/^(rerun|status|update)(?:\s+(\S+))?$/i);
      if (control) {
        if (!owner) continue;
        const action = control[1].toLowerCase();
        const target = control[2] || "";
        if (action === "update" && target) {
          await sock.sendMessage(chat, { text: "Use *" + activePrefix + "update* with no extra arguments." }, { quoted: msg });
          continue;
        }
        if (action === "rerun" && !target) {
          await sock.sendMessage(chat, { text: "Use *" + activePrefix + "rerun 1*, *" + activePrefix + "rerun 2*, or *" + activePrefix + "rerun all*." }, { quoted: msg });
          continue;
        }
        try {
          await sock.sendMessage(chat, { react: { text: "👀", key: msg.key } });
        } catch (error) {
          logger.warn({ err: error }, "Could not react to supervisor command");
        }
        const result = await requestSupervisor(action, target);
        await sock.sendMessage(chat, { text: (result.ok ? "✅ " : "❌ ") + result.message }, { quoted: msg });
        continue;
      }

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

      await commandHandler({ sock, msg, chat, sender, senderJid, text, isGroup, isOwner: owner, reply, logger, prefix: activePrefix, messageCache });
    }
  };
}
