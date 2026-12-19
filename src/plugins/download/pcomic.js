import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sessionKey, storeSession } from "../../core/reply-session.js";

const scriptPath = fileURLToPath(new URL("../../../scripts/porn_comic.py", import.meta.url));
const pending = new Map();
const active = new Set();
const TTL = 20 * 60 * 1000;
const MAX_UPLOAD_BYTES = 2_000_000_000;
const keyFor = ctx => ctx.chat + ":" + (ctx.senderJid || ctx.sender || ctx.chat);
const extractUrl = value => (value.match(/https?:\/\/[^\s<>\]]+/i)?.[0] || "").replace(/[),.]+$/, "");

function run(args, timeout = 2 * 60 * 60 * 1000) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [scriptPath, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), timeout);
    child.stdout.on("data", chunk => stdout += chunk.toString());
    child.stderr.on("data", chunk => stderr += chunk.toString());
    child.on("error", error => { clearTimeout(timer); reject(error); });
    child.on("close", code => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error((stderr || stdout || "Porn-Comic helper failed").trim().slice(-1000)));
      if (args[0] === "search") {
        try { resolve(JSON.parse(stdout)); }
        catch { reject(new Error("Porn-Comic search returned invalid JSON.")); }
      } else resolve(stdout);
    });
  });
}

function menu(results) {
  const value = ["🔎 Porn-Comic — search results", "", ...results.map((item, i) => (i + 1) + ". " + item.title), "", "Reply to this message with a number to download the comic.", "Selection expires in 20 minutes."].join("\n");
  if (value.length > 64000) throw new Error("Search results exceed WhatsApp's message limit.");
  return value;
}

async function download(ctx, url, fallback, replyKey) {
  const { reply, sock, chat, msg, config } = ctx;
  if (active.has(fallback)) return reply("⏳ Your Porn-Comic task is already running.");
  active.add(fallback);
  const workDir = await mkdtemp(path.join(config.tempDir, "pcomic-"));
  try {
    await reply("📥 Porn-Comic download started. I'll send the ZIP when it's ready.");
    const output = await run([url, workDir]);
    const zipPath = output.split(/\r?\n/).find(line => line.startsWith("ZIP:"))?.slice(4).trim();
    if (!zipPath) throw new Error("Downloader completed without returning a ZIP archive.");
    const resolved = path.resolve(zipPath);
    if (!resolved.startsWith(path.resolve(workDir) + path.sep)) throw new Error("Invalid ZIP output path.");
    const info = await stat(resolved);
    if (!info.size || info.size > MAX_UPLOAD_BYTES) throw new Error("ZIP is empty or exceeds WhatsApp's 2 GB document limit.");
    await sock.sendMessage(chat, { document: { url: resolved }, mimetype: "application/zip", fileName: path.basename(resolved), caption: "✅ Porn-Comic gallery ZIP" }, { quoted: msg });
    pending.delete(replyKey);
  } catch (error) {
    await reply("❌ Porn-Comic download failed.\n" + String(error.message || error).slice(0, 900));
  } finally {
    await rm(workDir, { recursive: true, force: true });
    active.delete(fallback);
  }
}

export default {
  name: "pcomic",
  aliases: [],
  category: "download",
  description: "Search Porn-Comic and download a selected manga as a ZIP",
  async execute(ctx) {
    const { args, reply, sock, chat, config } = ctx;
    const input = args.join(" ").trim();
    const fallback = keyFor(ctx);
    const replyKey = sessionKey(ctx, fallback);
    const current = pending.get(replyKey);

    if (args[0]?.toLowerCase() === "reply") {
      if (!current || Date.now() - current.createdAt > TTL) {
        pending.delete(replyKey);
        return reply("⌛ Porn-Comic selection expired. Search again with .pcomic <query>.");
      }
      const answer = args.slice(1).join(" ").trim();
      if (!/^\d+$/.test(answer)) return reply("❌ Reply with only a result number.");
      const selected = current.results[Number(answer) - 1];
      if (!selected) return reply("❌ Choose a number from 1 to " + current.results.length + ".");
      return download(ctx, selected.url, fallback, replyKey);
    }

    const url = extractUrl(input);
    if (url) {
      let parsed;
      try { parsed = new URL(url); } catch { return reply("❌ Please provide a valid Porn-Comic URL."); }
      if (parsed.protocol !== "https:" || !["porn-comic.com", "www.porn-comic.com"].includes(parsed.hostname) || parsed.pathname === "/") {
        return reply("❌ Only HTTPS Porn-Comic comic-page URLs are supported.");
      }
      return download(ctx, url, fallback, replyKey);
    }

    if (!input) return reply("ℹ️ Usage: .pcomic <search words> or .pcomic <Porn-Comic page URL>");
    if (active.has(fallback)) return reply("⏳ Your Porn-Comic search is already running.");
    active.add(fallback);
    const workDir = await mkdtemp(path.join(config.tempDir, "pcomic-search-"));
    let status;
    try {
      status = await reply("🔎 Searching Porn-Comic for: " + input);
      const screenshotPath = path.join(workDir, "porn-comic-results.png");
      const data = await run(["search", input, screenshotPath]);
      if (!data.results?.length) {
        const message = "❌ No matching Porn-Comic results found.";
        if (status?.key) await sock.sendMessage(chat, { text: message, edit: status.key });
        else await reply(message);
        return;
      }
      const screenshot = await readFile(data.screenshot || screenshotPath);
      await sock.sendMessage(chat, { image: screenshot, caption: "🔎 Porn-Comic — search results screenshot" });
      const prompt = await sock.sendMessage(chat, { text: menu(data.results) });
      if (status?.key) { try { await sock.sendMessage(chat, { delete: status.key }); } catch {} }
      storeSession(pending, fallback, prompt?.key, { query: input, results: data.results, promptKey: prompt?.key, createdAt: Date.now() });
    } catch (error) {
      const message = "❌ Porn-Comic search failed.\n" + String(error.message || error).slice(0, 800);
      if (status?.key) await sock.sendMessage(chat, { text: message, edit: status.key });
      else await reply(message);
    } finally {
      await rm(workDir, { recursive: true, force: true });
      active.delete(fallback);
    }
  }
};
