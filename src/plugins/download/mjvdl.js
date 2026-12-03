import { spawn } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(new URL("../../../scripts/missav_downloader.py", import.meta.url));
const MAX_VIDEO_BYTES = 500 * 1024 * 1024;
const PENDING_TTL = 20 * 60 * 1000;
const pending = new Map();
const active = new Set();

function extractUrl(input) {
  const markdown = input.match(/\]\((https?:\/\/[^)\s]+)\)/i);
  const plain = input.match(/https?:\/\/[^\s<>\]]+/i);
  return (markdown?.[1] || plain?.[0] || "").replace(/[),.]+$/, "");
}

function runPython(args, onProgress) {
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
        const match = line.match(/^Progress:\s*([\d.]+)/i);
        if (match) onProgress?.(Number(match[1]));
      }
    });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", code => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error((stderr || stdout || "Downloader exited with code " + code).trim()));
    });
  });
}

async function editStatus(sock, chat, key, text) {
  if (key) await sock.sendMessage(chat, { text, edit: key });
}

function qualityMenu(title, qualities) {
  return [
    "🎞️ MissAV — choose a quality",
    "",
    ...qualities.map((quality, index) => (index + 1) + ". " + quality),
    "",
    "Reply with the quality number.",
    "This selection expires in 20 minutes."
  ].join("\n");
}

function selectionKey(chat, senderJid, sender) {
  return chat + ":" + (senderJid || sender);
}

export default {
  name: "mjvdl",
  aliases: [],
  category: "download",
  description: "Download an available MissAV video stream and send it to WhatsApp",

  async execute({ args, reply, sock, chat, msg, config, isOwner, senderJid, sender }) {
    if (!isOwner) return reply("🔒 This download command is owner-only while being tested.");
    const input = args.join(" ").trim();
    const key = selectionKey(chat, senderJid, sender);
    const existing = pending.get(key);

    if (args[0]?.toLowerCase() === "reply") {
      if (!existing || Date.now() - existing.createdAt > PENDING_TTL) {
        pending.delete(key);
        return reply("⌛ That MissAV selection expired. Send the video link again.");
      }
      const answer = args.slice(1).join(" ").trim();
      const choice = /^\d+$/.test(answer) ? Number(answer) - 1 : -1;
      const quality = choice >= 0 ? existing.qualities[choice] : answer.toLowerCase();
      if (!existing.qualities.includes(quality)) {
        return reply("❌ Invalid choice. Reply with a number from 1 to " + existing.qualities.length + ".");
      }
      pending.delete(key);
      return this.download({ ...existing, quality, key, reply, sock, chat, msg, config });
    }

    const url = extractUrl(input);
    let parsed;
    try { parsed = new URL(url); } catch {
      return reply("ℹ️ Usage: .mjvdl https://missav.ws/en/video-code");
    }
    if (!["missav.ws", "www.missav.ws", "missav.live", "missav.ai",
      "missav123.com", "missav.fans", "missav.media"].includes(parsed.hostname) ||
      parsed.protocol !== "https:") {
      return reply("❌ Only supported MissAV HTTPS video-page links are accepted.");
    }
    if (active.has(key)) return reply("⏳ A MissAV download is already running for you.");
    active.add(key);
    pending.delete(key);
    try {
      const status = await reply("🔎 MissAV — checking the playback qualities…");
      const { stdout } = await runPython([url, "--inspect"]);
      const data = JSON.parse(stdout.trim());
      if (!Array.isArray(data.qualities) || !data.qualities.length) {
        throw new Error("No downloadable qualities were exposed by this page.");
      }
      pending.set(key, {
        url,
        title: data.title || "MissAV video",
        qualities: data.qualities,
        promptKey: status?.key,
        createdAt: Date.now()
      });
      await editStatus(sock, chat, status?.key, qualityMenu(data.title, data.qualities));
    } catch (error) {
      await reply("❌ Could not inspect this MissAV page.\n" +
        String(error.message || "Unknown error").slice(0, 700));
    } finally {
      active.delete(key);
    }
  },

  async download({ url, title, quality, promptKey, key, reply, sock, chat, msg, config }) {
    if (active.has(key)) return reply("⏳ A MissAV download is already running for you.");
    active.add(key);
    const workDir = await mkdtemp(path.join(config.tempDir, "missav-"));
    try {
      await editStatus(sock, chat, promptKey, "📥 MissAV — downloading " + quality + "…\nProgress: 0%");
      const { stdout } = await runPython([url, "--quality", quality, "-o", workDir], async percent => {
        try {
          await editStatus(sock, chat, promptKey,
            "📥 MissAV — downloading " + quality + "…\nProgress: " + percent.toFixed(1) + "%");
        } catch {}
      });
      const saved = stdout.match(/^Saved:\s*(.+)\s*$/m);
      if (!saved) throw new Error("Downloader did not report the saved video path.");
      const filePath = path.resolve(saved[1].trim());
      if (!filePath.startsWith(path.resolve(workDir) + path.sep)) {
        throw new Error("Downloader returned a file outside its temporary folder.");
      }
      const info = await stat(filePath);
      const limit = Math.min(Number(config.maxDownloadMb || 100) * 1024 * 1024, MAX_VIDEO_BYTES);
      if (!info.size || info.size > limit) {
        throw new Error("Video is empty or exceeds the configured WhatsApp upload limit.");
      }
      await editStatus(sock, chat, promptKey, "📤 MissAV — uploading " + quality + "…");
      const sent = await sock.sendMessage(chat, {
        document: { url: filePath },
        mimetype: "video/mp4",
        fileName: path.basename(filePath),
        caption: "✅ MissAV · " + quality
      }, { quoted: msg });
      if (!sent?.key?.id) throw new Error("WhatsApp did not confirm the video upload.");
      await editStatus(sock, chat, promptKey, "✅ MissAV download complete!\nQuality: " + quality);
    } catch (error) {
      await editStatus(sock, chat, promptKey,
        "❌ MissAV download/upload failed.\n" + String(error.message || "Unknown error").slice(0, 700));
    } finally {
      await rm(workDir, { recursive: true, force: true });
      active.delete(key);
    }
  }
};
