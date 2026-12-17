import { spawn } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sessionKey, storeSession } from "../../core/reply-session.js";

const scriptPath = fileURLToPath(new URL("../../../scripts/rule34video_downloader.py", import.meta.url));
const MAX_VIDEO_BYTES = 2_000_000_000;
const pending = new Map();
const PENDING_TTL = 15 * 60 * 1000;

function extractUrl(input) {
  const markdown = input.match(/\]\((https?:\/\/[^)\s]+)\)/i);
  const plain = input.match(/https?:\/\/[^\s<>\]]+/i);
  return (markdown?.[1] || plain?.[0] || "").replace(/[),.]+$/, "");
}

function parseOptions(stdout) {
  return stdout.split(/\r?\n/).map(line => {
    const match = line.match(/^\s*(\d{3,4}p)\s+(.+?)\s{2,}(.+?)\s*$/i);
    if (!match) return null;
    return { quality: match[1].toLowerCase(), size: match[2].trim(), label: match[3].trim() };
  }).filter(Boolean);
}

function formatOptions(options) {
  return options.map((item, index) => `${index + 1}. ${item.label} — ${item.size}`).join("\n");
}

function runDownloader(args, onProgress) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [scriptPath, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let progressBuffer = "";
    child.stdout.on("data", chunk => {
      const value = chunk.toString();
      stdout += value;
      progressBuffer += value;
      const updates = progressBuffer.split(/[\r\n]+/);
      progressBuffer = updates.pop() || "";
      for (const line of updates) {
        const match = line.match(/Downloaded\s+([\d.]+)\s*\/\s*([\d.]+)\s*MB\s*\(([\d.]+)%\)/i);
        if (match) onProgress?.({ downloaded: Number(match[1]), total: Number(match[2]), percent: Number(match[3]) });
      }
    });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", code => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error((stderr || stdout || `Downloader exited with code ${code}`).trim()));
    });
  });
}

async function editStatus(sock, chat, key, text) {
  if (!key) return;
  await sock.sendMessage(chat, { text, edit: key });
}

export default {
  name: "r34dl",
  aliases: [],
  category: "download",
  description: "Download a selected Rule34Video video quality",
  async getOptions(url) {
    const parsed = new URL(url);
    if (!["rule34video.com", "www.rule34video.com"].includes(parsed.hostname) ||
        !/^\\/(?:video|videos)\\/\\d+/.test(parsed.pathname)) {
      throw new Error("Only Rule34Video video-page links are supported.");
    }
    const { stdout } = await runDownloader([url, "--list"]);
    const options = parseOptions(stdout);
    if (!options.length) throw new Error("The downloader returned no quality options.");
    return options;
  },

  async execute({ args, reply, sock, chat, config, isOwner, senderJid, sender, msg, thumbnail }) {
    const rawInput = args.join(" ").trim();
    // The shared reply router prefixes numbered menu replies with "reply".
    const input = rawInput.replace(/^reply\s+/i, "").trim();
    const url = extractUrl(input);
    const key = `${chat}:${senderJid || sender}`;
    const replyKey = sessionKey({ msg }, key);
    const existing = pending.get(replyKey);

    if (url) {
      let parsed;
      try { parsed = new URL(url); } catch {
        return reply("ℹ️ Usage: .r34dl https://rule34video.com/video/1234567/video-name/");
      }
      if (!["rule34video.com", "www.rule34video.com"].includes(parsed.hostname) ||
          !/^\/(?:video|videos)\/\d+/.test(parsed.pathname)) {
        return reply("❌ Only Rule34Video video-page links are supported.");
      }
      try {
        const { stdout } = await runDownloader([url, "--list"]);
        const options = parseOptions(stdout);
        if (!options.length) throw new Error("The downloader returned no quality options.");
        const qualityMenu = "🎞️ Rule34Video — choose a quality:\n\n" + formatOptions(options) +
          "\n\nReply only with the number (1, 2, 3 or 4). This selection expires in 15 minutes.";
        let prompt;
        if (thumbnail && /^https?:\\/\\//i.test(thumbnail)) {
          try { prompt = await sock.sendMessage(chat, { image: { url: thumbnail }, caption: qualityMenu }); }
          catch { prompt = await reply(qualityMenu); }
        } else {
          prompt = await reply(qualityMenu);
        }
        storeSession(pending, key, prompt?.key, { url, options, promptKey: prompt?.key, createdAt: Date.now() });
        return prompt;
      } catch (error) {
        return reply("❌ Could not load Rule34Video download options.\n" + String(error.message).slice(0, 800));
      }
    }

    if (existing && Date.now() - existing.createdAt <= PENDING_TTL) {
      const selection = input.trim();
      if (!/^[1-4]$/.test(selection)) {
        return reply("❌ Reply to the Rule34Video quality menu with only 1, 2, 3 or 4.");
      }
      const selected = existing.options[Number(selection) - 1];
      if (!selected) return reply("❌ That quality number is not available in this menu.");
      pending.delete(replyKey);
      return this.download({
        url: existing.url, selected, promptKey: existing.promptKey,
        reply, sock, chat, config
      });
    }

    if (existing) pending.delete(replyKey);
    return reply("ℹ️ Send a Rule34Video video link first.");
  },

  async download({ url, selected, promptKey, reply, sock, chat, config }) {
    const workDir = await mkdtemp(path.join(config.tempDir, "r34-"));
    let lastPercent = -1;
    let lastEditAt = 0;
    try {
      await editStatus(sock, chat, promptKey,
        `📥 Rule34Video — downloading ${selected.label} (${selected.size})…\nProgress: starting`);
      const { stdout } = await runDownloader([
        url, "--quality", selected.quality, "-o", workDir
      ], async progress => {
        const now = Date.now();
        if (progress.percent >= lastPercent + 5 || now - lastEditAt >= 5000) {
          lastPercent = progress.percent;
          lastEditAt = now;
          try {
            await editStatus(sock, chat, promptKey,
              `📥 Rule34Video — downloading ${selected.label} (${selected.size})…\n` +
              `${progress.percent.toFixed(1)}% · ${progress.downloaded.toFixed(1)} / ${progress.total.toFixed(1)} MB`);
          } catch {}
        }
      });

      const savedMatch = stdout.match(/^Saved:\s*(.+)\s*$/m);
      if (!savedMatch) throw new Error("Downloader finished but did not report the saved MP4 path.");
      const filePath = path.resolve(savedMatch[1].trim());
      if (!filePath.startsWith(path.resolve(workDir) + path.sep)) {
        throw new Error("Downloader returned a file outside its temporary directory.");
      }

      const info = await stat(filePath);
      if (!info.size || info.size > MAX_VIDEO_BYTES) {
        throw new Error("The video is empty or exceeds WhatsApp document size limits.");
      }

      await editStatus(sock, chat, promptKey,
        `📤 Download complete. Uploading ${selected.label} to WhatsApp…\nFile size: ${(info.size / (1024 * 1024)).toFixed(1)} MB`);

      // Pass a local file URL to Baileys instead of loading a potentially
      // very large MP4 into RAM as a single Buffer.
      const sent = await sock.sendMessage(chat, {
        document: { url: filePath },
        mimetype: "video/mp4",
        fileName: path.basename(filePath),
        caption: `✅ Rule34Video · ${selected.label} · ${(info.size / (1024 * 1024)).toFixed(1)} MB`
      });

      if (!sent?.key?.id) {
        throw new Error("WhatsApp did not return a message ID for the MP4 upload.");
      }

      await editStatus(sock, chat, promptKey,
        `✅ Rule34Video file sent to WhatsApp!\nQuality: ${selected.label}\nFile size: ${(info.size / (1024 * 1024)).toFixed(1)} MB`);
    } catch (error) {
      const detail = String(error.message || "Unknown error").trim().split("\n").slice(-3).join("\n");
      try {
        await editStatus(sock, chat, promptKey, "❌ Rule34Video download/upload failed.\n" + detail.slice(0, 700));
      } catch {
        await reply("❌ Rule34Video download/upload failed.\n" + detail.slice(0, 700));
      }
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }
};
