import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(new URL("../../../scripts/hitomi_search.py", import.meta.url));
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
      if (code !== 0) return reject(new Error((stderr || "Hitomi search failed").trim()));
      try { resolve(JSON.parse(stdout)); }
      catch { reject(new Error("Hitomi search returned an invalid response.")); }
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
  const header = "🔎 Hitomi.la — search results (Page " + page + ")\n\n";
  const footer = "\n\nReply with a gallery number to download it.\nThis selection expires in 20 minutes.";
  const visible = [];
  let caption = header;
  for (const item of results) {
    const line = (visible.length + 1) + ". " + item.title + "\n";
    const nextLine = caption + line + footer + "\n" + (visible.length + 2) + ". Next";
    if (nextLine.length > 1024) break;
    visible.push(item);
    caption += line;
  }
  const nextLine = footer + "\n" + (visible.length + 1) + ". Next";
  caption += nextLine;
  if (visible.length < results.length) {
    caption = caption.slice(0, 990) + "\n…more results not shown";
  }
  return { caption, results: visible };
}

function noResultsMessage(data, prefix) {
  const diagnostic = data?.diagnostic;
  if (!diagnostic) return prefix;
  const detail = [diagnostic.title, diagnostic.final_url, diagnostic.body]
    .filter(Boolean).join("\n").slice(0, 450);
  return prefix + (detail ? "\n\nPage diagnostic:\n" + detail : "");
}

async function deleteMessage(sock, chat, key) {
  if (!key) return;
  try { await sock.sendMessage(chat, { delete: key }); } catch {}
}

export default {
  name: "hitomi",
  aliases: [],
  category: "download",
  description: "Search Hitomi.la galleries and download a selected result",
  async execute(context) {
    const { args, reply, sock, chat, senderJid, sender, isOwner, plugins, config } = context;
    if (!isOwner) return reply("🔒 This command is owner-only while being tested.");

    const key = keyFor(chat, senderJid, sender);
    const input = args.join(" ").trim();
    const current = pending.get(key);

    if (args[0]?.toLowerCase() === "reply") {
      if (!current || Date.now() - current.createdAt > TTL) {
        pending.delete(key);
        return reply("⌛ That Hitomi search selection expired. Search again.");
      }
      const answer = args.slice(1).join(" ").trim().toLowerCase();
      if (answer === "next" || answer === String(current.results.length + 1)) {
        const nextPage = current.page + 1;
        if (active.has(key)) return reply("⏳ Your next Hitomi page is already loading.");
        active.add(key);
        const workDir = await mkdtemp(path.join(config.tempDir, "hitomi-search-"));
        try {
          const data = await runSearch(current.query, nextPage, path.join(workDir, "hitomi-results.png"));
          if (!data.results?.length) return reply(noResultsMessage(data, "❌ No more Hitomi results were found."));
          const listing = menu(data.results, nextPage);
          const image = await sock.sendMessage(chat, {
            image: { url: data.screenshot },
            caption: listing.caption
          });
          await deleteMessage(sock, chat, current.promptKey);
          await deleteMessage(sock, chat, current.imageKey);
          pending.set(key, {
            ...current,
            page: nextPage,
            results: listing.results,
            promptKey: image?.key,
            imageKey: null,
            createdAt: Date.now()
          });
        } catch (error) {
          await reply("❌ Could not load the next Hitomi page.\n" +
            String(error.message || "Unknown error").slice(0, 600));
        } finally {
          await rm(workDir, { recursive: true, force: true });
          active.delete(key);
        }
        return;
      }

      if (!/^\d+$/.test(answer)) return reply("❌ Reply with a gallery number or choose Next.");
      const index = Number(answer) - 1;
      if (index < 0 || index >= current.results.length) {
        return reply("❌ Choose a gallery from 1 to " + current.results.length + ", or " +
          (current.results.length + 1) + " for Next.");
      }
      const selected = current.results[index];
      const downloader = plugins?.find(plugin => plugin.name === "hldl");
      if (!downloader) return reply("❌ The existing Hitomi downloader plugin is not loaded.");
      return downloader.execute({ ...context, args: [selected.url], command: "hldl" });
    }

    const directUrl = extractUrl(input);
    if (directUrl) {
      const downloader = plugins?.find(plugin => plugin.name === "hldl");
      if (!downloader) return reply("❌ The existing Hitomi downloader plugin is not loaded.");
      return downloader.execute({ ...context, args: [directUrl], command: "hldl" });
    }
    if (!input) return reply("ℹ️ Usage: .hitomi <search words> or .hitomi <Hitomi gallery link>");
    if (active.has(key)) return reply("⏳ A Hitomi search is already running for you.");

    active.add(key);
    const workDir = await mkdtemp(path.join(config.tempDir, "hitomi-search-"));
    try {
      const status = await reply("🔎 Searching Hitomi.la for: " + input);
      const data = await runSearch(input, 1, path.join(workDir, "hitomi-results.png"));
      if (!data.results?.length) {
        const message = noResultsMessage(data, "❌ No matching Hitomi galleries found.");
        if (status?.key) await sock.sendMessage(chat, { text: message, edit: status.key });
        else await reply(message);
        return;
      }
      const listing = menu(data.results, 1);
      const image = await sock.sendMessage(chat, {
        image: { url: data.screenshot },
        caption: listing.caption
      });
      await deleteMessage(sock, chat, status?.key);
      pending.set(key, {
        query: input,
        page: 1,
        results: listing.results,
        promptKey: image?.key,
        imageKey: null,
        createdAt: Date.now()
      });
    } catch (error) {
      const message = "❌ Hitomi search failed.\n" +
        String(error.message || "Unknown error").slice(0, 650);
      await reply(message);
    } finally {
      await rm(workDir, { recursive: true, force: true });
      active.delete(key);
    }
  }
};
