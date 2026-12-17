import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sessionKey, storeSession } from "../../core/reply-session.js";

const scriptPath = fileURLToPath(new URL("../../../scripts/hentai2read_search.py", import.meta.url));
const pending = new Map();
const active = new Set();
const TTL = 20 * 60 * 1000;

function runSearch(query, page, screenshotPath) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [scriptPath, query, "--page", String(page), "--screenshot", screenshotPath], {
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk.toString(); });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) return reject(new Error((stderr || "Hentai2Read search failed").trim()));
      try { resolve(JSON.parse(stdout)); }
      catch { reject(new Error("Hentai2Read search returned an invalid response.")); }
    });
  });
}

function extractUrl(input) {
  const cleaned = input.replace(/\\/g, "");
  const markdown = cleaned.match(/\]\((https?:\/\/[^)\s]+)\)/i);
  const plain = cleaned.match(/https?:\/\/[^\s<>\]]+/i);
  return (markdown?.[1] || plain?.[0] || "").replace(/[),.]+$/, "");
}

function keyFor(chat, senderJid, sender) {
  return chat + ":" + (senderJid || sender);
}

function menu(results, page) {
  const text = "🔎 Hentai2Read — search results (Page " + page + ")\\n\\n" +
    results.map((item, i) => (i + 1) + ". " + item.title).join("\\n") +
    "\\n\\nReply with a comic number to download it.\\nReply NEXT PAGE to load the next website page.\\nThis selection expires in 20 minutes.";
  if (text.length > 64000) throw new Error("This page has too many results to fit in one WhatsApp message (" + text.length + " characters).");
  return text;
}

function noResultsMessage(data, prefix) {
  const diagnostic = data?.diagnostic;
  if (!diagnostic) return prefix;
  const detail = [diagnostic.title, diagnostic.final_url, diagnostic.body].filter(Boolean).join("\n").slice(0, 450);
  return prefix + (detail ? "\n\nPage diagnostic:\n" + detail : "");
}

async function deleteMessage(sock, chat, key) {
  if (!key) return;
  try { await sock.sendMessage(chat, { delete: key }); } catch {}
}

export default {
  name: "h2r",
  aliases: [],
  category: "download",
  description: "Search Hentai2Read comics and download a selected result",
  async execute(context) {
    const { args, reply, sock, chat, senderJid, sender, plugins, config } = context;

    const key = keyFor(chat, senderJid, sender);
    const input = args.join(" ").trim();
    const replyKey = sessionKey(context, key);
    const current = pending.get(replyKey);

    if (args[0]?.toLowerCase() === "reply") {
      if (!current || Date.now() - current.createdAt > TTL) {
        pending.delete(replyKey);
        return reply("⌛ That Hentai2Read search selection expired. Search again.");
      }
      const answer = args.slice(1).join(" ").trim().toLowerCase();
      if (answer === "next" || answer === "next page") {
        if (active.has(key)) return reply("⏳ Your next Hentai2Read page is already loading.");
        active.add(key);
        const nextPage = current.page + 1;
        const workDir = await mkdtemp(path.join(config.tempDir, "h2r-search-"));
        try {
          const screenshotPath = path.join(workDir, "h2r-results.png");
          const data = await runSearch(current.query, nextPage, screenshotPath);
          if (!data.results?.length) return reply(noResultsMessage(data, "❌ No more Hentai2Read results were found."));
          const screenshot = await readFile(data.screenshot || screenshotPath);
          await sock.sendMessage(chat, { image: screenshot, caption: "🔎 Hentai2Read — results screenshot (page " + nextPage + ")" });
          const prompt = await sock.sendMessage(chat, { text: menu(data.results, nextPage) });
          await deleteMessage(sock, chat, current.promptKey);
          pending.delete(replyKey);
          storeSession(pending, key, prompt?.key, { ...current, page: nextPage, results: data.results, promptKey: prompt?.key, createdAt: Date.now() });
        } catch (error) {
          await reply("❌ Could not load the next Hentai2Read page. " + String(error.message || "Unknown error").slice(0, 600));
        } finally {
          await rm(workDir, { recursive: true, force: true });
          active.delete(key);
        }
        return;
      }

      if (!/^\d+$/.test(answer)) return reply("❌ Reply with a comic number or NEXT PAGE.");
      const index = Number(answer) - 1;
      if (index < 0 || index >= current.results.length) {
        return reply("❌ Choose a comic from 1 to " + current.results.length + ".");
      }
      if (context.msg?.key) await deleteMessage(sock, chat, context.msg.key);
      const selected = current.results[index];
      const downloader = plugins?.find(plugin => plugin.name === "h2rdl");
      if (!downloader) return reply("❌ The existing Hentai2Read downloader plugin is not loaded.");
      return downloader.execute({ ...context, args: [selected.url], command: "h2rdl" });
    }

    const directUrl = extractUrl(input);
    if (directUrl) {
      const downloader = plugins?.find(plugin => plugin.name === "h2rdl");
      if (!downloader) return reply("❌ The existing Hentai2Read downloader plugin is not loaded.");
      return downloader.execute({ ...context, args: [directUrl], command: "h2rdl" });
    }
    if (!input) return reply("ℹ️ Usage: .h2r <search words> or .h2r <Hentai2Read comic link>");
    if (active.has(key)) return reply("⏳ A Hentai2Read search is already running for you.");

    active.add(key);
    const workDir = await mkdtemp(path.join(config.tempDir, "h2r-search-"));
    try {
      const status = await reply("🔎 Searching Hentai2Read for: " + input);
      const screenshotPath = path.join(workDir, "h2r-results.png");
      const data = await runSearch(input, 1, screenshotPath);
      if (!data.results?.length) {
        const message = noResultsMessage(data, "❌ No matching Hentai2Read comics found.");
        if (status?.key) await sock.sendMessage(chat, { text: message, edit: status.key });
        else await reply(message);
        return;
      }
      const listing = menu(data.results, 1);
      const screenshot = await readFile(data.screenshot || screenshotPath);
      await sock.sendMessage(chat, { image: screenshot, caption: "🔎 Hentai2Read — results screenshot (page 1)" });
      const image = await sock.sendMessage(chat, { text: listing });
      await deleteMessage(sock, chat, status?.key);
      storeSession(pending, key, image?.key, {
        query: input, page: 1, results: data.results, promptKey: image?.key, createdAt: Date.now()
      });
    } catch (error) {
      await reply("❌ Hentai2Read search failed.\n" + String(error.message || "Unknown error").slice(0, 650));
    } finally {
      await rm(workDir, { recursive: true, force: true });
      active.delete(key);
    }
  }
};
