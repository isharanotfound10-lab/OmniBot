import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sessionKey, storeSession } from "../../core/reply-session.js";

const searchScript = fileURLToPath(new URL("../../../scripts/cporn_search.py", import.meta.url));
const pending = new Map();
const active = new Set();
const TTL = 20 * 60 * 1000;
const fallbackKey = ctx => ctx.chat + ":" + (ctx.senderJid || ctx.sender || ctx.chat);

function runProcess(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk.toString(); });
    child.stderr.on("data", chunk => { stderr = (stderr + chunk.toString()).slice(-3000); });
    child.on("error", reject);
    child.on("close", code => code === 0
      ? resolve(stdout)
      : reject(new Error((stderr || stdout || command + " failed with code " + code).trim().slice(-1100))));
  });
}

async function removeMessage(sock, chat, key) {
  if (key) try { await sock.sendMessage(chat, { delete: key }); } catch {}
}

function extractUrl(input) {
  return (input.match(/https?:\/\/[^\s<>\]]+/i)?.[0] || "").replace(/[),.]+$/, "");
}

function menu(data) {
  return [
    "🔎 CPORN — search results",
    "",
    ...data.results.map((item, index) => (index + 1) + ". " + item.title + (item.duration ? " [" + item.duration + "]" : "")),
    "",
    "Reply to this message with a result number to get its video link.",
    "Selection expires after 20 minutes."
  ].join("\n");
}

async function search(query, screenshot) {
  const output = await runProcess("python3", [searchScript, query, screenshot]);
  try { return JSON.parse(output); }
  catch { throw new Error("CPORN search returned invalid JSON."); }
}

export default {
  name: "cporn",
  aliases: [],
  category: "download",
  description: "Search CartoonPorn videos and return the selected video link",
  async execute(ctx) {
    const { args, reply, sock, chat, msg, config } = ctx;
    const input = args.join(" ").trim();
    const stateKey = sessionKey(ctx, fallbackKey(ctx));
    const current = pending.get(stateKey);

    if (args[0]?.toLowerCase() === "reply") {
      if (!current || Date.now() - current.createdAt > TTL) {
        pending.delete(stateKey);
        return reply("⌛ CPORN search selection expired. Search again.");
      }
      const answer = args.slice(1).join(" ").trim();
      if (!/^\d+$/.test(answer)) return reply("❌ Reply with a result number.");
      const index = Number(answer) - 1;
      if (index < 0 || index >= current.results.length) {
        return reply("❌ Choose a result from 1 to " + current.results.length + ".");
      }
      pending.delete(stateKey);
      const selected = current.results[index];
      await removeMessage(sock, chat, msg?.key);
      return reply("🎬 CPORN — " + selected.title + "\n" + selected.url);
    }

    const url = extractUrl(input);
    if (url) {
      let parsed;
      try { parsed = new URL(url); } catch { return reply("❌ Please provide a valid CartoonPorn video URL."); }
      if (parsed.protocol !== "https:" || !["www.cartoonporn.com", "cartoonporn.com"].includes(parsed.hostname) || parsed.pathname === "/") {
        return reply("❌ Only HTTPS CartoonPorn video-page URLs are supported.");
      }
      return reply("🎬 CPORN video link:\n" + url);
    }

    if (!input) return reply("ℹ️ Usage: .cporn <search words> or .cporn <CartoonPorn video URL>");
    const key = fallbackKey(ctx);
    if (active.has(key)) return reply("⏳ A CPORN search is already running for you.");
    active.add(key);
    const workDir = await mkdtemp(path.join(config.tempDir, "cporn-search-"));
    let status;
    try {
      status = await reply("🔎 CPORN — searching for: " + input);
      const screenshotPath = path.join(workDir, "cporn-results.png");
      const data = await search(input, screenshotPath);
      if (!data.results?.length) {
        if (status?.key) await sock.sendMessage(chat, { text: "❌ No CPORN results found.", edit: status.key });
        return;
      }
      const screenshot = await readFile(data.screenshot || screenshotPath);
      await sock.sendMessage(chat, { image: screenshot, caption: "🔎 CPORN — fully loaded search results" });
      const prompt = await sock.sendMessage(chat, { text: menu(data) });
      if (status?.key) await removeMessage(sock, chat, status.key);
      storeSession(pending, key, prompt?.key, { query: input, results: data.results, createdAt: Date.now() });
    } catch (error) {
      const message = "❌ CPORN search failed.\n" + String(error.message || error).slice(0, 750);
      if (status?.key) await sock.sendMessage(chat, { text: message, edit: status.key });
      else await reply(message);
    } finally {
      await rm(workDir, { recursive: true, force: true });
      active.delete(key);
    }
  }
};
