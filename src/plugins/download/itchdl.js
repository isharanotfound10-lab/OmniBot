import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";
import { sessionKey, storeSession } from "../../core/reply-session.js";

const scriptPath = fileURLToPath(new URL("../../../scripts/itchio_downloader.py", import.meta.url));
const pending = new Map();
const active = new Set();
const TTL = 15 * 60 * 1000;
const SPLIT_THRESHOLD = Math.floor(1.8 * 1024 * 1024 * 1024);
const PART_BYTES = 1024 * 1024 * 1024;

function extractUrl(input) {
  const markdown = input.match(/\]\((https?:\/\/[^)\s]+)\)/i);
  const plain = input.match(/https?:\/\/[^\s<>\]]+/i);
  return (markdown?.[1] || plain?.[0] || "").replace(/[),.]+$/, "");
}

function runPython(args) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [scriptPath, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk.toString(); });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.once("error", reject);
    child.once("close", code => {
      if (code !== 0) return reject(new Error((stderr || stdout || `itch.io helper exited with code ${code}`).trim().slice(-900)));
      try { resolve(JSON.parse(stdout)); }
      catch { reject(new Error("itch.io returned an unreadable response.")); }
    });
  });
}

function buildMenu(game, files) {
  const platforms = ["windows", "android", "linux"];
  const labels = { windows: "🪟 Windows", android: "🤖 Android", linux: "🐧 Linux" };
  const lines = ["itch.io — choose a platform", "", `🎮 ${game.title || "itch.io game"}`, ""];
  const options = [];
  for (const platform of platforms) {
    const matches = files.filter(file => file.platform === platform);
    if (!matches.length) continue;
    options.push({ platform, files: matches });
    const size = matches.length === 1 ? matches[0].size_label : `${matches.length} downloads`;
    lines.push(`${options.length}. ${labels[platform]} · ${size}`);
  }
  if (!options.length) throw new Error("No Windows, Android, or Linux downloads were found on that itch.io page.");
  lines.push("", "Reply with a number to download that platform.");
  lines.push("Selection expires in 15 minutes. Only publicly accessible files are supported.");
  return { text: lines.join("\n"), options };
}

async function splitFile(filePath, directory, filename, size) {
  const count = Math.ceil(size / PART_BYTES);
  const ext = path.extname(filename);
  const stem = ext ? filename.slice(0, -ext.length) : filename;
  const parts = [];
  for (let index = 0; index < count; index += 1) {
    const start = index * PART_BYTES;
    const end = Math.min(size - 1, start + PART_BYTES - 1);
    const partName = `${stem}.part${String(index + 1).padStart(2, "0")}${ext}`;
    const partPath = path.join(directory, partName);
    await pipeline(createReadStream(filePath, { start, end }), createWriteStream(partPath));
    parts.push({ path: partPath, filename: partName, size: (await stat(partPath)).size });
  }
  return parts;
}

async function handleReply(ctx, stateKey, current, answer) {
  const { reply, sock, chat, msg, config } = ctx;
  if (!/^\d+$/.test(answer)) return reply("❌ Reply with one of the platform numbers.");
  const selected = current.options[Number(answer) - 1];
  if (!selected) return reply(`❌ Choose a platform from 1 to ${current.options.length}.`);
  pending.delete(stateKey);
  const workDir = await mkdtemp(path.join(config?.tempDir || os.tmpdir(), "itchdl-"));
  let status;
  try {
    status = await reply(`📥 Preparing ${selected.platform} download…`);
    const files = selected.files;
    for (let fileIndex = 0; fileIndex < files.length; fileIndex += 1) {
      const file = files[fileIndex];
      const safeName = path.basename(String(file.filename || `itchio-${selected.platform}-download`).replace(/[\\x00-\\x1f]/g, "_"));
      const destination = path.join(workDir, safeName);
      await sock.sendMessage(chat, { text: `📥 Downloading ${safeName} (${file.size_label})…`, edit: status.key });
      await runPython(["download", file.url, destination]);
      const info = await stat(destination);
      if (!info.size) throw new Error("The selected download was empty.");
      const parts = info.size > SPLIT_THRESHOLD
        ? await splitFile(destination, workDir, safeName, info.size)
        : [{ path: destination, filename: safeName, size: info.size }];
      for (let index = 0; index < parts.length; index += 1) {
        const part = parts[index];
        const caption = parts.length > 1
          ? `🎮 ${safeName} · Part ${index + 1}/${parts.length}\nJoin in order to reconstruct the original file.`
          : `🎮 ${safeName}`;
        const sent = await sock.sendMessage(chat, {
          document: { url: part.path },
          mimetype: file.mimetype || "application/octet-stream",
          fileName: part.filename,
          caption
        }, { quoted: msg });
        if (!sent?.key?.id) throw new Error(`WhatsApp did not confirm part ${index + 1}.`);
      }
      await sock.sendMessage(chat, { text: `✅ Sent ${safeName}${parts.length > 1 ? ` in ${parts.length} parts` : ""}.`, edit: status.key });
    }
  } catch (error) {
    const detail = String(error?.message || error).slice(0, 700);
    if (status?.key) await sock.sendMessage(chat, { text: "❌ itch.io download failed.\n" + detail, edit: status.key });
    else await reply("❌ itch.io download failed.\n" + detail);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

export default {
  name: "itchdl",
  aliases: [],
  category: "download",
  description: "Choose and download a public itch.io game build for Windows, Android, or Linux",
  async execute(ctx) {
    const { args, reply, sock, chat, senderJid, sender, config } = ctx;
    const ownerKey = chat + ":" + (senderJid || sender);
    const stateKey = sessionKey(ctx, ownerKey);
    const current = pending.get(stateKey);
    if (args[0]?.toLowerCase() === "reply") {
      if (!current || Date.now() - current.createdAt > TTL) {
        if (current) pending.delete(stateKey);
        return reply("⌛ That itch.io platform selection expired. Run .itchdl again.");
      }
      return handleReply(ctx, stateKey, current, args.slice(1).join(" ").trim());
    }
    const url = extractUrl(args.join(" ").trim());
    let parsed;
    try { parsed = new URL(url); } catch {
      return reply("ℹ️ Usage: .itchdl https://developer.itch.io/game-name");
    }
    if (parsed.protocol !== "https:" || !(parsed.hostname === "itch.io" || parsed.hostname.endsWith(".itch.io"))) {
      return reply("❌ Please provide a valid HTTPS itch.io game page URL.");
    }
    if (active.has(ownerKey)) return reply("⏳ An itch.io download lookup is already running for you.");
    active.add(ownerKey);
    try {
      const status = await reply("🔎 Checking itch.io for available game builds…");
      const result = await runPython(["list", url]);
      const menu = buildMenu(result.game || {}, result.files || []);
      const sent = await sock.sendMessage(chat, { text: menu.text });
      storeSession(pending, ownerKey, sent?.key, {
        options: menu.options, createdAt: Date.now(), game: result.game || {}
      });
      if (status?.key) {
        try { await sock.sendMessage(chat, { delete: status.key }); } catch {}
      }
    } catch (error) {
      await reply("❌ Could not read that itch.io game page.\n" + String(error?.message || error).slice(0, 700));
    } finally {
      active.delete(ownerKey);
    }
  }
};
