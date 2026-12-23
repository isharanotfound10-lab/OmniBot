import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";

const PART_BYTES = 1024 * 1024 * 1024;
const SPLIT_THRESHOLD = Math.floor(1.8 * 1024 * 1024 * 1024);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function apiRequest(base, token, method, payload = {}) {
  const response = await fetch(`${base}/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(method === "getUpdates" ? 65_000 : 30_000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.ok) {
    throw new Error(data.description || `Telegram API ${method} failed (HTTP ${response.status}).`);
  }
  return data.result;
}

function safeFilename(value, fallback) {
  const cleaned = path.basename(String(value || fallback)).replace(/[\\\/\u0000\r\n]/g, "_").trim();
  return cleaned && cleaned !== "." ? cleaned.slice(0, 180) : fallback;
}

function splitName(filename, index) {
  const extension = path.extname(filename);
  const stem = extension ? filename.slice(0, -extension.length) : filename;
  return `${stem}.part${String(index).padStart(2, "0")}${extension}`;
}

async function splitFile(filePath, workDir, filename, size) {
  const parts = [];
  const count = Math.ceil(size / PART_BYTES);
  for (let index = 0; index < count; index++) {
    const start = index * PART_BYTES;
    const end = Math.min(size - 1, start + PART_BYTES - 1);
    const partPath = path.join(workDir, splitName(filename, index + 1));
    await pipeline(createReadStream(filePath, { start, end }), createWriteStream(partPath));
    parts.push({ path: partPath, filename: path.basename(partPath) });
  }
  return parts;
}

// Baileys 7.x deliberately does not send successful delivery ACKs.
// Use the account's preferred LID address; messages.update is not a delivery receipt.
function normalizeSelfJid(jid) {
  return String(jid || '').replace(/:\d+(?=@)/, '');
}

async function sendWhatsAppDocument(sock, jid, part, options, logger) {
  const sent = await sock.sendMessage(jid, {
    document: { url: part.path },
    mimetype: options.mimeType,
    fileName: part.filename,
    caption: options.caption
  });
  const returnedJid = normalizeSelfJid(sent?.key?.remoteJid);
  const returnedAltJid = normalizeSelfJid(sent?.key?.remoteJidAlt);
  const allowedSelfJids = new Set([sock.user?.lid, sock.user?.id].filter(Boolean).map(normalizeSelfJid));
  if (!sent?.key?.id || !returnedJid) throw new Error('Baileys did not return a complete WhatsApp message key.');
  if (sent.key.fromMe === false) throw new Error('WhatsApp returned a message not marked as sent by this bot account.');
  if (!allowedSelfJids.has(returnedJid) && !allowedSelfJids.has(returnedAltJid)) {
    throw new Error('WhatsApp resolved the self-chat to an unexpected JID: ' + returnedJid + ' (alternate: ' + (returnedAltJid || 'none') + ').');
  }
  logger.info({ requestedJid: jid, returnedJid, returnedAltJid: returnedAltJid || null, messageId: sent.key.id, filename: part.filename, fromMe: sent.key.fromMe }, 'WhatsApp sendMessage completed for the account self-chat');
  return sent.key;
}

async function loadOffset(filePath) {
  try {
    const value = JSON.parse(await readFile(filePath, "utf8"));
    return Number.isSafeInteger(value.offset) && value.offset >= 0 ? value.offset : 0;
  } catch (error) {
    if (error.code === "ENOENT") return 0;
    throw error;
  }
}

export async function startTelegramBridge({ sockProvider, config, logger }) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const allowedUserId = String(process.env.TELEGRAM_ALLOWED_USER_ID || "");
  const apiBase = (process.env.TELEGRAM_API_BASE || "http://127.0.0.1:8081").replace(/\/$/, "");
  if (!token || !/^\d+$/.test(allowedUserId)) {
    throw new Error("Telegram bridge requires TELEGRAM_BOT_TOKEN and numeric TELEGRAM_ALLOWED_USER_ID secrets.");
  }

  const workDir = path.join(config.tempDir, "telegram-bridge");
  await mkdir(workDir, { recursive: true });
  const offsetFile = path.join(config.dataDir, "telegram-update-offset.json");
  let offset = await loadOffset(offsetFile);
  let connected = false;
  let processingChatId = null;
  while (true) {
    try {
      if (!connected) {
        const bot = await apiRequest(apiBase, token, "getMe");
        logger.info({ username: bot.username }, "Telegram file bridge connected");
        connected = true;
      }
      const updates = await apiRequest(apiBase, token, "getUpdates", {
        offset, timeout: 50, allowed_updates: ["message"]
      });
      for (const update of updates) {
        const nextOffset = update.update_id + 1;
        const message = update.message;
        if (!message) {
          offset = nextOffset;
          await writeFile(offsetFile, JSON.stringify({ offset }), { mode: 0o600 });
          continue;
        }

        const senderId = String(message.from?.id || "");
        if (senderId !== allowedUserId || message.chat?.type !== "private") {
          logger.warn({ senderId, chatType: message.chat?.type }, "Ignored Telegram message from an unauthorized chat");
          offset = nextOffset;
          await writeFile(offsetFile, JSON.stringify({ offset }), { mode: 0o600 });
          continue;
        }

        const command = String(message.text || "").trim().split(/\\s+/, 1)[0].toLowerCase();
        if (command === "/start" || command === "/help") {
          await apiRequest(apiBase, token, "sendMessage", {
            chat_id: message.chat.id,
            text: "🟢 OmniBot Telegram Bridge\\n\\nTelegram bot is online and responding.\\nSend me a video or document and I will forward it to your WhatsApp bot's self-chat.\\n\\nStatus: Ready to receive files ✅"
          });
          offset = nextOffset;
          await writeFile(offsetFile, JSON.stringify({ offset }), { mode: "0600" });
          logger.info({ telegramUserId: senderId, command }, "Replied to Telegram bridge health-check command");
          continue;
        }

        const media = message.document || message.video;
        if (!media?.file_id) {
          offset = nextOffset;
          await writeFile(offsetFile, JSON.stringify({ offset }), { mode: 0o600 });
          continue;
        }

        processingChatId = message.chat.id;
        await apiRequest(apiBase, token, "sendMessage", {
          chat_id: processingChatId,
          text: "📥 Video received. Uploading it to your WhatsApp bot's self-chat..."
        });
        logger.info({ telegramMessageId: message.message_id, filename: message.document?.file_name || null }, "Accepted Telegram media; starting WhatsApp transfer");

        const file = await apiRequest(apiBase, token, "getFile", { file_id: media.file_id });
        if (!file.file_path || !path.isAbsolute(file.file_path)) {
          throw new Error("Local Telegram Bot API did not return an absolute file path.");
        }
        const fileInfo = await stat(file.file_path);
        if (!fileInfo.isFile() || fileInfo.size === 0) throw new Error("Telegram returned an empty or invalid file.");
        const filename = safeFilename(message.document?.file_name || `telegram-video-${message.message_id}.mp4`, "telegram-file.bin");
        const mimeType = media.mime_type || (message.video ? "video/mp4" : "application/octet-stream");
        const parts = fileInfo.size > SPLIT_THRESHOLD
          ? await splitFile(file.file_path, workDir, filename, fileInfo.size)
          : [{ path: file.file_path, filename }];

        let sock = sockProvider();
        for (let attempt = 0; !sock?.user?.id && attempt < 120; attempt++) {
          await sleep(1000);
          sock = sockProvider();
        }
        if (!sock?.user?.id) throw new Error("The first WhatsApp bot account is not connected yet.");
        const selfJid = normalizeSelfJid(sock.user.lid || sock.user.id);
        logger.info({
          selfJid,
          addressingMode: sock.user.lid ? "LID" : "phone-number JID fallback",
          linkedDeviceLid: sock.user.lid || null,
          accountId: sock.user.id
        }, "Resolved WhatsApp self-chat destination");

        for (let index = 0; index < parts.length; index++) {
          const part = parts[index];
          const sentKey = await sendWhatsAppDocument(sock, selfJid, part, {
            mimeType,
            caption: parts.length > 1
              ? `📦 ${part.filename} · Part ${index + 1}/${parts.length}`
              : `📁 ${part.filename}`
          }, logger);
          logger.info({
            requestedJid: selfJid,
            filename: part.filename,
            part: index + 1,
            total: parts.length,
            messageId: sentKey.id
          }, "Telegram file part send request completed for WhatsApp self-chat");
        }

        offset = nextOffset;
        await writeFile(offsetFile, JSON.stringify({ offset }), { mode: 0o600 });
        if (parts[0]?.path !== file.file_path) {
          await Promise.all(parts.map(part => rm(part.path, { force: true })));
        }
        await apiRequest(apiBase, token, "sendMessage", {
          chat_id: processingChatId,
          text: `📤 WhatsApp accepted the ${parts.length > 1 ? `${parts.length} file parts` : "file send request"} for your bot's self-chat. Baileys 7.x does not provide a delivery receipt.`
        });
        logger.info({ telegramMessageId: message.message_id, filename, parts: parts.length }, "Sent Telegram transfer completion message");
        processingChatId = null;
      }
    } catch (error) {
      logger.error({ err: error }, "Telegram bridge polling or delivery failed; retrying");
      if (processingChatId !== null) {
        await apiRequest(apiBase, token, "sendMessage", {
          chat_id: processingChatId,
          text: `❌ Transfer failed: ${String(error?.message || error).slice(0, 900)}`
        }).catch(replyError => logger.error({ err: replyError }, "Could not send Telegram transfer failure message"));
        processingChatId = null;
      }
      await sleep(5000);
    }
  }
}
