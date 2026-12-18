import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const scriptPath = fileURLToPath(new URL("../../../scripts/saradahentai_downloader.py", import.meta.url));
const VIDEO_SPLIT_THRESHOLD = 1_900_000_000;
const VIDEO_PART_TARGET = 1_000_000_000;
const MAX_ZIP_BYTES = 2_000_000_000;

function extractUrl(input) {
  const markdown = input.match(/\]\((https?:\/\/[^)\s]+)\)/i);
  const plain = input.match(/https?:\/\/[^\s<>\]]+/i);
  return (markdown?.[1] || plain?.[0] || "").replace(/[),.]+$/, "");
}

function runDownloader(url, outputDir, onStatus) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [scriptPath, url, outputDir], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", buffer = "";
    child.stdout.on("data", chunk => {
      const value = chunk.toString();
      stdout += value;
      buffer += value;
      const lines = buffer.split(/[\r\n]+/);
      buffer = lines.pop() || "";
      for (const line of lines) {
        if (line.startsWith("STATUS:")) Promise.resolve(onStatus?.(line.slice(7))).catch(() => {});
        if (line.startsWith("ERROR:")) stderr += line.slice(6) + "\n";
      }
    });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", code => {
      if (code === 0) resolve(stdout);
      else {
        const error = new Error((stderr || stdout || `Downloader exited with code ${code}`).trim().slice(-1200));
        error.stdout = stdout;
        reject(error);
      }
    });
  });
}

async function splitVideo(filePath, outputDir, onStatus) {
  const info = await stat(filePath);
  if (info.size <= VIDEO_SPLIT_THRESHOLD) return [filePath];
  onStatus("Video exceeds 1.9 GB. Splitting into approximately 1 GB MP4 parts…");
  const { stdout } = await execFileAsync("ffprobe", [
    "-v", "error", "-show_entries", "format=duration",
    "-of", "default=noprint_wrappers=1:nokey=1", filePath
  ]);
  const duration = Number.parseFloat(stdout.trim());
  if (!Number.isFinite(duration) || duration <= 0) throw new Error("Could not determine video duration for splitting.");
  const segmentTime = Math.max(1, duration * VIDEO_PART_TARGET / info.size);
  const pattern = path.join(outputDir, "sara-part-%03d.mp4");
  await execFileAsync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y", "-i", filePath,
    "-map", "0", "-c", "copy", "-f", "segment",
    "-segment_time", String(segmentTime), "-reset_timestamps", "1",
    "-segment_format", "mp4", pattern
  ], { maxBuffer: 10 * 1024 * 1024 });
  const names = (await readdir(outputDir)).filter(name => /^sara-part-\d{3}\.mp4$/i.test(name)).sort();
  if (names.length < 2) throw new Error("FFmpeg could not split the large video into playable parts.");
  const parts = names.map(name => path.join(outputDir, name));
  for (const part of parts) {
    const partInfo = await stat(part);
    if (!partInfo.size || partInfo.size > VIDEO_SPLIT_THRESHOLD) {
      throw new Error("A split video part exceeded WhatsApp's upload limit.");
    }
  }
  return parts;
}

async function editStatus(sock, chat, key, text) {
  if (key) {
    try { await sock.sendMessage(chat, { text, edit: key }); } catch {}
  }
}

export default {
  name: "sara",
  aliases: ["saradahentai"],
  category: "download",
  description: "Download a SaradaHentai video, comic, or picture gallery",
  async execute({ args, reply, sock, chat, msg, config }) {
    const url = extractUrl(args.join(" ").trim());
    if (!url) return reply("ℹ️ Usage: .sara <SaradaHentai video, comic, or pictures URL>");
    let parsed;
    try { parsed = new URL(url); } catch { return reply("❌ Please provide a valid SaradaHentai page URL."); }
    if (parsed.protocol !== "https:" ||
        !["saradahentai.com", "www.saradahentai.com"].includes(parsed.hostname) ||
        parsed.pathname === "/") {
      return reply("❌ Only HTTPS SaradaHentai content-page URLs are supported.");
    }

    const workDir = await mkdtemp(path.join(config.tempDir, "saradahentai-"));
    const status = await reply("🌸 SaradaHentai — opening the page…");
    const update = message => editStatus(sock, chat, status?.key, "🌸 SaradaHentai — " + message);
    try {
      const output = await runDownloader(url, workDir, update);
      const saved = output.split(/\r?\n/).find(line => line.startsWith("Saved:"));
      const zip = output.split(/\r?\n/).find(line => line.startsWith("ZIP:"));
      if (saved) {
        const filePath = path.resolve(saved.slice(6).trim());
        if (!filePath.startsWith(path.resolve(workDir) + path.sep)) throw new Error("Downloader returned a file outside its temporary directory.");
        const info = await stat(filePath);
        if (!info.size) throw new Error("Downloaded video is empty.");
        const parts = await splitVideo(filePath, workDir, update);
        for (let index = 0; index < parts.length; index += 1) {
          const part = parts[index];
          const filename = parts.length === 1
            ? path.basename(filePath)
            : path.parse(path.basename(filePath)).name + ".part" + String(index + 1).padStart(2, "0") + ".mp4";
          await update(parts.length === 1
            ? "uploading video to WhatsApp…"
            : `uploading video part ${index + 1}/${parts.length}…`);
          const sent = await sock.sendMessage(chat, {
            document: { url: part },
            mimetype: "video/mp4",
            fileName: filename,
            caption: parts.length === 1
              ? "✅ SaradaHentai video"
              : `✅ SaradaHentai video — Part ${index + 1}/${parts.length}`
          }, { quoted: msg });
          if (!sent?.key?.id) throw new Error("WhatsApp did not confirm the video upload.");
        }
        await update(parts.length === 1
          ? "✅ video sent successfully."
          : `✅ all ${parts.length} video parts sent successfully.`);
        return;
      }
      if (zip) {
        const zipPath = path.resolve(zip.slice(4).trim());
        if (!zipPath.startsWith(path.resolve(workDir) + path.sep)) throw new Error("Downloader returned an archive outside its temporary directory.");
        const info = await stat(zipPath);
        if (!info.size || info.size > MAX_ZIP_BYTES) throw new Error("The ZIP is empty or exceeds WhatsApp's 2 GB document limit.");
        await update("gallery pages downloaded. Uploading the ZIP…");
        const sent = await sock.sendMessage(chat, {
          document: { url: zipPath },
          mimetype: "application/zip",
          fileName: path.basename(zipPath),
          caption: "✅ SaradaHentai gallery ZIP"
        }, { quoted: msg });
        if (!sent?.key?.id) throw new Error("WhatsApp did not confirm the ZIP upload.");
        const done = output.split(/\r?\n/).find(line => line.startsWith("DONE:"));
        await update("✅ gallery ZIP sent successfully." + (done ? "\n" + done.slice(5) + " images." : ""));
        return;
      }
      throw new Error("Downloader finished without producing a video or ZIP archive.");
    } catch (error) {
      await update("❌ download failed.\n" + String(error.message || error).slice(0, 700));
      const diagnosticOutput = String(error.stdout || "");
      const screenshotLine = diagnosticOutput.split(/\r?\n/).find(line => line.startsWith("SCREENSHOT:"));
      const screenshotPath = screenshotLine?.slice("SCREENSHOT:".length).trim();
      if (screenshotPath) {
        try {
          const screenshotInfo = await stat(screenshotPath);
          if (screenshotInfo.size) {
            await sock.sendMessage(chat, {
              image: { url: screenshotPath },
              caption: "🌸 SaradaHentai — browser screenshot at the point of failure"
            }, { quoted: msg });
          }
        } catch (screenshotError) {
          await update("❌ Could not send the diagnostic screenshot: " + String(screenshotError.message || screenshotError).slice(0, 250));
        }
      }
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }
};
