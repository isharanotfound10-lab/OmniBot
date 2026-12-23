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
  const cleaned = path.basename(String(value || fallback)).replace(/[\\/\\0\\r\\n]/g, "_").trim();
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

const ACK_TIMEOUT_MS = 45_000;

// sendMessage() returning a message key only means the message was queued by
// Baileys. Wait for WhatsApp's server acknowledgement before reporting success.
async function sendWhatsAppDocumentWithAck(sock, jid, part, options, logger) {
  const pendingUpdates = new Map();
  let messageId = null;
  let settled = false;
  let resolveAck;
  let rejectAck;
  let timeout;

  const ackPromise = new Promise((resolve, reject) => {
    resolveAck = resolve;
    rejectAck = reject;
  });

  const onMessageUpdate = updates => {
    for (const item of Array.isArray(updates) ? updates : [updates]) {
      const id = item?.key?.id;
      const status = Number(item?.update?.status);
      if (!id || !Number.isFinite(status)) continue;
      if (!messageId) {
        pendingUpdates.set(id, status);
        continue;
      }
      if (id !== messageId || settled) continue;
      if (status === 0) {
        settled = true;
        rejectAck(new Error("WhatsApp returned a failed acknowledgement for the uploaded document."));
      } else if (status >= 2) {
        settled = true;
        resolveAck(status);
      }
    }
  };

  sock.ev.on("messages.update", onMessageUpdate);
  try {
    const sent = await sock.sendMessage(jid, {
      document: { url: part.path },
      mimetype: options.mimeType,
      fileName: part.filename,
      caption: options.caption
    });
    messageId = sent?.key?.id;
    if (!messageId) throw new Error("Baileys did not return a WhatsApp message ID.");

    logger.info({
      requestedJid: jid,
      returnedJid: sent.key.remoteJid || null,
      messageId,
      filename: part.filename
    }, "WhatsApp accepted document upload request; waiting for server acknowledgement");

    const earlyStatus = pendingUpdates.get(messageId);
    if (earlyStatus === 0) {
      throw new Error("WhatsApp returned a failed acknowledgement for the uploaded document.");
    }
    if (Number.isFinite(earlyStatus) && earlyStatus >= 2) return earlyStatus;

    timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      rejectAck(new Error(`No WhatsApp server acknowledgement received within ${ACK_TIMEOUT_MS / 1000} seconds (message ${messageId}).`));
    }, ACK_TIMEOUT_MS);
    timeout.unref?.();
    return await ackPromise;
  } finally {
    if (timeout) clearTimeout(timeout);
    sock.ev.off("messages.update", onMessageUpdate);
  }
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

        const media = message.document || message.video;
        if (!media?.file_id) {
          offset = nextOffset;
          await writeFile(offsetFile, JSON.stringify({ offset }), { mode: 0o600 });
          continue;
        }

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
        const selfJid = String(sock.user.id).replace(/:\\d+(?=@)/, "");
        logger.info({
          selfJid,
          linkedDeviceLid: sock.user.lid || null,
          accountId: sock.user.id
        }, "Resolved WhatsApp self-chat destination");

        for (let index = 0; index < parts.length; index++) {
          const part = parts[index];
          const status = await sendWhatsAppDocumentWithAck(sock, selfJid, part, {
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
            acknowledgementStatus: status
          }, "WhatsApp server acknowledged Telegram file part");
        }

        offset = nextOffset;
        await writeFile(offsetFile, JSON.stringify({ offset }), { mode: 0o600 });
        if (parts[0]?.path !== file.file_path) {
          await Promise.all(parts.map(part => rm(part.path, { force: true })));
        }
        await apiRequest(apiBase, token, "sendMessage", {
          chat_id: message.chat.id,
          text: `✅ Sent ${parts.length > 1 ? `${parts.length} parts` : "your file"} to your WhatsApp bot's self-chat.`
        }).catch(error => logger.warn({ err: error }, "Could not send Telegram delivery confirmation"));
      }
    } catch (error) {
      logger.error({ err: error }, "Telegram bridge polling or delivery failed; retrying");
      await sleep(5000);
    }
  }
}
