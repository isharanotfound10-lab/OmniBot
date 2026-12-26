import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(new URL("../../../scripts/hitomi_downloader.py", import.meta.url));
const MAX_ARCHIVE_BYTES = 2_000_000_000;

function extractUrl(input) {
  const markdown = input.match(/\]\((https?:\/\/[^)\s]+)\)/i);
  const plain = input.match(/https?:\/\/[^\s<>\]]+/i);
  return (markdown?.[1] || plain?.[0] || "").replace(/[),.]+$/, "");
}

function runDownloader(url, outputDir, onProgress) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [scriptPath, url, "-o", outputDir], {
      stdio: ["ignore", "pipe", "pipe"]
    });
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
        const match = line.match(/Progress:\s*(\d+)\/(\d+)\s*tasks\s*\|\s*(\d+)\s*failed/i);
        if (match) onProgress?.({ completed: Number(match[1]), total: Number(match[2]), failed: Number(match[3]) });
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
  name: "hldl",
  aliases: [],
  category: "download",
  description: "Download a Hitomi.la gallery as a ZIP and send it to WhatsApp",
  async execute({ args, reply, sock, chat, msg, config, isOwner }) {
    const url = extractUrl(args.join(" ").trim());
    let parsed;
    try { parsed = new URL(url); } catch {
      return reply("ℹ️ Usage: .hldl https://hitomi.la/cg/gallery-name-4374601.html");
    }
    if (!["hitomi.la", "www.hitomi.la"].includes(parsed.hostname) ||
        !/^https?:$/.test(parsed.protocol) ||
        !/\/(?:galleries|reader|manga|doujinshi|cg|gamecg|anime|imageset)\/[^/]*\d+\.html$/i.test(parsed.pathname)) {
      return reply("❌ Only Hitomi.la gallery links are supported.");
    }

    const workDir = await mkdtemp(path.join(config.tempDir, "hitomi-"));
    let statusKey;
    let lastUpdate = 0;
    try {
      const status = await reply("📥 Hitomi.la — fetching gallery details and starting download…");
      statusKey = status?.key;
      const { stdout } = await runDownloader(url, workDir, async progress => {
        const now = Date.now();
        if (now - lastUpdate < 5000 && progress.completed !== progress.total) return;
        lastUpdate = now;
        try {
          await editStatus(sock, chat, statusKey,
            `📥 Hitomi.la — downloading gallery images…\nProgress: ${progress.completed}/${progress.total} · Failed: ${progress.failed}`);
        } catch {}
      });

      const files = await readdir(workDir);
      const zipName = files.find(name => name.toLowerCase().endsWith(".zip"));
      if (!zipName) throw new Error("Downloader finished without producing a ZIP archive.");
      const zipPath = path.join(workDir, zipName);
      const info = await stat(zipPath);
      if (!info.size || info.size > MAX_ARCHIVE_BYTES) {
        throw new Error("ZIP is empty or exceeds WhatsApp document size limits.");
      }

      const downloadedMatch = stdout.match(/Downloaded:\s*(\d+)\/(\d+)\s*pages/i);
      const downloaded = downloadedMatch ? Number(downloadedMatch[1]) : null;
      const total = downloadedMatch ? Number(downloadedMatch[2]) : null;
      const missingMatch = stdout.match(/Missing pages:\s*([^\r\n]+)/i);
      const partial = downloaded !== null && total !== null && downloaded < total;
      await editStatus(sock, chat, statusKey,
        "📤 Hitomi.la — uploading " + (partial ? "partial ZIP" : "ZIP") + "…\n" +
        (downloadedMatch ? "Images: " + downloaded + "/" + total + "\n" : "") +
        "File size: " + (info.size / (1024 * 1024)).toFixed(1) + " MB");
      const sent = await sock.sendMessage(chat, {
        document: { url: zipPath },
        mimetype: "application/zip",
        fileName: zipName,
        caption: (partial ? "⚠️ Hitomi.la partial gallery ZIP" : "✅ Hitomi.la gallery ZIP") +
          " · " + (downloadedMatch ? downloaded + "/" + total + " images" : "Images") +
          " · " + (info.size / (1024 * 1024)).toFixed(1) + " MB" +
          (missingMatch ? "\nMissing pages: " + missingMatch[1] : "")
      }, { quoted: msg });
      if (!sent?.key?.id) throw new Error("WhatsApp did not confirm the ZIP document upload.");

      await editStatus(sock, chat, statusKey,
        (partial ? "⚠️ Hitomi.la partial gallery sent." : "✅ Hitomi.la gallery sent!") + "\n" +
        (downloadedMatch ? "Images: " + downloaded + "/" + total + "\n" : "") +
        (missingMatch ? "Missing pages: " + missingMatch[1] + "\n" : "") +
        "ZIP size: " + (info.size / (1024 * 1024)).toFixed(1) + " MB");
    } catch (error) {
      const detail = String(error.message || "Unknown error").trim().split("\n").slice(-3).join("\n");
      try {
        await editStatus(sock, chat, statusKey, "❌ Hitomi.la download/upload failed.\n" + detail.slice(0, 800));
      } catch {
        await reply("❌ Hitomi.la download/upload failed.\n" + detail.slice(0, 800));
      }
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }
};
