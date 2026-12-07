import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const scriptPath = fileURLToPath(new URL("../../../scripts/hentai2read_downloader.py", import.meta.url));
const MAX_ARCHIVE_BYTES = 2_000_000_000;

function extractUrl(input) {
  const markdown = input.match(/\]\((https?:\/\/[^)\s]+)\)/i);
  const plain = input.match(/https?:\/\/[^\s<>\]]+/i);
  return (markdown?.[1] || plain?.[0] || "").replace(/[),.]+$/, "");
}

export default {
  name: "h2rdl",
  aliases: [],
  category: "download",
  description: "Download a Hentai2Read series into a ZIP archive",
  async execute({ args, reply, sock, chat, msg, config, isOwner }) {
    const input = args.join(" ").trim();
    const url = extractUrl(input);
    let parsed;
    try { parsed = new URL(url); } catch { return reply("ℹ️ Usage: .h2rdl https://hentai2read.com/doujinshi/series-name"); }
    if (!["http:", "https:"].includes(parsed.protocol) ||
        !(parsed.hostname === "hentai2read.com" || parsed.hostname.endsWith(".hentai2read.com"))) {
      return reply("❌ Only Hentai2Read series links are supported.");
    }

    const workDir = await mkdtemp(path.join(config.tempDir, "h2r-"));
    try {
      await reply("📥 Hentai2Read download started. I'll send the ZIP when it finishes.");
      const { stdout, stderr } = await execFileAsync("python3", [scriptPath, url, workDir], {
        timeout: 2 * 60 * 60 * 1000,
        maxBuffer: 2 * 1024 * 1024
      });
      const files = await readdir(workDir);
      const zipName = files.find(name => name.toLowerCase().endsWith(".zip"));
      if (!zipName) throw new Error("Downloader finished without producing a ZIP archive.");
      const zipPath = path.join(workDir, zipName);
      const info = await stat(zipPath);
      if (!info.size || info.size > MAX_ARCHIVE_BYTES) {
        throw new Error("The ZIP is empty or exceeds WhatsApp document size limits.");
      }
      await sock.sendMessage(chat, {
        document: { url: zipPath },
        mimetype: "application/zip",
        fileName: zipName,
        caption: "✅ Hentai2Read ZIP ready."
      }, { quoted: msg });
      const summary = (stdout || "").split("\n").filter(line =>
        /^(Chapter \d+\/\d+:|  Downloaded \d+\/\d+ page\(s\)|DONE:)/.test(line)
      ).join("\n");
      if (summary) await reply("📦 Download completed.\n" + summary);
    } catch (error) {
      const detail = String(error.stderr || error.message || "Unknown error").trim().split("\n").slice(-3).join("\n");
      await reply("❌ Hentai2Read download failed.\n" + detail.slice(0, 900));
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }
};
