import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(new URL("../../../scripts/hentairead_downloader.py", import.meta.url));
const MAX_ARCHIVE_BYTES = 2_000_000_000;

function extractUrl(input) {
  const markdown = input.match(/\]\((https?:\/\/[^)\s]+)\)/i);
  const plain = input.match(/https?:\/\/[^\s<>\]]+/i);
  return (markdown?.[1] || plain?.[0] || "").replace(/[),.]+$/, "");
}

function runDownloader(url, outputDir, onProgress) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [scriptPath, url, outputDir], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", buffer = "";
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5000).unref();
    }, 2 * 60 * 60 * 1000);
    child.stdout.on("data", chunk => {
      const value = chunk.toString();
      stdout += value;
      buffer += value;
      const lines = buffer.split(/[\r\n]+/);
      buffer = lines.pop() || "";
      for (const line of lines) {
        const match = line.match(/^CHAPTER (\d+)\/(\d+):\s*(.*)$/);
        if (match) onProgress?.({ chapter: Number(match[1]), total: Number(match[2]), title: match[3] });
        const pages = line.match(/Downloaded (\d+)\/(\d+) images/);
        if (pages) onProgress?.({ images: Number(pages[1]), imageTotal: Number(pages[2]) });
      }
    });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", error => { clearTimeout(timeout); reject(error); });
    child.on("close", code => {
      clearTimeout(timeout);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error((stderr || stdout || "Downloader exited with code " + code).trim().slice(-1400)));
    });
  });
}

async function editStatus(sock, chat, key, text) {
  if (!key) return;
  await sock.sendMessage(chat, { text, edit: key });
}

export default {
  name: "hr",
  aliases: [],
  category: "download",
  description: "Download all chapters from a HentaiRead series into one ZIP",
  async execute({ args, reply, sock, chat, msg, config }) {
    const url = extractUrl(args.join(" ").trim());
    let parsed;
    try { parsed = new URL(url); }
    catch { return reply("ℹ️ Usage: .hr https://hentairead.com/..."); }

    if (!["hentairead.com", "www.hentairead.com"].includes(parsed.hostname.toLowerCase()) ||
        !["http:", "https:"].includes(parsed.protocol)) {
      return reply("❌ Only hentairead.com series links are supported.");
    }

    const workDir = await mkdtemp(path.join(config.tempDir, "hentairead-"));
    let statusKey;
    let lastUpdate = 0;
    try {
      const status = await reply("📥 HentaiRead — fetching series and chapter list…");
      statusKey = status?.key;
      const { stdout } = await runDownloader(url, workDir, async progress => {
        if (!progress.chapter) return;
        const now = Date.now();
        if (now - lastUpdate < 5000 && progress.chapter !== progress.total) return;
        lastUpdate = now;
        try {
          await editStatus(sock, chat, statusKey,
            "📥 HentaiRead — downloading chapters…\nChapter: " + progress.chapter + "/" + progress.total +
            (progress.title ? "\n" + progress.title.slice(0, 100) : ""));
        } catch {}
      });

      const files = await readdir(workDir);
      const zipName = files.find(name => name.toLowerCase().endsWith(".zip"));
      if (!zipName) throw new Error("Downloader finished without producing a ZIP archive.");
      const zipPath = path.join(workDir, zipName);
      const info = await stat(zipPath);
      if (!info.size || info.size > MAX_ARCHIVE_BYTES) {
        throw new Error("The ZIP is empty or exceeds WhatsApp document size limits.");
      }

      const summary = stdout.match(/DONE: ([^\r\n]+)/);
      await editStatus(sock, chat, statusKey,
        "📤 HentaiRead — uploading ZIP…\n" +
        (summary ? summary[1] + "\n" : "") +
        "File size: " + (info.size / (1024 * 1024)).toFixed(1) + " MB");
      const sent = await sock.sendMessage(chat, {
        document: { url: zipPath },
        mimetype: "application/zip",
        fileName: zipName,
        caption: "✅ HentaiRead chapters ZIP ready." + (summary ? "\n" + summary[1] : "")
      }, { quoted: msg });
      if (!sent?.key?.id) throw new Error("WhatsApp did not confirm the ZIP upload.");

      await editStatus(sock, chat, statusKey,
        "✅ HentaiRead ZIP sent!\n" + (summary ? summary[1] + "\n" : "") +
        "ZIP size: " + (info.size / (1024 * 1024)).toFixed(1) + " MB");
    } catch (error) {
      const detail = String(error.message || "Unknown error").trim().split("\n").slice(-4).join("\n");
      try { await editStatus(sock, chat, statusKey, "❌ HentaiRead download failed.\n" + detail.slice(0, 900)); }
      catch { await reply("❌ HentaiRead download failed.\n" + detail.slice(0, 900)); }
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }
};
