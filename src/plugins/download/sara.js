import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { sessionKey, storeSession } from "../../core/reply-session.js";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(new URL("../../../scripts/sra_downloader.py", import.meta.url));
const searchPath = fileURLToPath(new URL("../../../scripts/sra_search.py", import.meta.url));
const pending = new Map();
const TTL = 20 * 60 * 1000;
const keyFor = ctx => ctx.chat + ":" + (ctx.senderJid || ctx.sender || ctx.chat);
function runSearch(query, screenshot, pageNumber = 1) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [searchPath, query, screenshot, String(pageNumber)], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", chunk => out += chunk.toString());
    child.stderr.on("data", chunk => err += chunk.toString());
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) return reject(new Error((err || out || "SaradaHentai search failed").trim().slice(-900)));
      try { resolve(JSON.parse(out)); } catch { reject(new Error("SaradaHentai search returned invalid JSON.")); }
    });
  });
}
function searchMenu(data, pageNumber = 1) {
  const offset = (pageNumber - 1) * 15;
  const menu = ["🔎 SaradaHentai — search results (page " + pageNumber + ")", "", ...data.results.map((r, i) => (offset + i + 1) + ". " + r.title), "", "Reply with a result number to download it.", pageNumber === 1 ? "Reply 16 for the next page." : "Choose a number from 16–30.", "Selection stays active for 20 minutes."].join("\n");
  if (menu.length > 64000) throw new Error("Search results exceed WhatsApp message limit.");
  return menu;
}
const extractUrl = input => (input.match(/https?:\/\/[^\s<>]+/i)?.[0] || "").replace(/[),.]+$/, "");
const active = new Set();
const MAX_UPLOAD_BYTES = 2_000_000_000;

export default {
  name: "sara",
  aliases: [],
  category: "download",
  description: "Download a SaradaHentai animation, comic, or picture gallery",
  async execute(ctx) {
    const { args, reply, sock, chat, msg, config } = ctx;
    const input = args.join(" ").trim();
    const fallback = keyFor(ctx);
    const replyKey = sessionKey(ctx, fallback);
    const current = pending.get(replyKey);

    if (args[0]?.toLowerCase() === "reply") {
      if (!current || Date.now() - current.createdAt > TTL) {
        pending.delete(replyKey);
        return reply("⌛ SaradaHentai search expired after 20 minutes. Search again.");
      }
      const answer = args.slice(1).join(" ").trim().toLowerCase();
      if (answer === "next" || answer === "next page" || (answer === "16" && current.page === 1)) {
        if (current.page >= 2) return reply("❌ There are no more configured SaradaHentai result pages.");
        const dir = await mkdtemp(path.join(config.tempDir, "sra-search-page-"));
        let status;
        try {
          status = await reply("🔎 Loading SaradaHentai page 2…");
          const screenshotPath = path.join(dir, "sarada-results-page-2.png");
          const data = await runSearch(current.query, screenshotPath, 2);
          if (!data.results?.length) {
            if (status?.key) await sock.sendMessage(chat, { text: "❌ No results on the next page.", edit: status.key });
            return;
          }
          const screenshot = await readFile(data.screenshot || screenshotPath);
          await sock.sendMessage(chat, { image: screenshot, caption: "🔎 SaradaHentai — search page 2" });
          const prompt = await sock.sendMessage(chat, { text: searchMenu(data, 2) });
          if (status?.key) { try { await sock.sendMessage(chat, { delete: status.key }); } catch {} }
          storeSession(pending, fallback, prompt?.key, { query: current.query, results: data.results, page: 2, createdAt: Date.now() });
          current.createdAt = Date.now();
        } catch (error) {
          const message = "❌ Could not load SaradaHentai page 2.\n" + String(error.message || error).slice(0, 700);
          if (status?.key) await sock.sendMessage(chat, { text: message, edit: status.key });
          else await reply(message);
        } finally { await rm(dir, { recursive: true, force: true }); }
        return;
      }
      if (!/^\d+$/.test(answer)) return reply("❌ Reply with a result number.");
      const number = Number(answer);
      const index = number - ((current.page - 1) * 15) - 1;
      if (index < 0 || index >= current.results.length) return reply("❌ Choose a result number shown in the quoted SaradaHentai menu.");
      current.createdAt = Date.now();
      pending.set(replyKey, current);
      return this.execute({ ...ctx, args: [current.results[index].url] });
    }

        const url = extractUrl(input);
    if (!url) {
      if (!input) return reply("ℹ️ Usage: .sara <search words> or .sara <SaradaHentai URL>");
      if (active.has(chat)) return reply("⏳ A SaradaHentai task is already running.");
      active.add(chat);
      const dir = await mkdtemp(path.join(config.tempDir, "sra-search-"));
      let status;
      try {
        status = await reply("🔎 Searching SaradaHentai for: " + input);
        const screenshotPath = path.join(dir, "sarada-results.png");
        const data = await runSearch(input, screenshotPath, 1);
        if (!data.results?.length) {
          if (status?.key) await sock.sendMessage(chat, { text: "❌ No SaradaHentai results found.", edit: status.key });
          return;
        }
        const screenshot = await readFile(data.screenshot || screenshotPath);
        await sock.sendMessage(chat, { image: screenshot, caption: "🔎 SaradaHentai — search screenshot" });
        const prompt = await sock.sendMessage(chat, { text: searchMenu(data, 1) });
        if (status?.key) { try { await sock.sendMessage(chat, { delete: status.key }); } catch {} }
        storeSession(pending, fallback, prompt?.key, { query: input, results: data.results, page: 1, promptKey: prompt?.key, createdAt: Date.now() });
      } catch (error) {
        const message = "❌ SaradaHentai search failed.\n" + String(error.message || error).slice(0, 700);
        if (status?.key) await sock.sendMessage(chat, { text: message, edit: status.key });
        else await reply(message);
      } finally {
        await rm(dir, { recursive: true, force: true });
        active.delete(chat);
      }
      return;
    }
    if (!url) return reply("ℹ️ Usage: .sara https://saradahentai.com/…");

    let parsed;
    try { parsed = new URL(url); } catch { return reply("❌ Please provide a valid SaradaHentai URL."); }
    if (parsed.protocol !== "https:" || !["saradahentai.com", "www.saradahentai.com"].includes(parsed.hostname) || parsed.pathname === "/") {
      return reply("❌ Only HTTPS SaradaHentai content-page URLs are supported.");
    }

    if (active.has(chat)) return reply("⏳ A SaradaHentai download is already running in this chat.");
    active.add(chat);
    const workDir = await mkdtemp(path.join(config.tempDir, "sra-"));

    try {
      const output = await new Promise((resolve, reject) => {
        const child = spawn("python3", [scriptPath, url, workDir], { stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "", stderr = "", pending = "";
        child.stdout.on("data", chunk => {
          stdout += chunk.toString();
          pending += chunk.toString();
          const lines = pending.split("\n");
          pending = lines.pop() || "";
          for (const raw of lines) {
            const line = raw.trim();
          }
        });
        child.stderr.on("data", chunk => { stderr += chunk.toString(); });
        child.on("error", reject);
        child.on("close", code => {
          if (code === 0) resolve(stdout);
          else reject(new Error((stderr || stdout || "SaradaHentai downloader failed").trim().slice(-1000)));
        });
      });

      const pictureUrl = output.split(/\r?\n/).find(line => line.startsWith("PICTURE_URL:"))?.slice(12).trim();
      if (pictureUrl) {
        const picture = new URL(pictureUrl);
        if (picture.protocol !== "https:" || picture.hostname !== "cdn.saradahentai.com" || !/\.(jpe?g|png|webp|gif)$/i.test(picture.pathname)) {
          throw new Error("Downloader returned an invalid picture URL.");
        }
        const sent = await sock.sendMessage(chat, {
          image: { url: pictureUrl },
          caption: "✅ SaradaHentai picture"
        }, { quoted: msg });
        if (!sent?.key?.id) throw new Error("WhatsApp did not confirm the picture upload.");
        return;
      }

      const directUrl = output.split(/\r?\n/).find(line => line.startsWith("DIRECT_URL:"))?.slice(11).trim();
      if (directUrl) {
        const direct = new URL(directUrl);
        if (direct.protocol !== "https:" || direct.hostname !== "cdn.saradahentai.com" || !direct.pathname.toLowerCase().endsWith(".mp4")) {
          throw new Error("Downloader returned an invalid direct MP4 URL.");
        }
        await sock.sendMessage(chat, { text: ".dn " + directUrl });
        return;
      }
      const videoPath = output.split(/\r?\n/).find(line => line.startsWith("RESULT:"))?.slice(7).trim();
      const zipPath = output.split(/\r?\n/).find(line => line.startsWith("ZIP:"))?.slice(4).trim();
      const resultPath = videoPath || zipPath;
      if (!resultPath) throw new Error("Downloader completed without returning an MP4 or ZIP.");

      const resolved = path.resolve(resultPath);
      if (!resolved.startsWith(path.resolve(workDir) + path.sep)) throw new Error("Invalid downloader output path.");
      const info = await stat(resolved);
      if (!info.size || info.size > MAX_UPLOAD_BYTES) {
        throw new Error("The downloaded file is empty or exceeds WhatsApp's 2 GB document limit.");
      }

      const isVideo = Boolean(videoPath);
      const filename = path.basename(resolved);
      const sent = await sock.sendMessage(chat, {
        document: { url: resolved },
        mimetype: isVideo ? "video/mp4" : "application/zip",
        fileName: filename,
        caption: isVideo ? "✅ SaradaHentai animation" : "✅ SaradaHentai gallery"
      }, { quoted: msg });
      if (!sent?.key?.id) throw new Error("WhatsApp did not confirm the upload.");

    } catch (error) {
      const message = String(error.message || error);
      console.error("[sara] " + message);
      try { await reply("❌ SaradaHentai download failed.\\n" + message.slice(0, 900)); } catch {}
    } finally {
      await rm(workDir, { recursive: true, force: true });
      active.delete(chat);
    }
  }
};
