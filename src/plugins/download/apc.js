import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(new URL("../../../scripts/allporncomic_search.py", import.meta.url));
const pending = new Map();
const active = new Set();
const TTL = 20 * 60 * 1000;

function runSearch(query, page, screenshotPath, searchUrl = "") {
  return new Promise((resolve, reject) => {
    const args = [scriptPath, query, "--page", String(page), "--screenshot", screenshotPath];
    if (searchUrl) args.push("--search-url", searchUrl);
    const child = spawn("python3", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk.toString(); });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) return reject(new Error((stderr || "AllPornComic search failed").trim()));
      try { resolve(JSON.parse(stdout)); }
      catch { reject(new Error("AllPornComic search returned invalid data.")); }
    });
  });
}

function extractUrl(input) {
  const cleaned = input.replace(/\\/g, "");
  const markdown = cleaned.match(/\]\((https?:\/\/[^)\s]+)\)/i);
  const plain = cleaned.match(/https?:\/\/[^\s<>\]]+/i);
  return (markdown?.[1] || plain?.[0] || "").replace(/[),.]+$/, "");
}

function keyFor(chat, senderJid, sender) { return chat + ":" + (senderJid || sender); }

function menu(results, page) {
  const lines = results.map((item, i) => {
    const meta = [item.rating ? "⭐ " + item.rating : "", item.updated].filter(Boolean).join(" · ");
    const tags = item.tags?.length ? "\n   " + item.tags.slice(0, 3).join(" • ") : "";
    return (i + 1) + ". " + item.title + (meta ? "\n   " + meta : "") + tags;
  });
  return ["🔎 AllPornComic — search results (Page " + page + ")", "", ...lines, "",
    "Reply with a comic number to download it.",
    "Reply NEXT for the next page.",
    "This selection expires in 20 minutes."].join("\n");
}

function noResultsMessage(data, fallback) {
  const d = data?.diagnostic;
  if (!d) return fallback;
  const detail = [d.title, d.final_url, d.body].filter(Boolean).join("\n").slice(0, 450);
  return fallback + (detail ? "\n\nPage diagnostic:\n" + detail : "");
}

async function deleteMessage(sock, chat, key) {
  if (key) try { await sock.sendMessage(chat, { delete: key }); } catch {}
}

export default {
  name: "apc",
  aliases: [],
  category: "download",
  description: "Search AllPornComic or download a comic link",
  async execute(context) {
    const { args, reply, sock, chat, senderJid, sender, isOwner, plugins, config } = context;
    if (!isOwner) return reply("🔒 This command is owner-only while being tested.");
    const key = keyFor(chat, senderJid, sender);
    const input = args.join(" ").trim();
    const current = pending.get(key);

    if (args[0]?.toLowerCase() === "reply") {
      if (!current || Date.now() - current.createdAt > TTL) {
        pending.delete(key);
        return reply("⌛ That AllPornComic selection expired. Search again.");
      }
      const answer = args.slice(1).join(" ").trim();
      if (/^next$/i.test(answer)) {
        if (active.has(key)) return reply("⏳ Your next AllPornComic page is already loading.");
        active.add(key);
        const workDir = await mkdtemp(path.join(config.tempDir, "apc-search-"));
        try {
          const nextPage = current.page + 1;
          const screenshotPath = path.join(workDir, "allporncomic-results.png");
          const data = await runSearch(current.query, nextPage, screenshotPath, current.searchUrl);
          if (data.redirected_to_previous_page || data.actual_page < nextPage)
            return reply("📄 Page " + current.page + " is the last AllPornComic results page.");
          if (!data.results?.length)
            return reply(noResultsMessage(data, "❌ No more AllPornComic results were found."));
          const screenshot = await readFile(data.screenshot || screenshotPath);
          const image = await sock.sendMessage(chat, { image:screenshot,
            caption:"🔎 AllPornComic — search results (Page " + data.actual_page + ")" });
          const prompt = await reply(menu(data.results, data.actual_page));
          await deleteMessage(sock, chat, current.imageKey);
          await deleteMessage(sock, chat, current.promptKey);
          pending.set(key, {...current, page:data.actual_page, results:data.results,
            searchUrl:data.search_url || current.searchUrl, imageKey:image?.key,
            promptKey:prompt?.key, createdAt:Date.now()});
        } catch (error) {
          await reply("❌ Could not load the next AllPornComic page.\n" +
            String(error.message || "Unknown error").slice(0, 600));
        } finally {
          await rm(workDir, {recursive:true, force:true});
          active.delete(key);
        }
        return;
      }
      if (!/^\d+$/.test(answer)) return reply("❌ Reply with a comic number or NEXT.");
      const index = Number(answer) - 1;
      if (index < 0 || index >= current.results.length)
        return reply("❌ Choose a comic from 1 to " + current.results.length + ", or reply NEXT.");
      if (context.msg?.key) await deleteMessage(sock, chat, context.msg.key);
      const downloader = plugins?.find(p => p.name === "apcdl");
      if (!downloader) return reply("❌ The existing AllPornComic downloader is not loaded.");
      return downloader.execute({...context, args:[current.results[index].url], command:"apcdl"});
    }

    const directUrl = extractUrl(input);
    if (directUrl) {
      const downloader = plugins?.find(p => p.name === "apcdl");
      if (!downloader) return reply("❌ The existing AllPornComic downloader is not loaded.");
      return downloader.execute({...context, args:[directUrl], command:"apcdl"});
    }
    if (!input) return reply("ℹ️ Usage: .apc <search words> or .apc <AllPornComic comic link>");
    if (active.has(key)) return reply("⏳ An AllPornComic search is already running for you.");

    active.add(key);
    const workDir = await mkdtemp(path.join(config.tempDir, "apc-search-"));
    try {
      const status = await reply("🔎 Searching AllPornComic for: " + input);
      const screenshotPath = path.join(workDir, "allporncomic-results.png");
      const data = await runSearch(input, 1, screenshotPath);
      if (!data.results?.length) {
        const message = noResultsMessage(data, "❌ No matching AllPornComic comics found.");
        if (status?.key) await sock.sendMessage(chat, {text:message, edit:status.key});
        else await reply(message);
        return;
      }
      const screenshot = await readFile(data.screenshot || screenshotPath);
      const image = await sock.sendMessage(chat, {image:screenshot,
        caption:"🔎 AllPornComic — search results (Page 1)"});
      const prompt = await reply(menu(data.results, data.actual_page));
      await deleteMessage(sock, chat, status?.key);
      pending.set(key, {key, query:input, page:data.actual_page, results:data.results,
        searchUrl:data.search_url, imageKey:image?.key, promptKey:prompt?.key,
        createdAt:Date.now()});
    } catch (error) {
      await reply("❌ AllPornComic search failed.\n" +
        String(error.message || "Unknown error").slice(0, 650));
    } finally {
      await rm(workDir, {recursive:true, force:true});
      active.delete(key);
    }
  }
};
