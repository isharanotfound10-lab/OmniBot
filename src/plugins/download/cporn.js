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
    "🎬 Choose a video quality",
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
  if (active.has(key)) return reply("⏳ Your video task is already running.");
  active.add(key);
  const workDir = await mkdtemp(path.join(config.tempDir, "grabnwatch-"));
  let status;
  try {
    status = await reply("🔎 Preparing the selected video…");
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
    const message = "❌ Video processing failed.\n" + String(error.message || error).slice(0, 800);
    if (status?.key) await sock.sendMessage(chat, { text: message, edit: status.key });
    else await reply(message);
  } finally {
    active.delete(key);
  }
}

function formatBytes(value) {
  if (!Number.isFinite(value) || value < 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let amount = value, unit = 0;
  while (amount >= 1024 && unit < units.length - 1) { amount /= 1024; unit++; }
  return amount.toFixed(unit === 0 ? 0 : 1) + " " + units[unit];
}

function expectedBytes(label) {
  const match = String(label || "").match(/([\\d.]+)\\s*(KB|MB|GB|TB)/i);
  if (!match) return 0;
  const power = { KB: 1, MB: 2, GB: 3, TB: 4 }[match[2].toUpperCase()];
  return Number(match[1]) * (1024 ** power);
}

async function downloadQuality(ctx, current, index) {
  const { reply, sock, chat, msg } = ctx;
  const quality = current.qualities[index];
  const workDir = current.workDir;
  const outputPath = path.join(workDir, "video-" + quality.label.replace(/[^a-z0-9]+/gi, "-") + ".mp4");
  const source = new URL(current.videoUrl);
  const rawHeaders = quality.headers || `Referer: ${current.videoUrl}\\r\\nOrigin: ${source.origin}\\r\\n`;
  const headers = rawHeaders.split(/\\r?\\n/).map(line => line.trim()).filter(line => line.includes(":"));
  const status = await reply("📥 Download starting…");
  let previousBytes = 0;
  let previousAt = Date.now();
  let updating = false;
  const total = expectedBytes(quality.size);
  const progress = setInterval(async () => {
    if (updating || !status?.key) return;
    updating = true;
    try {
      const currentSize = await stat(outputPath).then(info => info.size).catch(() => 0);
      const now = Date.now();
      const speed = Math.max(0, currentSize - previousBytes) / Math.max(0.001, (now - previousAt) / 1000);
      previousBytes = currentSize;
      previousAt = now;
      const percent = total ? ` · ${Math.min(100, currentSize / total * 100).toFixed(1)}%` : "";
      await sock.sendMessage(chat, {
        text: `📥 Downloading ${quality.label}\\n${formatBytes(currentSize)} downloaded${total ? " / " + formatBytes(total) : ""}${percent}\\nSpeed: ${formatBytes(speed)}/s`,
        edit: status.key
      });
    } catch {} finally { updating = false; }
  }, 5000);
  try {
    const ariaArgs = [
      "--allow-overwrite=true", "--auto-file-renaming=false",
      "--file-allocation=none", "--continue=false",
      "--max-connection-per-server=16", "--split=16",
      "--min-split-size=1M", "--summary-interval=1",
      "--console-log-level=warn", "--download-result=hide",
      "--dir=" + workDir, "--out=" + path.basename(outputPath)
    ];
    for (const header of headers) ariaArgs.push("--header=" + header);
    await runProcess("aria2c", [...ariaArgs, quality.direct_url]);
    const info = await stat(outputPath);
    if (!info.size) throw new Error("The downloader produced an empty file.");
    await sock.sendMessage(chat, {
      document: { url: outputPath },
      mimetype: "video/mp4",
      fileName: path.basename(outputPath),
      caption: `✅ ${current.title || "Video"} · ${quality.label}`
    }, { quoted: msg });
    if (status?.key) await sock.sendMessage(chat, { text: "✅ Download complete and sent.", edit: status.key });
  } catch (error) {
    const message = "❌ Video download failed.\\n" + String(error.message || error).slice(0, 800);
    if (status?.key) await sock.sendMessage(chat, { text: message, edit: status.key });
    else await reply(message);
  } finally {
    clearInterval(progress);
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
        return reply("⌛ Selection expired. Search again.");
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
