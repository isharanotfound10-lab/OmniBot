import { spawn } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(new URL("../../../scripts/sra_downloader.py", import.meta.url));
const extractUrl = input => (input.match(/https?:\/\/[^\s<>]+/i)?.[0] || "").replace(/[),.]+$/, "");
const active = new Set();
const MAX_UPLOAD_BYTES = 2_000_000_000;

export default {
  name: "sara",
  aliases: [],
  category: "download",
  description: "Download a SaradaHentai animation, comic, or picture gallery",
  async execute({ args, reply, sock, chat, msg, config }) {
    const url = extractUrl(args.join(" ").trim());
    if (!url) return reply("ℹ️ Usage: .sara https://saradahentai.com/…");

    let parsed;
    try { parsed = new URL(url); } catch { return reply("❌ Please provide a valid SaradaHentai URL."); }
    if (parsed.protocol !== "https:" || !["saradahentai.com", "www.saradahentai.com"].includes(parsed.hostname) || parsed.pathname === "/") {
      return reply("❌ Only HTTPS SaradaHentai content-page URLs are supported.");
    }

    if (active.has(chat)) return reply("⏳ A SaradaHentai download is already running in this chat.");
    active.add(chat);
    const workDir = await mkdtemp(path.join(config.tempDir, "sra-"));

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
          }
        });
        child.stderr.on("data", chunk => { stderr += chunk.toString(); });
        child.on("error", reject);
        child.on("close", code => {
          if (code === 0) resolve(stdout);
          else reject(new Error((stderr || stdout || "SaradaHentai downloader failed").trim().slice(-1000)));
        });
      });

      const pictureUrl = output.split(/\r?\n/).find(line => line.startsWith("PICTURE_URL:"))?.slice(12).trim();
      if (pictureUrl) {
        const picture = new URL(pictureUrl);
        if (picture.protocol !== "https:" || picture.hostname !== "cdn.saradahentai.com" || !/\\.(jpe?g|png|webp|gif)$/i.test(picture.pathname)) {
          throw new Error("Downloader returned an invalid picture URL.");
        }
        const sent = await sock.sendMessage(chat, {
          image: { url: pictureUrl },
          caption: "✅ SaradaHentai picture"
        }, { quoted: msg });
        if (!sent?.key?.id) throw new Error("WhatsApp did not confirm the picture upload.");
        return;
      }

      const directUrl = output.split(/\r?\n/).find(line => line.startsWith("DIRECT_URL:"))?.slice(11).trim();
      if (directUrl) {
        const direct = new URL(directUrl);
        if (direct.protocol !== "https:" || direct.hostname !== "cdn.saradahentai.com" || !direct.pathname.toLowerCase().endsWith(".mp4")) {
          throw new Error("Downloader returned an invalid direct MP4 URL.");
        }
        await sock.sendMessage(chat, { text: ".dn " + directUrl });
        return;
      }
      const videoPath = output.split(/\r?\n/).find(line => line.startsWith("RESULT:"))?.slice(7).trim();
      const zipPath = output.split(/\r?\n/).find(line => line.startsWith("ZIP:"))?.slice(4).trim();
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
      const sent = await sock.sendMessage(chat, {
        document: { url: resolved },
        mimetype: isVideo ? "video/mp4" : "application/zip",
        fileName: filename,
        caption: isVideo ? "✅ SaradaHentai animation" : "✅ SaradaHentai gallery"
      }, { quoted: msg });
      if (!sent?.key?.id) throw new Error("WhatsApp did not confirm the upload.");

    } catch (error) {
      console.error("[sara] " + String(error.message || error));
    } finally {
      await rm(workDir, { recursive: true, force: true });
      active.delete(chat);
    }
  }
};
