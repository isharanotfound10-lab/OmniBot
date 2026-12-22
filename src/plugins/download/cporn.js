import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sessionKey, storeSession } from "../../core/reply-session.js";

const searchScript = fileURLToPath(new URL("../../../scripts/cporn_search.py", import.meta.url));
const grabScript = fileURLToPath(new URL("../../../scripts/grabnwatch_engine.py", import.meta.url));
const pending = new Map();
const active = new Set();
const TTL = 20 * 60 * 1000;
const fallbackKey = ctx => ctx.chat + ":" + (ctx.senderJid || ctx.sender || ctx.chat);

function runProcess(command, args, onData) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk.toString(); });
    child.stderr.on("data", chunk => {
      const value = chunk.toString();
      stderr = (stderr + value).slice(-3500);
      onData?.(value);
    });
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
  return (input.match(/https?:\/\/[^\s< >\]]+/i)?.[0] || "").replace(/[),.]+$/, "");
}

function menu(data) {
  return [
    "🔎 CPORN — search results",
    "",
    ...data.results.map((item, index) => (index + 1) + ". " + item.title + (item.duration ? " [" + item.duration + "]" : "")),
    "",
    "Reply to this message with a result number to choose a video.",
    "Selection expires after 20 minutes."
  ].join("\n");
}

function qualityMenu(qualities) {
  return [
    "🎬 GRABNWATCH — choose a quality",
    "",
    ...qualities.map((item, index) => `${index + 1}. ${item.label}${item.size ? " · " + item.size : ""}`),
    "",
    "Reply with a quality number. Selection expires after 20 minutes."
  ].join("\n");
}

async function search(query, screenshot) {
  const output = await runProcess("python3", [searchScript, query, screenshot]);
  try { return JSON.parse(output); }
  catch { throw new Error("CPORN search returned invalid JSON."); }
}

async function beginGrab(ctx, videoUrl, title) {
  const { reply, sock, chat, config } = ctx;
  const key = fallbackKey(ctx);
  if (active.has(key)) return reply("⏳ A CPORN/GrabnWatch task is already running for you.");
  active.add(key);
  const workDir = await mkdtemp(path.join(config.tempDir, "grabnwatch-"));
  let status;
  try {
    status = await reply("🌐 GrabnWatch — submitting the video URL through the page DOM…");
    const output = await runProcess("python3", [grabScript, videoUrl]);
    const data = JSON.parse(output);
    const qualities = (data.qualities || []).filter(item => item.label && item.direct_url);
    if (!qualities.length) throw new Error("GrabnWatch did not expose usable FFmpeg links. The manual links may be ad-gated or unavailable.");
    const prompt = await sock.sendMessage(chat, { text: qualityMenu(qualities) });
    storeSession(pending, key, prompt?.key, {
      stage: "quality", title, videoUrl, qualities, workDir,
      createdAt: Date.now()
    });
    if (status?.key) await removeMessage(sock, chat, status.key);
  } catch (error) {
    await rm(workDir, { recursive: true, force: true });
    const message = "❌ GrabnWatch failed.\n" + String(error.message || error).slice(0, 800);
    if (status?.key) await sock.sendMessage(chat, { text: message, edit: status.key });
    else await reply(message);
  } finally {
    active.delete(key);
  }
}

async function downloadQuality(ctx, current, index) {
  const { reply, sock, chat, msg } = ctx;
  const quality = current.qualities[index];
  const workDir = current.workDir;
  const outputPath = path.join(workDir, "grabnwatch-" + quality.label.replace(/[^a-z0-9]+/gi, "-") + ".mp4");
  const source = new URL(current.videoUrl);
  const headers = quality.headers || `Referer: ${current.videoUrl}\\r\\nOrigin: ${source.origin}\\r\\n`;
  const status = await reply("📥 GrabnWatch — downloading " + quality.label + (quality.size ? " (" + quality.size + ")" : "") + " with FFmpeg…");
  try {
    await runProcess("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y",
      "-headers", headers,
      "-i", quality.direct_url,
      "-c", "copy",
      outputPath
    ], value => {
      // Keep FFmpeg stderr available for diagnostics; progress is intentionally not spammed.
      void value;
    });
    const info = await stat(outputPath);
    if (!info.size) throw new Error("FFmpeg produced an empty file.");
    await sock.sendMessage(chat, {
      document: { url: outputPath },
      mimetype: "video/mp4",
      fileName: path.basename(outputPath),
      caption: `✅ ${current.title || "GrabnWatch video"} · ${quality.label}`
    }, { quoted: msg });
    if (status?.key) await sock.sendMessage(chat, { text: "✅ GrabnWatch download sent.", edit: status.key });
  } catch (error) {
    const message = "❌ GrabnWatch FFmpeg download failed.\n" + String(error.message || error).slice(0, 800);
    if (status?.key) await sock.sendMessage(chat, { text: message, edit: status.key });
    else await reply(message);
  } finally {
    pending.delete(sessionKey(ctx, fallbackKey(ctx)));
    await rm(workDir, { recursive: true, force: true });
  }
}

export default {
  name: "cporn",
  aliases: [],
  category: "download",
  description: "Search CartoonPorn and download selected videos through the reusable GrabnWatch engine",
  async execute(ctx) {
    const { args, reply, sock, chat, msg, config } = ctx;
    const input = args.join(" ").trim();
    const stateKey = sessionKey(ctx, fallbackKey(ctx));
    const current = pending.get(stateKey);

    if (args[0]?.toLowerCase() === "reply") {
      if (!current || Date.now() - current.createdAt > TTL) {
        if (current?.workDir) await rm(current.workDir, { recursive: true, force: true });
        pending.delete(stateKey);
        return reply("⌛ CPORN/GrabnWatch selection expired. Search again.");
      }
      const answer = args.slice(1).join(" ").trim();
      if (!/^\d+$/.test(answer)) return reply("❌ Reply with a number from the menu.");
      const index = Number(answer) - 1;
      if (index < 0 || index >= (current.stage === "quality" ? current.qualities.length : current.results.length)) {
        return reply("❌ Choose a valid number from the menu.");
      }
      if (current.stage === "quality") return downloadQuality(ctx, current, index);
      const selected = current.results[index];
      pending.delete(stateKey);
      await removeMessage(sock, chat, msg?.key);
      return beginGrab(ctx, selected.url, selected.title);
    }

    const url = extractUrl(input);
    if (url) {
      let parsed;
      try { parsed = new URL(url); } catch { return reply("❌ Please provide a valid CartoonPorn video URL."); }
      if (parsed.protocol !== "https:" || !["www.cartoonporn.com", "cartoonporn.com"].includes(parsed.hostname) || parsed.pathname === "/") {
        return reply("❌ Only HTTPS CartoonPorn video-page URLs are supported.");
      }
      return beginGrab(ctx, url, "CartoonPorn video");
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
      storeSession(pending, key, prompt?.key, { stage: "search", query: input, results: data.results, createdAt: Date.now() });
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
