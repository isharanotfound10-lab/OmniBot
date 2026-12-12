import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sessionKey, storeSession } from "../../core/reply-session.js";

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

function menu(results, page, chunkIndex = 0) {
  const header = "🔎 Hitomi.la — search results (Page " + page + ")\n\n";
  const footer = "\n\nReply with a gallery number to download it.\nThis selection expires in 20 minutes.";
  const chunks = [];
  let chunk = [];
  let count = 0;
  let caption = header;
  for (const item of results) {
    const line = (count + 1) + ". " + item.title + "\n";
    if (chunk.length && (caption + line + footer + "\n" + (count + 2) + ". More results").length > 1024) {
      chunks.push(chunk);
      chunk = [];
      caption = header;
    }
    chunk.push(item);
    count++;
    caption += count + ". " + item.title + "\n";
  }
  if (chunk.length) chunks.push(chunk);
  const offset = chunks.slice(0, chunkIndex).reduce((n, part) => n + part.length, 0);
  const current = chunks[chunkIndex] || [];
  const lines = current.map((item, i) => (offset + i + 1) + ". " + item.title);
  const nextNumber = offset + current.length + 1;
  const action = chunkIndex < chunks.length - 1 ? "More results" : "Next page";
  return { caption: (header + lines.join("\n") + footer + "\n" + nextNumber + ". " + action).slice(0, 1024), chunks };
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
    const { args, reply, sock, chat, senderJid, sender, plugins, config } = context;

    const key = keyFor(chat, senderJid, sender);
    const input = args.join(" ").trim();
    const replyKey = sessionKey(context, key);
    const current = pending.get(replyKey);

    if (args[0]?.toLowerCase() === "reply") {
      if (!current || Date.now() - current.createdAt > TTL) {
        pending.delete(replyKey);
        return reply("⌛ That Hitomi search selection expired. Search again.");
      }
      const answer = args.slice(1).join(" ").trim().toLowerCase();
      const chunkIndex = current.chunkIndex || 0;
      const currentChunk = current.chunks?.[chunkIndex] || current.results;
      const offset = (current.chunks || []).slice(0, chunkIndex).reduce((n, part) => n + part.length, 0);
      const moreNumber = offset + currentChunk.length + 1;
      if (answer === String(moreNumber) && chunkIndex < (current.chunks?.length || 1) - 1) {
        const nextChunk = chunkIndex + 1;
        const listing = menu(current.results, current.page, nextChunk);
        if (context.msg?.key) await deleteMessage(sock, chat, context.msg.key);
        try {
          await sock.sendMessage(chat, { image: current.screenshot, caption: listing.caption, edit: current.promptKey });
          pending.set(replyKey, { ...current, chunkIndex: nextChunk, createdAt: Date.now() });
        } catch (error) {
          await reply("❌ Couldn't update the Hitomi results message. " + String(error.message || "").slice(0, 250));
        }
        return;
      }
      if (answer === "next" || answer === String(moreNumber)) {
        const nextPage = current.page + 1;
        if (active.has(key)) return reply("⏳ Your next Hitomi page is already loading.");
        active.add(key);
        const workDir = await mkdtemp(path.join(config.tempDir, "hitomi-search-"));
        try {
          const screenshotPath = path.join(workDir, "hitomi-results.png");
          const data = await runSearch(current.query, nextPage, screenshotPath);
          if (!data.results?.length) return reply(noResultsMessage(data, "❌ No more Hitomi results were found."));
          const listing = menu(data.results, nextPage, 0);
          const screenshot = await readFile(data.screenshot || screenshotPath);
          const image = await sock.sendMessage(chat, {
            image: screenshot,
            caption: listing.caption
          });
          await deleteMessage(sock, chat, current.promptKey);
          await deleteMessage(sock, chat, current.imageKey);
          pending.delete(replyKey);
          storeSession(pending, key, image?.key, {
            ...current,
            page: nextPage,
            results: data.results,
            chunks: listing.chunks,
            chunkIndex: 0,
            screenshot,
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
      if (context.msg?.key) await deleteMessage(sock, chat, context.msg.key);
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
      const screenshotPath = path.join(workDir, "hitomi-results.png");
      const data = await runSearch(input, 1, screenshotPath);
      if (!data.results?.length) {
        const message = noResultsMessage(data, "❌ No matching Hitomi galleries found.");
        if (status?.key) await sock.sendMessage(chat, { text: message, edit: status.key });
        else await reply(message);
        return;
      }
      const listing = menu(data.results, 1, 0);
      const screenshot = await readFile(data.screenshot || screenshotPath);
      const image = await sock.sendMessage(chat, {
        image: screenshot,
        caption: listing.caption
      });
      await deleteMessage(sock, chat, status?.key);
      storeSession(pending, key, image?.key, {
        query: input,
        page: 1,
        results: data.results,
        chunks: listing.chunks,
        chunkIndex: 0,
        screenshot,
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
