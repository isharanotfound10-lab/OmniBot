import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { sessionKey, storeSession } from "../../core/reply-session.js";

const scriptPath = fileURLToPath(new URL("../../../scripts/rule34world.py", import.meta.url));
const pending = new Map();
const active = new Set();
const TTL = 20 * 60 * 1000;

function runHelper(query) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [scriptPath, "search", query], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk.toString(); });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) return reject(new Error((stderr || "Rule34.world search failed").trim()));
      try { resolve(JSON.parse(stdout)); }
      catch { reject(new Error("Rule34.world returned invalid search data.")); }
    });
  });
}

function makeMenu(results) {
  const lines = [
    "🔎 Rule34.world — search results",
    "",
    ...results.map((item, index) => {
      const formats = item.formats?.map(fmt => ({ "100": "MP4", "101": "720p", "102": "480p", "10": "Image" }[fmt])).join("/");
      return (index + 1) + ". " + item.title + " · #" + item.id + (formats ? " · " + formats : "");
    }),
    "",
    "Reply with a result number to open its download options.",
    "This selection expires in 20 minutes."
  ];
  return lines.join("\\n").slice(0, 1000);
}mport { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { sessionKey, storeSession } from "../../core/reply-session.js";

const scriptPath = fileURLToPath(new URL("../../../scripts/rule34world.py", import.meta.url));
const pending = new Map();
const active = new Set();
const TTL = 20 * 60 * 1000;

function runHelper(query) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [scriptPath, "search", query], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk.toString(); });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) return reject(new Error((stderr || "Rule34.world search failed").trim()));
      try { resolve(JSON.parse(stdout)); }
      catch { reject(new Error("Rule34.world returned invalid search data.")); }
    });
  });
}

function makeMenu(results) {
  const lines = [
    "🔎 Rule34.world — search results",
    "",
    ...results.map((item, index) => {
      const tags = item.tags?.slice(0, 5).join(", ");
      const formats = item.formats?.map(fmt => ({ "100": "MP4", "101": "720p", "102": "480p", "10": "Image" }[fmt])).join(" / ");
      return (index + 1) + ". " + item.title + " · #" + item.id +
        (formats ? "\n   " + formats : "") + (tags ? "\n   " + tags : "");
    }),
    "",
    "Reply with a result number to open its download options.",
    "This selection expires in 20 minutes."
  ];
  return lines.join("\n").slice(0, 4000);
}

export default {
  name: "r34w",
  aliases: [],
  category: "download",
  description: "Search Rule34.world posts",
  async execute(ctx) {
    const { args, reply, sock, chat, senderJid, sender, plugins } = ctx;
    const input = args.join(" ").trim();
    const key = chat + ":" + (senderJid || sender);
    const replyKey = sessionKey(ctx, key);
    const current = pending.get(replyKey);

    if (args[0]?.toLowerCase() === "reply") {
      if (!current || Date.now() - current.createdAt > TTL) {
        pending.delete(replyKey);
        return reply("⌛ That Rule34.world search expired. Search again.");
      }
      const answer = args.slice(1).join(" ").trim();
      if (!/^\d+$/.test(answer)) return reply("❌ Reply with a result number.");
      const index = Number(answer) - 1;
      if (index < 0 || index >= current.results.length) return reply("❌ Choose a result from 1 to " + current.results.length + ".");
      const selected = current.results[index];
      const downloader = plugins?.find(plugin => plugin.name === "r34dl");
      if (!downloader) return reply("❌ The shared .r34dl downloader is not loaded.");
      return downloader.execute({ ...ctx, args: [selected.url], command: "r34dl" });
    }

    if (!input) return reply("ℹ️ Usage: .r34w <search tags>");
    if (active.has(key)) return reply("⏳ A Rule34.world search is already running for you.");
    active.add(key);
    const status = await reply("🔎 Searching Rule34.world for: " + input);
    try {
      const data = await runHelper(input);
      const results = (data.results || []).slice(0, 12);
      if (!results.length) {
        if (status?.key) await sock.sendMessage(chat, { text: "❌ No Rule34.world results found.", edit: status.key });
        else await reply("❌ No Rule34.world results found.");
        return;
      }
      const caption = makeMenu(results);
      const firstThumb = results.find(item => item.thumbnail)?.thumbnail;
      let prompt;
      if (firstThumb) {
        try {
          prompt = await sock.sendMessage(chat, { image: { url: firstThumb }, caption });
        } catch {
          prompt = await reply(caption);
        }
      } else {
        prompt = await reply(caption);
      }
      if (status?.key) try { await sock.sendMessage(chat, { delete: status.key }); } catch {}
      storeSession(pending, key, prompt?.key, { results, promptKey: prompt?.key, createdAt: Date.now() });
    } catch (error) {
      const message = "❌ Rule34.world search failed.\n" + String(error.message || error).slice(0, 600);
      if (status?.key) await sock.sendMessage(chat, { text: message, edit: status.key });
      else await reply(message);
    } finally {
      active.delete(key);
    }
  }
};
