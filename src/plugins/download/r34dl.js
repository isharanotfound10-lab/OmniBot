import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readdir, rm, stat, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const scriptPath = fileURLToPath(new URL("../../../scripts/rule34video_downloader.py", import.meta.url));
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
const pending = new Map();
const PENDING_TTL = 15 * 60 * 1000;

function extractUrl(input) {
  const markdown = input.match(/\]\((https?:\/\/[^)\s]+)\)/i);
  const plain = input.match(/https?:\/\/[^\s<>\]]+/i);
  return (markdown?.[1] || plain?.[0] || "").replace(/[),.]+$/, "");
}

function formatOptions(options) {
  return options.map((item, index) =>
    `${index + 1}. ${item.label}${item.size ? ` — ${item.size}` : ""}`
  ).join("\n");
}

export default {
  name: "r34dl",
  aliases: [],
  category: "download",
  description: "Download a selected Rule34Video video quality",
  async execute({ args, reply, sock, chat, msg, config, isOwner, senderJid, sender }) {
    if (!isOwner) return reply("🔒 This download command is owner-only while being tested.");
    const input = args.join(" ").trim();
    const url = extractUrl(input);
    const key = `${chat}:${senderJid || sender}`;
    const existing = pending.get(key);

    if (url) {
      let parsed;
      try { parsed = new URL(url); } catch {
        return reply("ℹ️ Usage: .r34dl https://rule34video.com/video/1234567/video-name/");
      }
      if (!["rule34video.com", "www.rule34video.com"].includes(parsed.hostname) ||
          !/^\/video\/\d+\//.test(parsed.pathname)) {
        return reply("❌ Only Rule34Video video-page links are supported.");
      }

      const quality = input.slice(input.indexOf(url) + url.length).trim();
      try {
        if (quality) {
          return await this.download({ url, quality, key, reply, sock, chat, msg, config });
        }
        const { stdout } = await execFileAsync("python3", [scriptPath, url, "--list"], {
          timeout: 60 * 1000, maxBuffer: 2 * 1024 * 1024
        });
        const data = JSON.parse(stdout);
        if (!Array.isArray(data.options) || !data.options.length) throw new Error("No download qualities were returned.");
        pending.set(key, { url, options: data.options, createdAt: Date.now() });
        return reply("🎞️ Rule34Video — choose a quality:\n\n" + formatOptions(data.options) +
          "\n\nReply with the number or quality (for example: .r34dl 1080p). This selection expires in 15 minutes.");
      } catch (error) {
        const detail = String(error.stderr || error.message || "Unknown error").trim().split("\n").slice(-3).join("\n");
        return reply("❌ Could not load Rule34Video download options.\n" + detail.slice(0, 800));
      }
    }

    if (existing && Date.now() - existing.createdAt <= PENDING_TTL) {
      const selection = input.toLowerCase().replace(/^\.r34dl\s*/i, "").trim();
      const index = /^\d+$/.test(selection) ? Number(selection) - 1 : -1;
      const selected = index >= 0 ? existing.options[index] :
        existing.options.find(item => item.quality.toLowerCase() === selection || item.label.toLowerCase() === selection);
      if (!selected) {
        return reply("❌ I couldn't match that quality. Reply with one of the listed numbers or quality labels.");
      }
      pending.delete(key);
      return this.download({ url: existing.url, quality: selected.quality, key, reply, sock, chat, msg, config });
    }

    if (existing) pending.delete(key);
    return reply("ℹ️ Send a Rule34Video video link first. Example: .r34dl https://rule34video.com/video/1234567/video-name/");
  },

  async download({ url, quality, reply, sock, chat, msg, config }) {
    const workDir = await mkdtemp(path.join(config.tempDir, "r34-"));
    try {
      await reply("📥 Fetching the selected Rule34Video quality. I'll send the MP4 when it's ready.");
      const { stdout } = await execFileAsync("python3", [
        scriptPath, url, "--quality", quality, "-o", workDir
      ], { timeout: 15 * 60 * 1000, maxBuffer: 2 * 1024 * 1024 });
      const result = JSON.parse(stdout);
      const info = await stat(result.file);
      const maxBytes = Number(config.maxDownloadMb || 100) * 1024 * 1024;
      if (!info.size || info.size > Math.min(maxBytes, MAX_VIDEO_BYTES)) {
        throw new Error("The video is empty or exceeds the configured 100 MB test limit.");
      }
      const buffer = await readFile(result.file);
      await sock.sendMessage(chat, {
        document: buffer,
        mimetype: "video/mp4",
        fileName: result.filename,
        caption: `✅ Rule34Video download ready — ${result.label}${result.size ? ` (${result.size})` : ""}.`
      }, { quoted: msg });
      await reply(`📦 Download completed.\nQuality: ${result.label}\nFile size: ${(info.size / (1024 * 1024)).toFixed(1)} MB`);
    } catch (error) {
      const detail = String(error.stderr || error.message || "Unknown error").trim().split("\n").slice(-3).join("\n");
      await reply("❌ Rule34Video download failed.\n" + detail.slice(0, 900));
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }
};
