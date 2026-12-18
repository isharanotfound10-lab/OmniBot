import { spawn } from "node:child_process";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sessionKey, storeSession } from "../../core/reply-session.js";

const execFileAsync = promisify(execFile);
const scriptPath = fileURLToPath(new URL("../../../scripts/javleak_downloader.py", import.meta.url));
const SPLIT_LIMIT = 1_900_000_000;
const PART_TARGET = 1_000_000_000;
const pending = new Map();
const active = new Set();
const TTL = 20 * 60 * 1000;

function extractUrl(input) {
  const markdown = input.match(/\]\((https?:\/\/[^)\s]+)\)/i);
  const plain = input.match(/https?:\/\/[^\s<>\]]+/i);
  return (markdown?.[1] || plain?.[0] || "").replace(/[),.]+$/, "");
}

function run(url, outputDir, quality, onStatus) {
  return new Promise((resolve, reject) => {
    const args = [scriptPath, url, outputDir];
    if (quality === null) args.push("--list");
    else args.push("--quality", quality);
    const child = spawn("python3", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", buffer = "";
    child.stdout.on("data", chunk => {
      const value = chunk.toString();
      stdout += value;
      buffer += value;
      const lines = buffer.split(/[\r\n]+/);
      buffer = lines.pop() || "";
      for (const line of lines) {
        if (line.startsWith("STATUS:")) onStatus?.(line.slice(7));
        if (line.startsWith("OPTIONS:")) {
          try { onStatus?.({ options: JSON.parse(line.slice(8)) }); } catch {}
        }
      }
    });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", code => {
      if (code === 0) resolve(stdout);
      else reject(new Error((stderr || stdout || "Downloader exited with code " + code).trim().slice(-1200)));
    });
  });
}

async function splitVideo(file, dir, onStatus) {
  const info = await stat(file);
  if (info.size <= SPLIT_LIMIT) return [file];
  onStatus("Video exceeds 1.9 GB. Splitting into approximately 1 GB parts…");
  const { stdout } = await execFileAsync("ffprobe", [
    "-v", "error", "-show_entries", "format=duration",
    "-of", "default=noprint_wrappers=1:nokey=1", file
  ]);
  const duration = Number.parseFloat(stdout.trim());
  if (!Number.isFinite(duration) || duration <= 0) throw new Error("Could not determine video duration for splitting.");
  const segmentTime = Math.max(1, duration * PART_TARGET / info.size);
  const pattern = path.join(dir, "video-part-%03d.mp4");
  await execFileAsync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y", "-i", file,
    "-map", "0", "-c", "copy", "-f", "segment", "-segment_time", String(segmentTime),
    "-reset_timestamps", "1", "-segment_format", "mp4", pattern
  ], { maxBuffer: 10 * 1024 * 1024 });
  const names = (await readdir(dir)).filter(n => /^video-part-\d{3}\.mp4$/i.test(n)).sort();
  if (names.length < 2) throw new Error("FFmpeg could not split the large video into playable MP4 parts.");
  const parts = names.map(n => path.join(dir, n));
  for (const part of parts) {
    const size = (await stat(part)).size;
    if (!size || size > SPLIT_LIMIT) throw new Error("A split part exceeded WhatsApp's 1.9 GB upload limit.");
  }
  return parts;
}

function menu(data) {
  const lines = [
    "🎬 JavLeak — choose a quality",
    "",
    ...data.options.map((o, i) => (i + 1) + ". " + (o.label || o.quality) + " · " + (o.size || "size not shown")),
    "",
    "Reply with a number to download that quality.",
    "Selection expires in 20 minutes."
  ];
  return lines.join("\n");
}

function keyFor(c) {
  return c.chat + ":" + (c.senderJid || c.sender);
}

async function edit(sock, chat, key, text) {
  if (!key) return;
  try { await sock.sendMessage(chat, { text, edit: key }); } catch {}
}

export default {
  name: "jleak",
  aliases: [],
  category: "download",
  description: "Download a JavLeak video with selectable quality",
  async execute(context) {
    const { args, reply, sock, chat, config } = context;
    const input = args.join(" ").trim();
    const fallbackKey = keyFor(context);
    const stateKey = sessionKey(context, fallbackKey);
    const current = pending.get(stateKey);

    if (args[0]?.toLowerCase() === "reply") {
      if (!current || Date.now() - current.createdAt > TTL) {
        pending.delete(stateKey);
        return reply("⌛ That JavLeak quality selection expired. Send the video URL again.");
      }
      const answer = args.slice(1).join(" ").trim();
      if (!/^\d+$/.test(answer)) return reply("❌ Reply with one of the quality numbers.");
      const index = Number(answer) - 1;
      if (index < 0 || index >= current.options.length) return reply("❌ Choose a quality from 1 to " + current.options.length + ".");
      if (active.has(fallbackKey)) return reply("⏳ A JavLeak download is already running for you.");
      active.add(fallbackKey);
      const workDir = await mkdtemp(path.join(config.tempDir, "javleak-"));
      const status = await reply("🎬 JavLeak — preparing " + current.options[index].quality + "…");
      try {
        const output = await run(current.url, workDir, current.options[index].quality, async message => {
          if (typeof message === "string") await edit(sock, chat, status?.key, "🎬 JavLeak — " + message);
        });
        const saved = /(?:^|\n)Saved:(.+?)(?:\r?\n|$)/.exec(output);
        if (!saved) throw new Error("Downloader completed without reporting the saved video path.");
        const filePath = saved[1].trim();
        const fileName = path.basename(filePath);
        const info = await stat(filePath);
        if (!info.size) throw new Error("Downloaded video is empty.");
        const parts = await splitVideo(filePath, workDir, message => edit(sock, chat, status?.key, "🎬 JavLeak — " + message));
        for (let i = 0; i < parts.length; i++) {
          const partName = parts.length === 1 ? fileName : path.parse(fileName).name + ".part" + String(i + 1).padStart(2, "0") + ".mp4";
          await edit(sock, chat, status?.key, parts.length === 1
            ? "📤 JavLeak — uploading video to WhatsApp…"
            : "📤 JavLeak — uploading part " + (i + 1) + "/" + parts.length + "…");
          const sent = await sock.sendMessage(chat, {
            document: { url: parts[i] }, mimetype: "video/mp4", fileName: partName,
            caption: parts.length === 1 ? "✅ JavLeak video" : "✅ JavLeak video — Part " + (i + 1) + "/" + parts.length
          });
          if (!sent?.key?.id) throw new Error("WhatsApp did not confirm upload of part " + (i + 1) + ".");
        }
        await edit(sock, chat, status?.key, parts.length === 1
          ? "✅ JavLeak video sent successfully."
          : "✅ JavLeak — all " + parts.length + " parts sent successfully.");
      } catch (error) {
        await edit(sock, chat, status?.key, "❌ JavLeak download failed.\n" + String(error.message || error).slice(0, 850));
      } finally {
        await rm(workDir, { recursive: true, force: true });
        active.delete(fallbackKey);
        pending.delete(stateKey);
      }
      return;
    }

    const url = extractUrl(input);
    let parsed;
    try { parsed = new URL(url); } catch {
      return reply("ℹ️ Usage: .jleak <https://javleak.com/video-link>");
    }
    if (parsed.protocol !== "https:" || !(parsed.hostname === "javleak.com" || parsed.hostname.endsWith(".javleak.com"))) {
      return reply("❌ Only HTTPS JavLeak video-page URLs are supported.");
    }
    if (active.has(fallbackKey)) return reply("⏳ A JavLeak quality lookup or download is already running for you.");
    active.add(fallbackKey);
    const workDir = await mkdtemp(path.join(config.tempDir, "javleak-options-"));
    const status = await reply("🎬 JavLeak — opening the video page and checking available qualities…");
    try {
      let optionData = null;
      await run(url, workDir, null, async message => {
        if (typeof message === "string") await edit(sock, chat, status?.key, "🎬 JavLeak — " + message);
        else if (message?.options) optionData = message.options;
      });
      if (!optionData?.options?.length) throw new Error("No selectable video qualities were found.");
      const prompt = await reply(menu(optionData));
      storeSession(pending, fallbackKey, prompt?.key, {
        url, options: optionData.options, createdAt: Date.now()
      });
      await edit(sock, chat, status?.key, "✅ JavLeak qualities found. Reply to the quality menu with a number.");
    } catch (error) {
      await edit(sock, chat, status?.key, "❌ JavLeak could not read the video page.\n" + String(error.message || error).slice(0, 850));
    } finally {
      await rm(workDir, { recursive: true, force: true });
      active.delete(fallbackKey);
    }
  }
};
