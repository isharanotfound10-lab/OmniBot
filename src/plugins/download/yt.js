import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sessionKey, storeSession } from "../../core/reply-session.js";

const execFileAsync = promisify(execFile);
const scriptPath = fileURLToPath(new URL("../../../scripts/youtube_downloader.py", import.meta.url));
const PENDING_TTL = 15 * 60 * 1000;
const SPLIT_THRESHOLD = 1_800_000_000;
const PART_TARGET = 1_000_000_000;
const pending = new Map();
const active = new Set();

function extractUrl(input) {
  const markdown = input.match(/\]\((https?:\/\/[^)\s]+)\)/i);
  const plain = input.match(/https?:\/\/[^\s<>\]]+/i);
  return (markdown?.[1] || plain?.[0] || "").replace(/[),.]+$/, "");
}

function runDownloader(args, onProgress) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [scriptPath, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let buffer = "";
    child.stdout.on("data", chunk => {
      const value = chunk.toString();
      stdout += value;
      buffer += value;
      const lines = buffer.split(/[\r\n]+/);
      buffer = lines.pop() || "";
      for (const line of lines) {
        const progress = line.match(/^PROGRESS\|(\d+)\|(\d+)$/);
        if (progress) {
          const downloaded = Number(progress[1]);
          const total = Number(progress[2]);
          if (total > 0) onProgress?.({ downloaded, total, percent: downloaded * 100 / total });
        }
      }
    });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", code => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error((stderr || stdout || "yt-dlp exited with code " + code).trim().slice(-1800)));
    });
  });
}

async function editStatus(sock, chat, key, text) {
  if (key) await sock.sendMessage(chat, { text, edit: key });
}

function qualityMenu(data) {
  const lines = data.options.map((option, index) =>
    String(index + 1) + ". " + option.label + " — " + option.size
  );
  return [
    "🎬 YouTube — choose a quality",
    "",
    ...lines,
    "",
    "Reply with the quality number.",
    "This selection expires in 15 minutes."
  ].join("\n");
}

async function splitLargeVideo(filePath, workDir) {
  const info = await stat(filePath);
  if (info.size <= SPLIT_THRESHOLD) return [filePath];

  const probe = await execFileAsync("ffprobe", [
    "-v", "error", "-show_entries", "format=duration",
    "-of", "default=noprint_wrappers=1:nokey=1", filePath
  ], { maxBuffer: 1024 * 1024 });
  const duration = Number(probe.stdout.trim());
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error("Could not read the video duration to split this large file safely.");
  }

  // Aim below 1 GB to leave room for keyframe-boundary variation.
  const segmentSeconds = Math.max(30, duration * PART_TARGET / info.size * 0.92);
  const pattern = path.join(workDir, "youtube-part-%03d.mp4");
  await execFileAsync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y",
    "-i", filePath, "-map", "0", "-c", "copy",
    "-f", "segment", "-segment_format", "mp4",
    "-segment_time", String(segmentSeconds),
    "-reset_timestamps", "1", "-avoid_negative_ts", "make_zero",
    pattern
  ], { maxBuffer: 4 * 1024 * 1024 });

  const entries = await readdir(workDir);
  const parts = entries
    .filter(name => /^youtube-part-\d+\.mp4$/i.test(name))
    .sort()
    .map(name => path.join(workDir, name));
  if (parts.length < 2) throw new Error("FFmpeg could not split the video into multiple parts.");
  for (const part of parts) {
    const partInfo = await stat(part);
    if (!partInfo.size || partInfo.size > SPLIT_THRESHOLD) {
      throw new Error("A generated video part is still too large for WhatsApp.");
    }
  }
  await rm(filePath, { force: true });
  return parts;
}

function mimeType(filePath) {
  const extension = path.extname(filePath).toLowerCase();
  if (extension === ".webm") return "video/webm";
  if (extension === ".mkv") return "video/x-matroska";
  return "video/mp4";
}

export default {
  name: "yt",
  aliases: ["youtube"],
  category: "download",
  description: "Download a YouTube video URL and send it in WhatsApp",

  async execute({ args, reply, sock, chat, msg, config, senderJid, sender }) {
    const input = args.join(" ").trim().replace(/^reply\s+/i, "").trim();
    const key = chat + ":" + (senderJid || sender);
    const replyKey = sessionKey({ msg }, key);
    const existing = pending.get(replyKey);
    const url = extractUrl(input);

    if (url) {
      let parsed;
      try { parsed = new URL(url); } catch {
        return reply("ℹ️ Usage: .yt https://www.youtube.com/watch?v=VIDEO_ID");
      }
      const host = parsed.hostname.toLowerCase();
      if (!(host === "youtu.be" || host === "youtube.com" || host.endsWith(".youtube.com"))) {
        return reply("❌ Please send a YouTube video link.");
      }
      if (active.has(key)) return reply("⏳ You already have a YouTube download running.");
      try {
        const status = await reply("🔎 YouTube — checking available qualities…");
        const result = await runDownloader([url, "--list"]);
        let data;
        try { data = JSON.parse(result.stdout.trim()); }
        catch { throw new Error("YouTube returned an invalid quality list."); }
        if (!Array.isArray(data.options) || !data.options.length) {
          throw new Error("No downloadable video qualities were found.");
        }
        storeSession(pending, key, status?.key, {
          url, options: data.options, title: data.title || "YouTube video",
          promptKey: status?.key, createdAt: Date.now()
        });
        await editStatus(sock, chat, status?.key, qualityMenu(data));
        return status;
      } catch (error) {
        return reply("❌ Could not read YouTube download options.\n" +
          String(error.message || "Unknown error").slice(0, 900));
      }
    }

    if (existing && Date.now() - existing.createdAt <= PENDING_TTL) {
      if (!/^\d+$/.test(input)) {
        return reply("❌ Reply to the YouTube quality menu with its number.");
      }
      const selected = existing.options[Number(input) - 1];
      if (!selected) return reply("❌ That quality number is not available in this menu.");
      pending.delete(replyKey);
      return this.download({ state: existing, selected, key, reply, sock, chat, msg, config });
    }

    if (existing) pending.delete(replyKey);
    return reply("ℹ️ Send a YouTube link first: .yt <link>");
  },

  async download({ state, selected, key, reply, sock, chat, msg, config }) {
    if (active.has(key)) return reply("⏳ You already have a YouTube download running.");
    active.add(key);
    const workDir = await mkdtemp(path.join(config.tempDir, "youtube-"));
    let lastPercent = -1;
    let lastEditAt = 0;
    try {
      await editStatus(sock, chat, state.promptKey,
        "📥 YouTube — downloading " + selected.label + "…\nProgress: starting");
      const result = await runDownloader([
        state.url, "--height", String(selected.height), "-o", workDir
      ], async progress => {
        const now = Date.now();
        if (progress.percent < lastPercent + 3 && now - lastEditAt < 5000) return;
        lastPercent = progress.percent;
        lastEditAt = now;
        try {
          await editStatus(sock, chat, state.promptKey,
            "📥 YouTube — downloading " + selected.label + "…\n" +
            progress.percent.toFixed(1) + "% complete");
        } catch {}
      });

      const savedLine = result.stdout.split(/[\r\n]+/).find(line => line.startsWith("SAVED|"));
      if (!savedLine) throw new Error("yt-dlp finished but did not report the downloaded file.");
      const filePath = path.resolve(savedLine.slice(6).trim());
      if (!filePath.startsWith(path.resolve(workDir) + path.sep)) {
        throw new Error("Downloader returned a file outside its temporary directory.");
      }
      const info = await stat(filePath);
      if (!info.size) throw new Error("The downloaded video is empty.");

      if (info.size > SPLIT_THRESHOLD) {
        await editStatus(sock, chat, state.promptKey, "🧩 YouTube — preparing large video parts…");
      }
      const parts = await splitLargeVideo(filePath, workDir);
      for (let index = 0; index < parts.length; index += 1) {
        const part = parts[index];
        const totalParts = parts.length;
        await editStatus(sock, chat, state.promptKey,
          totalParts > 1
            ? "📤 YouTube — sending part " + (index + 1) + "/" + totalParts + "…"
            : "📤 YouTube — uploading your video to WhatsApp…");
        const caption = totalParts > 1
          ? "✅ YouTube · " + selected.label + " · Part " + (index + 1) + "/" + totalParts
          : "✅ YouTube · " + selected.label;
        const sent = await sock.sendMessage(chat, {
          document: { url: part },
          mimetype: mimeType(part),
          fileName: path.basename(part),
          caption
        }, { quoted: msg });
        if (!sent?.key?.id) {
          throw new Error("WhatsApp did not confirm upload of part " + (index + 1) + "/" + totalParts + ".");
        }
      }

      await editStatus(sock, chat, state.promptKey,
        parts.length > 1
          ? "✅ YouTube download complete!\nSent " + parts.length + " parts at " + selected.label + "."
          : "✅ YouTube video sent successfully!\nQuality: " + selected.label);
    } catch (error) {
      const detail = String(error.message || "Unknown error").trim().split("\n").slice(-4).join("\n");
      try {
        await editStatus(sock, chat, state.promptKey, "❌ YouTube download/upload failed.\n" + detail.slice(0, 900));
      } catch {
        await reply("❌ YouTube download/upload failed.\n" + detail.slice(0, 900));
      }
    } finally {
      await rm(workDir, { recursive: true, force: true });
      active.delete(key);
    }
  }
};
