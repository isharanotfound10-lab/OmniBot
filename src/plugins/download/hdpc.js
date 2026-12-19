import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sessionKey, storeSession } from "../../core/reply-session.js";

const helper = fileURLToPath(new URL("../../../scripts/hdpc.py", import.meta.url));
const pending = new Map();
const active = new Set();
const TTL = 20 * 60 * 1000;
const keyFor = ctx => ctx.chat + ":" + (ctx.senderJid || ctx.sender || ctx.chat);
const extractUrl = value => (value.match(/https?:\/\/[^\s<>\]]+/i)?.[0] || "").replace(/[),.]+$/, "");

function runHelper(mode, input, outputDir, screenshotPath) {
  return new Promise((resolve, reject) => {
    const args = mode === "search"
      ? [helper, "search", input, screenshotPath]
      : [helper, "download", input, outputDir];
    const child = spawn("python3", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => stdout += chunk.toString());
    child.stderr.on("data", chunk => stderr += chunk.toString());
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) return reject(new Error((stderr || stdout || "HDPC helper failed").trim().slice(-1000)));
      try { resolve(JSON.parse(stdout)); }
      catch { reject(new Error("HDPC helper returned invalid JSON.")); }
    });
  });
}

function menu(results) {
  const value = ["🔎 HDPornComics — search results", "", ...results.map((item, i) => (i + 1) + ". " + item.title), "", "Reply to this message with a number to download the comic ZIP.", "Selection expires in 20 minutes."].join("\n");
  if (value.length > 64000) throw new Error("Search results exceed WhatsApp's message limit.");
  return value;
}

async function downloadSelected(ctx, url, replyKey, fallback) {
  const { reply, sock, chat, config, msg } = ctx;
  if (active.has(fallback)) return reply("⏳ Your HDPornComics task is already running.");
  active.add(fallback);
  const dir = await mkdtemp(path.join(config.tempDir, "hdpc-"));
  let status;
  try {
    status = await reply("📚 Opening HDPornComics gallery and collecting pages…");
    const data = await runHelper("download", url, dir);
    const zipPath = path.resolve(data.zip);
    if (!zipPath.startsWith(path.resolve(dir) + path.sep)) throw new Error("Invalid ZIP output path.");
    const info = await stat(zipPath);
    if (!info.size || info.size > 2_000_000_000) throw new Error("ZIP is empty or exceeds WhatsApp's 2 GB document limit.");
    const sent = await sock.sendMessage(chat, {
      document: { url: zipPath },
      mimetype: "application/zip",
      fileName: path.basename(zipPath),
      caption: "✅ HDPornComics gallery"
    }, { quoted: msg });
    if (!sent?.key?.id) throw new Error("WhatsApp did not confirm the ZIP upload.");
    if (status?.key) { try { await sock.sendMessage(chat, { delete: status.key }); } catch {} }
  } catch (error) {
    const message = "❌ HDPornComics download failed.\n" + String(error.message || error).slice(0, 850);
    if (status?.key) await sock.sendMessage(chat, { text: message, edit: status.key });
    else await reply(message);
  } finally {
    await rm(dir, { recursive: true, force: true });
    active.delete(fallback);
    pending.delete(replyKey);
  }
}

export default {
  name: "hdpc",
  aliases: [],
  category: "download",
  description: "Search HDPornComics and download a selected comic gallery as ZIP",
  async execute(ctx) {
    const { args, reply, sock, chat, config } = ctx;
    const input = args.join(" ").trim();
    const fallback = keyFor(ctx);
    const replyKey = sessionKey(ctx, fallback);
    const current = pending.get(replyKey);

    if (args[0]?.toLowerCase() === "reply" || /^\d+$/.test(args[0] || "")) {
      if (!current || Date.now() - current.createdAt > TTL) {
        pending.delete(replyKey);
        return reply("⌛ HDPornComics selection expired. Search again with .hdpc <query>.");
      }
      const answer = (args[0]?.toLowerCase() === "reply" ? args.slice(1) : args).join(" ").trim();
      if (!/^\d+$/.test(answer)) return reply("❌ Reply with a result number.");
      const selected = current.results[Number(answer) - 1];
      if (!selected) return reply("❌ Choose a number from 1 to " + current.results.length + ".");
      return downloadSelected(ctx, selected.url, replyKey, fallback);
    }

    if (!input) return reply("ℹ️ Usage: .hdpc <search words> or .hdpc <HDPornComics comic URL>");
    const url = extractUrl(input);
    if (url) {
      let parsed;
      try { parsed = new URL(url); } catch { return reply("❌ Please provide a valid HDPornComics URL."); }
      if (parsed.protocol !== "https:" || !/(^|\.)hdporncomics\.com$/i.test(parsed.hostname) || parsed.pathname === "/") {
        return reply("❌ Only HTTPS HDPornComics comic-page URLs are supported.");
      }
      return downloadSelected(ctx, parsed.href, replyKey, fallback);
    }

    if (active.has(fallback)) return reply("⏳ Your HDPornComics search is already running.");
    active.add(fallback);
    const dir = await mkdtemp(path.join(config.tempDir, "hdpc-search-"));
    let status;
    try {
      status = await reply("🔎 Searching HDPornComics for: " + input);
      const screenshotPath = path.join(dir, "hdpc-results.png");
      const data = await runHelper("search", input, dir, screenshotPath);
      if (!data.results?.length) {
        const message = "❌ No matching HDPornComics results found.";
        if (status?.key) await sock.sendMessage(chat, { text: message, edit: status.key });
        else await reply(message);
        return;
      }
      const screenshot = await readFile(data.screenshot || screenshotPath);
      await sock.sendMessage(chat, { image: screenshot, caption: "🔎 HDPornComics — search results screenshot" });
      const prompt = await sock.sendMessage(chat, { text: menu(data.results) });
      if (status?.key) { try { await sock.sendMessage(chat, { delete: status.key }); } catch {} }
      storeSession(pending, fallback, prompt?.key, { query: input, results: data.results, createdAt: Date.now() });
    } catch (error) {
      const message = "❌ HDPornComics search failed.\n" + String(error.message || error).slice(0, 800);
      if (status?.key) await sock.sendMessage(chat, { text: message, edit: status.key });
      else await reply(message);
    } finally {
      await rm(dir, { recursive: true, force: true });
      active.delete(fallback);
    }
  }
};
