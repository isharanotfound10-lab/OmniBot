import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const scriptPath = fileURLToPath(new URL("../../../scripts/hentaifox_downloader.py", import.meta.url));
const MAX_ARCHIVE_BYTES = 2_000_000_000;
function extractUrl(input) {
  const match = input.match(/https?:\/\/[^\s<>\]]+/i);
  return (match?.[0] || "").replace(/[),.]+$/, "");
}

export default {
  name: "hentaifoxdl", aliases: [], category: "download",
  description: "Download a HentaiFox gallery into a ZIP archive",
  async execute({ args, reply, sock, chat, msg, config, galleryTitle }) {
    const url = extractUrl(args.join(" ").trim());
    if (!url) return reply("ℹ️ Usage: .hentaifoxdl https://hentaifox.com/gallery/12345/");
    const workDir = await mkdtemp(path.join(config.tempDir, "hentaifox-"));
    try {
      await reply("📥 HentaiFox gallery download started. I'll send the ZIP when it's ready.");
      const { stdout } = await execFileAsync("python3", [scriptPath, url, workDir, galleryTitle || ""], { timeout: 2 * 60 * 60 * 1000, maxBuffer: 3 * 1024 * 1024 });
      const zipName = (await readdir(workDir)).find(name => name.toLowerCase().endsWith(".zip"));
      if (!zipName) throw new Error("Downloader finished without producing a ZIP archive.");
      const zipPath = path.join(workDir, zipName), info = await stat(zipPath);
      if (!info.size || info.size > MAX_ARCHIVE_BYTES) throw new Error("The ZIP is empty or exceeds WhatsApp's 2 GB document limit.");
      await sock.sendMessage(chat, { document: { url: zipPath }, mimetype: "application/zip", fileName: zipName, caption: "✅ HentaiFox ZIP ready." }, { quoted: msg });
      const summary = (stdout || "").split("\n").filter(line => /^(DONE:|ZIP:)/.test(line)).join("\n");
      if (summary) await reply("📦 Download completed.\n" + summary);
    } catch (error) {
      const detail = String(error.stderr || error.message || "Unknown error").trim().split("\n").slice(-4).join("\n");
      await reply("❌ HentaiFox download failed.\n" + detail.slice(0, 850));
    } finally { await rm(workDir, { recursive: true, force: true }); }
  }
};
