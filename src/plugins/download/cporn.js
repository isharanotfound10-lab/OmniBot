import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { sessionKey, storeSession } from "../../core/reply-session.js";

const searchScript = fileURLToPath(new URL("../../../scripts/cporn_search.py", import.meta.url));
const extractScript = fileURLToPath(new URL("../../../scripts/cporn_extract.py", import.meta.url));
const downloadScript = fileURLToPath(new URL("../../../scripts/direct_file_downloader.py", import.meta.url));
const pending = new Map();
const active = new Set();
const TTL = 20 * 60 * 1000;
const fallbackKey = ctx => ctx.chat + ":" + (ctx.senderJid || ctx.sender || ctx.chat);
const ALLOWED_HOSTS = ["www.cartoonporn.com", "cartoonporn.com"];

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
    "Reply to this message with a result number to download the video.",
    "Selection expires after 20 minutes."
  ].join("\n");
}

async function search(query, screenshot) {
  const output = await runProcess("python3", [searchScript, query, screenshot]);
  try { return JSON.parse(output); }
  catch { throw new Error("CPORN search returned invalid JSON."); }
}

async function extractDirectUrl(videoPageUrl, screenshotPath) {
  const output = await runProcess("python3", [extractScript, videoPageUrl, "--failure-screenshot", screenshotPath]);
  const match = output.match(/^DIRECT_URL:(https?:\/\/\S+)\s*$/m);
  if (!match) throw new Error("CPORN player did not return a direct video URL.");
  const directUrl = match[1];
  const parsed = new URL(directUrl);
  if (parsed.protocol !== "https:" || !ALLOWED_HOSTS.includes(parsed.hostname) ||
      !parsed.pathname.toLowerCase().includes("/get_file/")) {
    throw new Error("CPORN returned an unexpected video host or URL.");
  }
  return directUrl;
}

async function sendFailureScreenshot(sock, chat, screenshotPath) {
  try {
    const screenshot = await readFile(screenshotPath);
    if (screenshot.length) await sock.sendMessage(chat, {
      image: screenshot,
      caption: "📸 CPORN — last browser view before extraction failed."
    });
  } catch {}
}

function safeVideoFilename(title) {
  const safe = String(title || "cartoonporn-video")
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 140);
  return (safe || "cartoonporn-video") + ".mp4";
}

async function downloadVideo(directUrl, videoPageUrl, workDir, title) {
  const output = await runProcess("python3", [
    downloadScript, directUrl, "-o", workDir, "--connections", "32", "--referer", videoPageUrl
  ]);
  const line = output.split(/\r?\n/).find(value => value.startsWith("RESULT:"));
  if (!line) throw new Error("Direct video downloader did not return a saved file.");
  const result = JSON.parse(line.slice(7));
  const info = await stat(result.path);
  if (!info.isFile() || info.size <= 0 || info.size !== result.size) {
    throw new Error("Downloaded video is empty or incomplete.");
  }
  if (!path.extname(result.filename || "")) result.filename = safeVideoFilename(title);
  return result;
}

export default {
  name: "cporn",
  aliases: [],
  category: "download",
  description: "Search CartoonPorn videos and download the selected video",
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
      const key = fallbackKey(ctx);
      if (active.has(key)) return reply("⏳ A CPORN download is already running for you.");
      active.add(key);
      const workDir = await mkdtemp(path.join(config?.tempDir || tmpdir(), "cporn-download-"));
      let status;
      try {
        status = await reply("🎬 CPORN — opening selected video and activating its player…");
        const failureScreenshot = path.join(workDir, "cporn-last-seen.png");
        const directUrl = await extractDirectUrl(selected.url, failureScreenshot);
        if (status?.key) await sock.sendMessage(chat, {
          text: "🔗 Direct video stream found. Downloading…",
          edit: status.key
        });

        const result = await downloadVideo(directUrl, selected.url, workDir, selected.title);
        const info = await stat(result.path);
        const sent = await sock.sendMessage(chat, {
          document: { url: result.path },
          mimetype: result.mimetype || "video/mp4",
          fileName: result.filename || (selected.title + ".mp4"),
          caption: "🎬 " + selected.title
        }, { quoted: msg });

        if (!sent?.key?.id) throw new Error("WhatsApp did not confirm the video document upload.");
        if (status?.key) await sock.sendMessage(chat, {
          text: "✅ CPORN video downloaded and sent as a document (" +
            (info.size / (1024 * 1024)).toFixed(1) + " MB).",
          edit: status.key
        });
      } catch (error) {
        const detail = String(error.message || error).trim().split("\n").slice(-3).join("\n");
        if (status?.key) await sock.sendMessage(chat, {
          text: "❌ CPORN download failed.\n" + detail.slice(0, 850),
          edit: status.key
        });
        else await reply("❌ CPORN download failed.\n" + detail.slice(0, 850));
        await sendFailureScreenshot(sock, chat, path.join(workDir, "cporn-last-seen.png"));
      } finally {
        await rm(workDir, { recursive: true, force: true });
        active.delete(key);
      }
      return;
    }

    const url = extractUrl(input);
    if (url) {
      let parsed;
      try { parsed = new URL(url); } catch { return reply("❌ Please provide a valid CartoonPorn video URL."); }
      if (parsed.protocol !== "https:" || !ALLOWED_HOSTS.includes(parsed.hostname) || parsed.pathname === "/") {
        return reply("❌ Only HTTPS CartoonPorn video-page URLs are supported.");
      }
      const key = fallbackKey(ctx);
      if (active.has(key)) return reply("⏳ A CPORN download is already running for you.");
      active.add(key);
      const workDir = await mkdtemp(path.join(config?.tempDir || tmpdir(), "cporn-download-"));
      let status;
      try {
        status = await reply("🎬 CPORN — opening video and activating its player…");
        const failureScreenshot = path.join(workDir, "cporn-last-seen.png");
        const directUrl = await extractDirectUrl(url, failureScreenshot);
        if (status?.key) await sock.sendMessage(chat, { text: "🔗 Direct video stream found. Downloading…", edit: status.key });
        const result = await downloadVideo(directUrl, url, workDir, "cartoonporn-video");
        const sent = await sock.sendMessage(chat, {
          document: { url: result.path },
          mimetype: result.mimetype || "video/mp4",
          fileName: result.filename || "cartoonporn-video.mp4",
          caption: "🎬 CPORN video"
        }, { quoted: msg });
        if (!sent?.key?.id) throw new Error("WhatsApp did not confirm the video document upload.");
        if (status?.key) await sock.sendMessage(chat, { text: "✅ CPORN video downloaded and sent as a document.", edit: status.key });
      } catch (error) {
        const detail = String(error.message || error).trim().split("\n").slice(-3).join("\n");
        if (status?.key) await sock.sendMessage(chat, { text: "❌ CPORN download failed.\n" + detail.slice(0, 850), edit: status.key });
        else await reply("❌ CPORN download failed.\n" + detail.slice(0, 850));
        await sendFailureScreenshot(sock, chat, path.join(workDir, "cporn-last-seen.png"));
      } finally {
        await rm(workDir, { recursive: true, force: true });
        active.delete(key);
      }
      return;
    }

    if (!input) return reply("ℹ️ Usage: .cporn <search words> or .cporn <CartoonPorn video URL>");
    const key = fallbackKey(ctx);
    if (active.has(key)) return reply("⏳ A CPORN search or download is already running for you.");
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
