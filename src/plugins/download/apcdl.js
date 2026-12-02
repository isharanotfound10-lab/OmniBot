import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readdir, rm, stat, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const scriptPath = fileURLToPath(new URL("../../../scripts/allporncomic_downloader.py", import.meta.url));
const MAX_ARCHIVE_BYTES = 100 * 1024 * 1024;

function extractUrl(input) {
  const markdown = input.match(/\]\((https?:\/\/[^)\s]+)\)/i);
  const plain = input.match(/https?:\/\/[^\s<>\]]+/i);
  return (markdown?.[1] || plain?.[0] || "").replace(/[),.]+$/, "");
}

export default {
  name: "apcdl",
  aliases: [],
  category: "download",
  description: "Download an AllPornComic series into a ZIP archive",
  async execute({ args, reply, sock, chat, msg, config, isOwner }) {
    if (!isOwner) return reply("🔒 This download command is owner-only.");
    const url = extractUrl(args.join(" ").trim());
    let parsed;
    try { parsed = new URL(url); } catch { return reply("ℹ️ Usage: .apcdl https://allporncomic.com/porncomic/comic-name/"); }
    if (!["http:", "https:"].includes(parsed.protocol) ||
        !(parsed.hostname === "allporncomic.com" || parsed.hostname.endsWith(".allporncomic.com"))) {
      return reply("❌ Only AllPornComic links are supported.");
    }

    const workDir = await mkdtemp(path.join(config.tempDir, "apc-"));
    try {
      await reply("📥 AllPornComic download started. I'll send the ZIP when it finishes.");
      const { stdout } = await execFileAsync("python3", [scriptPath, url, "-o", workDir], {
        timeout: 20 * 60 * 1000,
        maxBuffer: 3 * 1024 * 1024
      });
      const files = await readdir(workDir);
      const zipName = files.find(name => name.toLowerCase().endsWith(".zip"));
      if (!zipName) throw new Error("Downloader finished without producing a ZIP archive.");
      const zipPath = path.join(workDir, zipName);
      const info = await stat(zipPath);
      const maxBytes = Number(config.maxDownloadMb || 100) * 1024 * 1024;
      if (info.size > Math.min(maxBytes, MAX_ARCHIVE_BYTES)) {
        throw new Error("The ZIP is larger than the configured 100 MB test limit.");
      }
      const buffer = await readFile(zipPath);
      await sock.sendMessage(chat, {
        document: buffer,
        mimetype: "application/zip",
        fileName: zipName,
        caption: "✅ AllPornComic ZIP ready."
      }, { quoted: msg });
      const summary = stdout.split("\n")
        .filter(line => /^(\[3\/4\] Chapter \d+\/\d+:|  Downloaded \d+\/\d+ page\(s\)|DONE:)/.test(line))
        .map(line => line.replace(/^\[3\/4\] /, ""))
        .join("\n");
      if (summary) await reply("📦 Download completed.\n" + summary);
    } catch (error) {
      const detail = String(error.stderr || error.message || "Unknown error").trim().split("\n").slice(-3).join("\n");
      await reply("❌ AllPornComic download failed.\n" + detail.slice(0, 900));
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }
};
