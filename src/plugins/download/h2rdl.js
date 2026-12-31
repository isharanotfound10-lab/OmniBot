import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(new URL("../../../scripts/hentai2read_downloader.py", import.meta.url));
const MAX_ARCHIVE_BYTES = 2_000_000_000;

function extractUrl(input) {
  const markdown = input.match(/\]\((https?:\/\/[^)\s]+)\)/i);
  const plain = input.match(/https?:\/\/[^\s<>\]]+/i);
  return (markdown?.[1] || plain?.[0] || "").replace(/[),.]+$/, "");
}

function runDownloader(url, outputDir, onProgress) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [scriptPath, url, outputDir], {
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "", stderr = "", buffer = "";
    child.stdout.on("data", chunk => {
      const value = chunk.toString();
      stdout += value;
      buffer += value;
      const lines = buffer.split(/[\r\n]+/);
      buffer = lines.pop() || "";
      for (const line of lines) onProgress?.(line);
    });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error("Hentai2Read download exceeded the 2-hour time limit."));
    }, 2 * 60 * 60 * 1000);
    child.on("error", error => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on("close", code => {
      clearTimeout(timeout);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error((stderr || stdout || ("Downloader exited with code " + code)).trim()));
    });
  });
}

async function editStatus(sock, chat, key, text) {
  if (!key) return;
  await sock.sendMessage(chat, { text, edit: key });
}

export default {
  name: "h2rdl",
  aliases: [],
  category: "download",
  description: "Download every chapter of a Hentai2Read series into one ZIP archive",
  async execute({ args, reply, sock, chat, msg, config }) {
    const input = args.join(" ").trim();
    const url = extractUrl(input);
    let parsed;
    try { parsed = new URL(url); }
    catch { return reply("ℹ️ Usage: .h2r https://hentai2read.com/doujinshi/series-name"); }
    if (!["http:", "https:"].includes(parsed.protocol) ||
        !(parsed.hostname === "hentai2read.com" || parsed.hostname.endsWith(".hentai2read.com"))) {
      return reply("❌ Only Hentai2Read series links are supported.");
    }

    const workDir = await mkdtemp(path.join(config.tempDir, "h2r-"));
    let statusKey;
    let lastUpdate = 0;
    let chapterProgress = "";
    try {
      const status = await reply("📥 Hentai2Read — reading the series and downloading every chapter…");
      statusKey = status?.key;
      const { stdout } = await runDownloader(url, workDir, line => {
        const chapter = line.match(/^Chapter (\d+\/\d+):\s*(.*)$/);
        const pages = line.match(/^  Downloaded (\d+)\/(\d+) page\(s\)/);
        if (chapter) chapterProgress = "Chapter " + chapter[1] + ": " + chapter[2];
        if (!chapter && !pages) return;
        const now = Date.now();
        if (now - lastUpdate < 4000 && !pages) return;
        lastUpdate = now;
        const detail = pages
          ? chapterProgress + "\nPages: " + pages[1] + "/" + pages[2]
          : chapterProgress;
        editStatus(sock, chat, statusKey, "📥 Hentai2Read — downloading all chapters…\n" + detail)
          .catch(() => {});
      });

      const files = await readdir(workDir);
      const zipName = files.find(name => name.toLowerCase().endsWith(".zip"));
      if (!zipName) throw new Error("Downloader finished without producing a ZIP archive.");
      const zipPath = path.join(workDir, zipName);
      const info = await stat(zipPath);
      if (!info.size || info.size > MAX_ARCHIVE_BYTES) {
        throw new Error("The ZIP is empty or exceeds WhatsApp's 2 GB document limit.");
      }

      const done = stdout.match(/DONE: (\d+) page\(s\) across (\d+) chapter\(s\)\./i);
      const warning = stdout.match(/WARNING: (\d+) page\/chapter issue\(s\)\./i);
      const summary = done
        ? "Pages downloaded: " + done[1] + "\nChapters processed: " + done[2]
        : "All available chapters processed.";
      const partial = Boolean(warning);
      await editStatus(sock, chat, statusKey,
        (partial ? "⚠️ Hentai2Read — ZIP ready with some download issues.\n" : "📤 Hentai2Read — uploading ZIP…\n") +
        summary + (warning ? "\nIssues: " + warning[1] : ""));

      const sent = await sock.sendMessage(chat, {
        document: { url: zipPath },
        mimetype: "application/zip",
        fileName: zipName,
        caption: (partial ? "⚠️ Hentai2Read series ZIP (some pages/chapters failed)" : "✅ Hentai2Read — all chapters ZIP") +
          "\n" + summary + (warning ? "\nIssues: " + warning[1] : "")
      }, { quoted: msg });
      if (!sent?.key?.id) throw new Error("WhatsApp did not confirm the ZIP document upload.");

      const failedLines = stdout.split(/\r?\n/).filter(line => line.startsWith("  FAILED: ")).slice(0, 5);
      await editStatus(sock, chat, statusKey,
        (partial ? "⚠️ Hentai2Read ZIP sent (partial)." : "✅ Hentai2Read ZIP sent!") +
        "\n" + summary +
        (warning ? "\nIssues: " + warning[1] + (failedLines.length ? "\n" + failedLines.join("\n") : "") : "") +
        "\nZIP size: " + (info.size / (1024 * 1024)).toFixed(1) + " MB");
    } catch (error) {
      const detail = String(error.message || "Unknown error").trim().split("\n").slice(-4).join("\n");
      try {
        await editStatus(sock, chat, statusKey, "❌ Hentai2Read download/upload failed.\n" + detail.slice(0, 850));
      } catch {
        await reply("❌ Hentai2Read download/upload failed.\n" + detail.slice(0, 850));
      }
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }
};
