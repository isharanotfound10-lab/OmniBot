import { downloadContentFromMessage } from "@whiskeysockets/baileys";
import { createWriteStream } from "node:fs";
import { readdir } from "node:fs/promises";
import { spawn } from "node:child_process";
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
  const cleaned = path.basename(String(name || "document.bin").replaceAll("\\", "/")).replace(/[\x00-\x1f]/g, "_").trim();
  return cleaned || "document.bin";
}

function runRar(directory, archiveName, originalName, partBytes) {
  return new Promise((resolve, reject) => {
    const args = [
      "a",
      "-ma5",
      "-m0",
      "-idq",
      "-y",
      `-v${partBytes}b`,
      archiveName,
      originalName
    ];
    const child = spawn("rar", args, { cwd: directory, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk.toString(); });
    child.stderr.on("data", chunk => { output += chunk.toString(); });
    child.once("error", error => reject(new Error(`Could not start RAR archiver: ${error.message}`)));
    child.once("close", code => {
      if (code === 0) resolve();
      else reject(new Error(`RAR archiving failed (exit ${code}). ${output.trim().slice(-400)}`));
    });
  });
}

async function createRarParts(directory, filename, partBytes) {
  const ext = path.extname(filename);
  const stem = ext ? filename.slice(0, -ext.length) : filename;
  const archiveName = `${stem}.rar`;
  await runRar(directory, archiveName, filename, partBytes);
  const names = (await readdir(directory))
    .filter(name => name === archiveName || (name.startsWith(`${stem}.part`) && name.endsWith(".rar")))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  if (!names.length) throw new Error("RAR completed but no archive volumes were created.");
  const parts = [];
  for (const name of names) {
    const filePath = path.join(directory, name);
    const info = await stat(filePath);
    if (!info.size) throw new Error(`RAR created an empty volume: ${name}`);
    parts.push({ path: filePath, filename: name, size: info.size });
  }
  return parts;
}

export default {
  name: "split",
    category: "utility",
  description: "Create multi-volume RAR archives from a replied-to WhatsApp document",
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
      return reply("📦 Reply to a document with .split 100 or .split 100MB. Creates RAR volumes; plain numbers mean MB.");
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

      const parts = await createRarParts(directory, originalName, partBytes);
      if (parts.length < 2) {
        await sock.sendMessage(chat, {
          document: { url: parts[0].path },
          mimetype: "application/vnd.rar",
          fileName: parts[0].filename,
          caption: "📦 Created a single-volume RAR archive."
        }, { quoted: msg });
        if (status?.key) {
          await sock.sendMessage(chat, { text: "✅ Single-volume RAR archive created and sent.", edit: status.key });
        }
        return;
      }

      const splittingText = `📦 Creating ${parts.length} RAR volume(s) for ${originalName} (${(info.size / 1024 / 1024).toFixed(1)} MB), up to ${(partBytes / 1024 / 1024).toFixed(1)} MB each.`;
      if (status?.key) {
        await sock.sendMessage(chat, { text: splittingText, edit: status.key });
      } else {
        status = await reply(splittingText);
      }

      for (let index = 0; index < parts.length; index += 1) {
        const part = parts[index];
        const sent = await sock.sendMessage(chat, {
          document: { url: part.path },
          mimetype: "application/vnd.rar",
          fileName: part.filename,
          caption: `📦 ${part.filename}\nPart ${index + 1}/${parts.length} · ${(part.size / 1024 / 1024).toFixed(1)} MB`
        }, { quoted: msg });
        if (!sent?.key?.id) throw new Error(`WhatsApp did not confirm part ${index + 1}/${parts.length}.`);
      }

      const fullSize = `${(info.size / 1024 / 1024).toFixed(1)} MB`;
      const maxPartSize = `${(partBytes / 1024 / 1024).toFixed(1)} MB`;
      const completedText = `Splited\n\nName :- ${originalName}\nSize  :- ${fullSize}\nParts:- ${parts.length}\n          ${maxPartSize} (maximum)`;
      if (status?.key) {
        await sock.sendMessage(chat, { text: completedText, edit: status.key });
      } else {
        await reply(completedText);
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
