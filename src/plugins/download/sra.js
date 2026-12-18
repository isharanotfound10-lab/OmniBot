import { spawn } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(new URL("../../../scripts/sra_downloader.py", import.meta.url));
const extractUrl = input => (input.match(/https?:\\/\\/[^\\s<>\\]]+/i)?.[0] || "").replace(/[),.]+$/, "");
const active = new Set();
const MAX_UPLOAD_BYTES = 2_000_000_000;

export default {
  name: "sra",
  aliases: [],
  category: "download",
  description: "Download a SaradaHentai animation, comic, or picture gallery",
  async execute({ args, reply, sock, chat, msg, config }) {
    const url = extractUrl(args.join(" ").trim());
    if (!url) return reply("ℹ️ Usage: .sra https://saradahentai.com/…");

    let parsed;
    try { parsed = new URL(url); } catch { return reply("❌ Please provide a valid SaradaHentai URL."); }
    if (parsed.protocol !== "https:" || !["saradahentai.com", "www.sarad hentai.com".replace(" ", "")].includes(parsed.hostname) || parsed.pathname === "/") {
      return reply("❌ Only HTTPS SaradaHentai content-page URLs are supported.");
    }

    if (active.has(chat)) return reply("⏳ A SaradaHentai download is already running in this chat.");
    active.add(chat);
    const workDir = await mkdtemp(path.join(config.tempDir, "sra-"));
    const status = await reply("⏳ Opening SaradaHentai and identifying the page type…");
    const update = async message => {
      if (!status?.key) return;
      try { await sock.sendMessage(chat, { text: "🌸 SaradaHentai — " + message, edit: status.key }); } catch {}
    };

    try {
      const output = await new Promise((resolve, reject) => {
        const child = spawn("python3", [scriptPath, url, workDir], { stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "", stderr = "", pending = "";
        child.stdout.on("data", chunk => {
          stdout += chunk.toString();
          pending += chunk.toString();
          const lines = pending.split("\n");
          pending = lines.pop() || "";
          for (const raw of lines) {
            const line = raw.trim();
            if (line.startsWith("STATUS:")) update(line.slice(7));
          }
        });
        child.stderr.on("data", chunk => { stderr += chunk.toString(); });
        child.on("error", reject);
        child.on("close", code => {
          if (code === 0) resolve(stdout);
          else reject(new Error((stderr || stdout || "SaradaHentai downloader failed").trim().slice(-1000)));
        });
      });

      const videoPath = output.split(/\\r?\\n/).find(line => line.startsWith("RESULT:"))?.slice(7).trim();
      const zipPath = output.split(/\\r?\\n/).find(line => line.startsWith("ZIP:"))?.slice(4).trim();
      const resultPath = videoPath || zipPath;
      if (!resultPath) throw new Error("Downloader completed without returning an MP4 or ZIP.");

      const resolved = path.resolve(resultPath);
      if (!resolved.startsWith(path.resolve(workDir) + path.sep)) throw new Error("Invalid downloader output path.");
      const info = await stat(resolved);
      if (!info.size || info.size > MAX_UPLOAD_BYTES) {
        throw new Error("The downloaded file is empty or exceeds WhatsApp's 2 GB document limit.");
      }

      const isVideo = Boolean(videoPath);
      const filename = path.basename(resolved);
      await update("Uploading " + filename + "…");
      const sent = await sock.sendMessage(chat, {
        document: { url: resolved },
        mimetype: isVideo ? "video/mp4" : "application/zip",
        fileName: filename,
        caption: isVideo ? "✅ SaradaHentai animation" : "✅ SaradaHentai gallery"
      }, { quoted: msg });
      if (!sent?.key?.id) throw new Error("WhatsApp did not confirm the upload.");

      if (isVideo) {
        await update("✅ Animation sent: " + filename);
      } else {
        const done = output.split(/\\r?\\n/).find(line => line.startsWith("DONE:"));
        await update("✅ Gallery ZIP sent." + (done ? " " + done.slice(5) + " images." : ""));
      }
    } catch (error) {
      await update("❌ Download failed.\\n" + String(error.message || error).slice(0, 850));
    } finally {
      await rm(workDir, { recursive: true, force: true });
      active.delete(chat);
    }
  }
};
