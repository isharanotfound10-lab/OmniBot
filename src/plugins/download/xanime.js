import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { sessionKey, storeSession } from "../../core/reply-session.js";

const scriptPath = fileURLToPath(new URL("../../../scripts/xanime_search.py", import.meta.url));
const pending = new Map();
const active = new Set();
const TTL = 20 * 60 * 1000;

function runSearch(query, page) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [scriptPath, query, "--page", String(page)], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk.toString(); });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) return reject(new Error((stderr || "XAnime search failed").trim()));
      try { resolve(JSON.parse(stdout)); }
      catch { reject(new Error("XAnime search returned an invalid response.")); }
    });
  });
}

function extractUrl(input) {
  const cleaned = input.replace(/\\/g, "");
  const markdown = cleaned.match(/\]\((https?:\/\/[^)\s]+)\)/i);
  const plain = cleaned.match(/https?:\/\/[^\s<>\]]+/i);
  return (markdown?.[1] || plain?.[0] || "").replace(/[),.]+$/, "");
}

function menu(results, page) {
  return [
    "🔎 XAnime — search results (Page " + page + ")",
    "",
    ...results.map((item, index) => (index + 1) + ". " + item.title + (item.episodes.length > 1 ? " (" + item.episodes.length + " results)" : "")),
    "",
    "Reply with a series number.",
    "Reply NEXT PAGE to load the next website page.",
    "This selection expires in 20 minutes."
  ].join("\n");
}

function keyFor(chat, senderJid, sender) {
  return chat + ":" + (senderJid || sender);
}

export default {
  name: "xanime",
  aliases: [],
  category: "download",
  description: "Search XAnime series or open an episode link",
  async execute(context) {
    const { args, reply, sock, chat, senderJid, sender, plugins } = context;
    const key = keyFor(chat, senderJid, sender);
    const input = args.join(" ").trim();
    const replyKey = sessionKey(context, key);
    const current = pending.get(replyKey);

    if (args[0]?.toLowerCase() === "reply") {
      if (!current || Date.now() - current.createdAt > TTL) {
        pending.delete(replyKey);
        return reply("⌛ That XAnime search selection expired. Search again.");
      }
      const answer = args.slice(1).join(" ").trim().toLowerCase();
      if (answer === "next" || answer === "next page") {
        if (active.has(key)) return reply("⏳ Your next XAnime page is already loading.");
        active.add(key);
        try {
          const data = await runSearch(current.query, current.page + 1);
          if (!data.results?.length) return reply("ℹ️ There are no more XAnime results.");
          const prompt = await reply(menu(data.results, data.page));
          storeSession(pending, key, prompt?.key, { query: current.query, page: data.page, results: data.results, promptKey: prompt?.key, createdAt: Date.now() });
        } catch (error) {
          await reply("❌ Could not load the next XAnime page. " + String(error.message || error).slice(0, 500));
        } finally { active.delete(key); }
        return;
      }
      if (!/^\d+$/.test(answer)) return reply("Reply with a series number or NEXT PAGE.");
      const index = Number(answer) - 1;
      if (index < 0 || index >= current.results.length) return reply("❌ Choose a series from 1 to " + current.results.length + ".");
      const selected = current.results[index];
      // Keep the search menu and its result list active so another result can be selected.
      const downloader = plugins?.find(plugin => plugin.name === "xanimedl");
      if (!downloader) return reply("❌ The XAnime downloader plugin is not loaded.");
      return downloader.execute({ ...context, args: [selected.url], command: "xanimedl" });
    }

    const url = extractUrl(input);
    if (url) {
      const downloader = plugins?.find(plugin => plugin.name === "xanimedl");
      if (!downloader) return reply("❌ The XAnime downloader plugin is not loaded.");
      return downloader.execute({ ...context, args: [url], command: "xanimedl" });
    }
    if (!input) return reply("ℹ️ Usage: .xanime <search query> or .xanime <episode link>");
    const status = await reply("🔎 Searching XAnime for: " + input);
    try {
      const data = await runSearch(input, 1);
      if (!data.results?.length) {
        if (status?.key) await sock.sendMessage(chat, { text: "❌ No matching series found. Try a different search.", edit: status.key });
        else await reply("❌ No matching series found. Try a different search.");
        return;
      }
      const prompt = await reply(menu(data.results, data.page || 1));
      if (status?.key) {
        try { await sock.sendMessage(chat, { delete: status.key }); } catch {}
      }
      storeSession(pending, key, prompt?.key, { query: input, page: data.page || 1, results: data.results, promptKey: prompt?.key, createdAt: Date.now() });
    } catch (error) {
      const message = "❌ XAnime search failed.\n" + String(error.message || "Unknown error").slice(0, 600);
      if (status?.key) await sock.sendMessage(chat, { text: message, edit: status.key });
      else await reply(message);
    }
  }
};
