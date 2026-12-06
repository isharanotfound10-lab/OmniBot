import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(new URL("../../../scripts/xanime_search.py", import.meta.url));
const pending = new Map();
const TTL = 20 * 60 * 1000;

function runSearch(query) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [scriptPath, query], { stdio: ["ignore", "pipe", "pipe"] });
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
  const cleaned = input.replace(/\\\\/g, "");
  const markdown = cleaned.match(/\\]\\((https?:\\/\\/[^)\\s]+)\\)/i);
  const plain = cleaned.match(/https?:\\/\\/[^\\s<>\\]]+/i);
  return (markdown?.[1] || plain?.[0] || "").replace(/[),.]+$/, "");
}

function menu(results) {
  return [
    "🔎 XAnime — search results",
    "",
    ...results.map((item, index) => (index + 1) + ". " + item.title + (item.episodes.length > 1 ? " (" + item.episodes.length + " results)" : "")),
    "",
    "Reply with a series number.",
    "This selection expires in 20 minutes."
  ].join("\\n");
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
    const { args, reply, sock, chat, senderJid, sender, isOwner, plugins } = context;
    if (!isOwner) return reply("🔒 This command is owner-only while being tested.");
    const key = keyFor(chat, senderJid, sender);
    const input = args.join(" ").trim();
    const current = pending.get(key);

    if (args[0]?.toLowerCase() === "reply") {
      if (!current || Date.now() - current.createdAt > TTL) {
        pending.delete(key);
        return reply("⌛ That XAnime search selection expired. Search again.");
      }
      const answer = args.slice(1).join(" ").trim();
      if (!/^\\d+$/.test(answer)) return reply("❌ Reply with the number of a series.");
      const index = Number(answer) - 1;
      if (index < 0 || index >= current.results.length) return reply("❌ Choose a series from 1 to " + current.results.length + ".");
      const selected = current.results[index];
      pending.delete(key);
      if (current.promptKey) {
        try { await sock.sendMessage(chat, { delete: current.promptKey }); } catch {}
      }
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
      const data = await runSearch(input);
      if (!data.results?.length) {
        if (status?.key) await sock.sendMessage(chat, { text: "❌ No matching series found. Try a different search.", edit: status.key });
        else await reply("❌ No matching series found. Try a different search.");
        return;
      }
      const prompt = await reply(menu(data.results));
      if (status?.key) {
        try { await sock.sendMessage(chat, { delete: status.key }); } catch {}
      }
      pending.set(key, { results: data.results, promptKey: prompt?.key, createdAt: Date.now() });
    } catch (error) {
      const message = "❌ XAnime search failed.\\n" + String(error.message || "Unknown error").slice(0, 600);
      if (status?.key) await sock.sendMessage(chat, { text: message, edit: status.key });
      else await reply(message);
    }
  }
};
