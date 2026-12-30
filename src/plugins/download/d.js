import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm, stat, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";
import { downloadContentFromMessage } from "@whiskeysockets/baileys";

const scriptPath = fileURLToPath(new URL("../../../scripts/direct_file_downloader.py", import.meta.url));
const SPLIT_THRESHOLD = Math.floor(1.8 * 1024 * 1024 * 1024);
const PART_BYTES = 1024 * 1024 * 1024;
const pending = new Map();

function unwrap(content) {
  for (let i = 0; i < 5; i++) {
    const next = content?.ephemeralMessage?.message || content?.documentWithCaptionMessage?.message;
    if (!next) break;
    content = next;
  }
  return content || {};
}
function quotedDocument(msg) {
  const context = msg?.message?.extendedTextMessage?.contextInfo
    || msg?.message?.documentMessage?.contextInfo
    || msg?.message?.imageMessage?.contextInfo
    || msg?.message?.videoMessage?.contextInfo;
  const content = unwrap(context?.quotedMessage);
  return content.documentMessage || null;
}
function parseCookies(raw) {
  const source = String(raw || "").trim();
  if (!source) throw new Error("The cookie file is empty.");
  if (source.startsWith("[") || source.startsWith("{")) {
    const parsed = JSON.parse(source);
    const list = Array.isArray(parsed) ? parsed : parsed.cookies;
    if (!Array.isArray(list)) throw new Error("JSON cookies must be an array or contain a cookies array.");
    return list.filter(c => c && c.name && c.value !== undefined && c.domain)
      .map(c => ({ name: String(c.name), value: String(c.value), domain: String(c.domain),
        path: String(c.path || "/"), secure: Boolean(c.secure), httpOnly: Boolean(c.httpOnly),
        ...(Number(c.expires) > 0 ? { expires: Number(c.expires) } : {}) }));
  }
  const cookies = [];
  for (const line of source.split(/\r?\n/)) {
    if (!line || line.startsWith("#") && !line.startsWith("#HttpOnly_")) continue;
    const fields = line.replace(/^#HttpOnly_/, "").split("\t");
    if (fields.length < 7) continue;
    const [domain, , cookiePath, secure, expires, name, ...value] = fields;
    if (!name || !value.length) continue;
    cookies.push({ name, value: value.join("\t"), domain,
      path: cookiePath || "/", secure: secure.toUpperCase() === "TRUE",
      ...(Number(expires) > 0 ? { expires: Number(expires) } : {}) });
  }
  if (!cookies.length) throw new Error("No valid cookies found. Use a Netscape cookies.txt or Playwright JSON export.");
  return cookies;
}
function extractUrls(input) {
  return [...new Set([...String(input || "").matchAll(/https?:\/\/[^\s<>\]]+/gi)]
    .map(m => m[0].replace(/[),.]+$/, "")))].slice(0, 2);
}
function runDownloader(url, outputDir, cookieFile, onProgress, referer) {
  return new Promise((resolve, reject) => {
    const commandArgs = [scriptPath, url, "-o", outputDir, "--connections", "128", "--cookies-file", cookieFile];
    if (referer) commandArgs.push("--referer", referer);
    const child = spawn("python3", commandArgs, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", result = null, buffer = "";
    child.stdout.on("data", chunk => {
      const value = chunk.toString(); stdout += value; buffer += value;
      const lines = buffer.split(/[\r\n]+/); buffer = lines.pop() || "";
      for (const line of lines) {
        if (line.startsWith("PROGRESS:")) {
          const [, percent, done, total] = line.split(":");
          onProgress?.({ percent: Number(percent), downloaded: Number(done), total: Number(total) });
        } else if (line.startsWith("BROWSER_FALLBACK:")) onProgress?.({ stage: "browser" });
        else if (line.startsWith("RESULT:")) { try { result = JSON.parse(line.slice(7)); } catch {} }
      }
    });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", code => code === 0 && result?.path
      ? resolve(result) : reject(new Error((stderr || stdout || "Downloader returned no file.").trim().slice(-1200))));
  });
}
async function editStatus(sock, chat, key, text) {
  if (key) await sock.sendMessage(chat, { text, edit: key });
}
function partFilename(filename, index) {
  const ext = path.extname(filename), stem = ext ? filename.slice(0, -ext.length) : filename;
  return `${stem}.part${String(index).padStart(2, "0")}${ext}`;
}
async function splitIntoParts(filePath, workDir, filename, size) {
  const parts = [];
  for (let index = 0; index < Math.ceil(size / PART_BYTES); index++) {
    const start = index * PART_BYTES, end = Math.min(size - 1, start + PART_BYTES - 1);
    const partPath = path.join(workDir, partFilename(filename, index + 1));
    await pipeline(createReadStream(filePath, { start, end }), createWriteStream(partPath));
    parts.push({ path: partPath, filename: path.basename(partPath) });
  }
  return parts;
}
async function downloadAndSend({ url, cookies, sock, chat, msg, reply, config, referer }) {
  let parsed;
  try { parsed = new URL(url); } catch { return reply("❌ Send a valid direct HTTP(S) download URL."); }
  if (!["http:", "https:"].includes(parsed.protocol)) return reply("❌ Only HTTP and HTTPS links are supported.");
  const workDir = await mkdtemp(path.join(config?.tempDir || tmpdir(), "direct-download-"));
  let statusKey, lastPercent = -1, lastEditAt = 0;
  try {
    const cookieFile = path.join(workDir, "cookies.json");
    await writeFile(cookieFile, JSON.stringify(cookies), { mode: 0o600 });
    const status = await reply("🔐 Checking the link with your supplied cookies…");
    statusKey = status?.key;
    const result = await runDownloader(url, workDir, cookieFile, async progress => {
      if (progress.stage === "browser") {
        try { await editStatus(sock, chat, statusKey, "🌐 Retrying with Chromium and the same cookie session…"); } catch {}
        return;
      }
      const now = Date.now();
      if (progress.percent < lastPercent + 5 && now - lastEditAt < 5000) return;
      lastPercent = progress.percent; lastEditAt = now;
      try { await editStatus(sock, chat, statusKey, `📥 Downloading… ${progress.total ? progress.percent + "%" : "receiving data"}`); } catch {}
    }, referer);
    const info = await stat(result.path);
    if (!info.size || info.size !== result.size) throw new Error("Downloaded file size is inconsistent.");
    const parts = info.size > SPLIT_THRESHOLD
      ? await splitIntoParts(result.path, workDir, result.filename, info.size)
      : [{ path: result.path, filename: result.filename }];
    await editStatus(sock, chat, statusKey, `📤 Sending ${parts.length > 1 ? parts.length + " parts" : "the file"}…`);
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const sent = await sock.sendMessage(chat, {
        document: { url: part.path }, mimetype: result.mimetype || "application/octet-stream",
        fileName: part.filename,
        caption: parts.length > 1 ? `📦 ${part.filename} · Part ${i + 1}/${parts.length}` : `📁 ${part.filename}`
      }, { quoted: msg });
      if (!sent?.key?.id) throw new Error(`WhatsApp did not confirm upload of part ${i + 1}.`);
      if (parts.length > 1) await editStatus(sock, chat, statusKey, `📤 Sending parts… ${i + 1}/${parts.length}`);
    }
    await editStatus(sock, chat, statusKey, `✅ ${parts.length > 1 ? "All " + parts.length + " parts" : "File"} sent successfully.`);
  } catch (error) {
    const detail = String(error.message || "Unknown error").trim().split("\n").slice(-3).join("\n").slice(0, 800);
    try { await editStatus(sock, chat, statusKey, "❌ Download failed.\n" + detail); }
    catch { await reply("❌ Download failed.\n" + detail); }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
async function readCookieAttachment(doc, config) {
  const dir = await mkdtemp(path.join(config?.tempDir || tmpdir(), "omnibot-cookie-"));
  const file = path.join(dir, "cookies.txt");
  try {
    const stream = await downloadContentFromMessage(doc, "document");
    await pipeline(stream, createWriteStream(file, { mode: 0o600 }));
    return parseCookies(await readFile(file, "utf8"));
  } finally { await rm(dir, { recursive: true, force: true }); }
}
function messageText(msg) {
  return msg?.message?.conversation || msg?.message?.extendedTextMessage?.text
    || msg?.message?.imageMessage?.caption || msg?.message?.videoMessage?.caption
    || msg?.message?.documentMessage?.caption || "";
}

export async function handlePendingMessage({ msg, chat, sender, owner, sock, config, reply }) {
  const key = chat + ":" + sender;
  const session = pending.get(key);
  if (!session) return false;
  if (Date.now() - session.createdAt > 15 * 60 * 1000) {
    pending.delete(key);
    await reply("⌛ Cookie session expired. Reply to the cookie file with .download again.");
    return true;
  }
  if (!owner) return false;
  const urls = extractUrls(messageText(msg));
  if (!urls.length) {
    if (/^(cancel|stop)$/i.test(messageText(msg).trim())) {
      pending.delete(key); await reply("❎ Cookie download cancelled."); return true;
    }
    return false;
  }
  pending.delete(key);
  await downloadAndSend({ url: urls[0], cookies: session.cookies, sock, chat, msg, reply, config, referer: urls[1] });
  return true;
}

export default {
  name: "d",
  aliases: ["download"],
  category: "download",
  description: "Download a direct file URL using cookies from a replied cookie export",
  async execute({ args, reply, sock, chat, config, msg, sender, isOwner }) {
    if (!isOwner) return reply("❌ This cookie-authenticated download command is owner-only.");
    const cookieDoc = quotedDocument(msg);
    if (!cookieDoc) return reply("ℹ️ Reply to a .txt cookie export (Netscape cookies.txt or Playwright JSON) with .download.");
    let cookies;
    try { cookies = await readCookieAttachment(cookieDoc, config); }
    catch (error) { return reply("❌ Could not read cookie file: " + String(error.message || error).slice(0, 300)); }
    if (!cookies.length) return reply("❌ No usable cookies were found in that file.");
    const urls = extractUrls(args.join(" "));
    if (urls.length) return downloadAndSend({ url: urls[0], cookies, referer: urls[1], sock, chat, msg, reply, config });
    pending.set(chat + ":" + sender, { cookies, createdAt: Date.now() });
    return reply("🍪 Cookie file loaded for this download. Now send the direct download URL in your next message.\nSend *cancel* to discard it. Cookies are kept only in memory for this pending request and temporary files are deleted afterward.");
  },
  handlePendingMessage
};
