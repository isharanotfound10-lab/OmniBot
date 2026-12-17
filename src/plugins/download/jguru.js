import { spawn } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(new URL("../../../scripts/jav_guru_downloader.py", import.meta.url));
const MAX_VIDEO_BYTES = 2_000_000_000;

function extractUrl(input) {
  const markdown = input.match(/\]\((https?:\/\/[^)\s]+)\)/i);
  const plain = input.match(/https?:\/\/[^\s<>\]]+/i);
  return (markdown?.[1] || plain?.[0] || "").replace(/[),.]+$/, "");
}

function runDownloader(url, outputDir, onStatus) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [scriptPath, url, outputDir], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    let buffer = "";
    child.stdout.on("data", chunk => {
      const value = chunk.toString();
      stdout += value;
      buffer += value;
      const lines = buffer.split(/[\r\n]+/);
      buffer = lines.pop() || "";
      for (const line of lines) {
        if (line.startsWith("STATUS:")) onStatus?.(line.slice(7));
        if (line.startsWith("ERROR:")) stderr += line.slice(6) + "\n";
      }
    });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", code => {
      if (code === 0) resolve(stdout);
      else reject(new Error((stderr || stdout || `Downloader exited with code ${code}`).trim().slice(-1200)));
    });
  });
}

async function editStatus(sock, chat, key, text) {
  if (key) {
    try { await sock.sendMessage(chat, { text, edit: key }); }
    catch {}
  }
}

export default {
  name: "jguru",
  aliases: [],
  category: "download",
  description: "Download a JAV.GURU video using its second stream provider",
  async execute({ args, reply, sock, chat, config }) {
    const url = extractUrl(args.join(" ").trim());
    if (!url) return reply("ℹ️ Usage: .jguru https://jav.guru/123456/video-title/");
    let parsed;
    try { parsed = new URL(url); }
    catch { return reply("❌ Please provide a valid JAV.GURU video-page URL."); }
    if (parsed.protocol !== "https:" || !["jav.guru", "www.jav.guru"].includes(parsed.hostname)) {
      return reply("❌ Only HTTPS JAV.GURU video-page links are supported.");
    }

    const workDir = await mkdtemp(path.join(config.tempDir, "jav-guru-"));
    const status = await reply("🎬 JAV.GURU — opening the video page…");
    try {
      const downloaderOutput = await runDownloader(url, workDir, async message => {
        await editStatus(sock, chat, status?.key, "🎬 JAV.GURU — " + message);
      });
      const savedMatch = /(?:^|\\n)Saved:(.+?)(?:\\r?\\n|$)/.exec(downloaderOutput);
      const fileName = savedMatch ? path.basename(savedMatch[1].trim()) : "jav-guru-video.mp4";
      const filePath = path.join(workDir, fileName);
      const info = await stat(filePath);
      if (!info.size || info.size > MAX_VIDEO_BYTES) {
        throw new Error("The video is empty or exceeds WhatsApp's 2 GB document limit.");
      }

      await editStatus(sock, chat, status?.key, "📤 JAV.GURU — download complete. Uploading to WhatsApp…");
      const sent = await sock.sendMessage(chat, {
        document: { url: filePath },
        mimetype: "video/mp4",
        fileName,
        caption: "✅ JAV.GURU video"
      });
      if (!sent?.key?.id) throw new Error("WhatsApp did not confirm the video upload.");
      await editStatus(sock, chat, status?.key, "✅ JAV.GURU video sent successfully.");
    } catch (error) {
      await editStatus(sock, chat, status?.key,
        "❌ JAV.GURU download failed.\n" + String(error.message || error).slice(0, 850));
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }
};
