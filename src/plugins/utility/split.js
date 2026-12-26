import { downloadContentFromMessage } from "@whiskeysockets/baileys";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";

const UNITS = { B: 1, KB: 1024, KIB: 1024, MB: 1024 ** 2, MIB: 1024 ** 2, GB: 1024 ** 3, GIB: 1024 ** 3 };
const DEFAULT_PART_BYTES = 100 * 1024 * 1024;

function unwrapMessage(message) {
  let content = message?.message || {};
  for (let depth = 0; depth < 5; depth += 1) {
    const wrapped = content.ephemeralMessage?.message || content.documentWithCaptionMessage?.message;
    if (!wrapped) break;
    content = wrapped;
  }
  return content;
}

function getQuotedDocument(msg) {
  const context = msg?.message?.extendedTextMessage?.contextInfo
    || msg?.message?.imageMessage?.contextInfo
    || msg?.message?.videoMessage?.contextInfo
    || msg?.message?.documentMessage?.contextInfo;
  if (!context?.quotedMessage) return null;
  const quoted = { message: context.quotedMessage };
  const content = unwrapMessage(quoted);
  if (!content.documentMessage) return null;
  return { message: content.documentMessage, type: "document" };
}

function parsePartSize(input) {
  const value = String(input || "").trim();
  if (!value) return DEFAULT_PART_BYTES;
  const match = value.match(/^(\d+(?:\.\d+)?)\s*(B|KB|KIB|MB|MIB|GB|GIB)?$/i);
  if (!match) throw new Error("Use a size such as 100, 100MB, or 1GB.");
  const unit = (match[2] || "MB").toUpperCase();
  const bytes = Math.floor(Number(match[1]) * UNITS[unit]);
  if (!Number.isSafeInteger(bytes) || bytes < 1024 * 1024) {
    throw new Error("Each part must be at least 1 MB.");
  }
  if (bytes > 1900 * 1024 * 1024) {
    throw new Error("Each part must be 1900 MB or smaller to stay within WhatsApp's document limit.");
  }
  return bytes;
}

function safeFilename(name) {
  const cleaned = String(name || "document.bin").replaceAll("/", "_").replaceAll("\\\\", "_").replace(/[\\x00-\\x1f]/g, "_").trim();
  return cleaned || "document.bin";
}

function partName(filename, index, total) {
  const ext = path.extname(filename);
  const stem = ext ? filename.slice(0, -ext.length) : filename;
  return `${stem}.part${String(index).padStart(String(total).length, "0")}-of-${total}${ext}`;
}

async function writeParts(sourcePath, directory, filename, size, partBytes) {
  const total = Math.ceil(size / partBytes);
  const parts = [];
  for (let index = 0; index < total; index += 1) {
    const start = index * partBytes;
    const end = Math.min(size - 1, start + partBytes - 1);
    const name = partName(filename, index + 1, total);
    const output = path.join(directory, name);
    await pipeline(createReadStream(sourcePath, { start, end }), createWriteStream(output));
    parts.push({ path: output, filename: name, size: end - start + 1 });
  }
  return parts;
}

export default {
  name: "split",
  aliases: ["spit", "spli"],
  category: "utility",
  description: "Split a replied-to WhatsApp document into smaller document parts",
  async execute({ args, reply, sock, chat, msg, config }) {
    let partBytes;
    try {
      partBytes = parsePartSize(args[0]);
      if (args.length > 1) throw new Error("Use one size only, e.g. .split 100 or .split 100MB.");
    } catch (error) {
      return reply("❌ " + error.message);
    }

    const quoted = getQuotedDocument(msg);
    if (!quoted) {
      return reply("📦 Reply to a document with .split 100 or .split 100MB. The number is the maximum size of each part; plain numbers mean MB.");
    }

    const directory = await mkdtemp(path.join(config?.tempDir || os.tmpdir(), "omnibot-split-"));
    let status;
    try {
      status = await reply("📥 Downloading the replied document…");
      const originalName = safeFilename(quoted.message.fileName);
      const sourcePath = path.join(directory, originalName);
      const stream = await downloadContentFromMessage(quoted.message, "document");
      await pipeline(stream, createWriteStream(sourcePath));
      const info = await stat(sourcePath);
      if (!info.size) throw new Error("The replied document downloaded as an empty file.");

      const parts = await writeParts(sourcePath, directory, originalName, info.size, partBytes);
      if (parts.length < 2) {
        await sock.sendMessage(chat, {
          document: { url: sourcePath },
          mimetype: quoted.message.mimetype || "application/octet-stream",
          fileName: originalName,
          caption: "ℹ️ This document is already smaller than the requested part size, so it was sent unchanged."
        }, { quoted: msg });
        if (status?.key) {
          await sock.sendMessage(chat, { text: "✅ Document sent unchanged; splitting was not needed.", edit: status.key });
        }
        return;
      }

      await sock.sendMessage(chat, {
        text: `✂️ Split ${originalName} (${(info.size / 1024 / 1024).toFixed(1)} MB) into ${parts.length} parts of up to ${(partBytes / 1024 / 1024).toFixed(1)} MB.`
      }, { quoted: msg });

      for (let index = 0; index < parts.length; index += 1) {
        const part = parts[index];
        const sent = await sock.sendMessage(chat, {
          document: { url: part.path },
          mimetype: quoted.message.mimetype || "application/octet-stream",
          fileName: part.filename,
          caption: `📦 ${part.filename}\nPart ${index + 1}/${parts.length} · ${(part.size / 1024 / 1024).toFixed(1)} MB`
        }, { quoted: msg });
        if (!sent?.key?.id) throw new Error(`WhatsApp did not confirm part ${index + 1}/${parts.length}.`);
        try {
          if (status?.key) {
            await sock.sendMessage(chat, {
              text: `📤 Sending split parts… ${index + 1}/${parts.length}`,
              edit: status.key
            });
          }
        } catch {}
      }

      if (status?.key) {
        await sock.sendMessage(chat, {
          text: `✅ All ${parts.length} parts of ${originalName} were sent. Join them in order to reconstruct the original document.`,
          edit: status.key
        });
      } else {
        await reply(`✅ All ${parts.length} parts of ${originalName} were sent.`);
      }
    } catch (error) {
      const message = String(error?.message || "Unknown error").slice(0, 500);
      if (status?.key) {
        try {
          await sock.sendMessage(chat, { text: "❌ Could not split/send the document. " + message, edit: status.key });
        } catch { await reply("❌ Could not split/send the document. " + message); }
      } else {
        await reply("❌ Could not split/send the document. " + message);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
};
