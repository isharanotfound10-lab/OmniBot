import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";

const scriptPath = fileURLToPath(new URL("../../../scripts/direct_file_downloader.py", import.meta.url));
const SPLIT_THRESHOLD = Math.floor(1.8 * 1024 * 1024 * 1024);
const PART_BYTES = 1024 * 1024 * 1024;

function extractUrls(input) {
  const matches = [...input.matchAll(/https?:\/\/[^\s<>\]]+/gi)]
    .map(match => match[0].replace(/[),.]+$/, ""));
  return [...new Set(matches)].slice(0, 2);
}


async function dashboardEvent(type, id, label, extra = {}) {
  const endpoint = process.env.OMNIBOT_CONTROL_URL?.replace(/\\/command$/, "/event");
  const token = process.env.OMNIBOT_CONTROL_TOKEN;
  if (!endpoint || !token) return;
  try {
    await fetch(endpoint, {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ type, id, label, account: process.env.OMNIBOT_ACCOUNT_INDEX || "", ...extra }),
      signal: AbortSignal.timeout(1500)
    });
  } catch {}
}

function runDownloader(url, outputDir, onProgress, referer, cookies) {
  return new Promise((resolve, reject) => {
    const commandArgs = [scriptPath, url, "-o", outputDir, "--connections", "32"];
    if (referer) commandArgs.push("--referer", referer);
    if (Array.isArray(cookies) && cookies.length) commandArgs.push("--cookies-json", JSON.stringify(cookies));
    const child = spawn("python3", commandArgs, {
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    let result = null;
    let buffer = "";
    child.stdout.on("data", chunk => {
      const value = chunk.toString();
      stdout += value;
      buffer += value;
      const lines = buffer.split(/[\r\n]+/);
      buffer = lines.pop() || "";
      for (const line of lines) {
        if (line.startsWith("PROGRESS:")) {
          const [, percent, done, total] = line.split(":");
          onProgress?.({ percent: Number(percent), downloaded: Number(done), total: Number(total) });
        } else if (line.startsWith("BROWSER_FALLBACK:")) {
          onProgress?.({ stage: "browser" });
        } else if (line.startsWith("RESULT:")) {
          try { result = JSON.parse(line.slice(7)); } catch {}
        }
      }
    });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", code => {
      if (code === 0 && result?.path) resolve(result);
      else reject(new Error((stderr || stdout || "Downloader did not return a saved file.").trim().slice(-1200)));
    });
  });
}

async function editStatus(sock, chat, key, text) {
  if (!key) return;
  await sock.sendMessage(chat, { text, edit: key });
}

function partFilename(filename, index) {
  const ext = path.extname(filename);
  const stem = ext ? filename.slice(0, -ext.length) : filename;
  return `${stem}.part${String(index).padStart(2, "0")}${ext}`;
}

async function splitIntoParts(filePath, workDir, filename, size) {
  const parts = [];
  const count = Math.ceil(size / PART_BYTES);
  for (let index = 0; index < count; index++) {
    const start = index * PART_BYTES;
    const end = Math.min(size - 1, start + PART_BYTES - 1);
    const partPath = path.join(workDir, partFilename(filename, index + 1));
    await pipeline(
      createReadStream(filePath, { start, end }),
      createWriteStream(partPath)
    );
    parts.push({ path: partPath, filename: path.basename(partPath) });
  }
  return parts;
}

export default {
  name: "d",
  aliases: [],
  category: "download",
  description: "Download a direct file URL, optionally supplying its source page as Referer",
  async execute({ args, reply, sock, chat, config, msg, downloadCookies }) {
    const [url, referer] = extractUrls(args.join(" ").trim());
    let parsed;
    try { parsed = new URL(url); } catch {
      return reply("ℹ️ Usage: .d <direct file URL> [source page URL]");
    }
    if (!["http:", "https:"].includes(parsed.protocol)) {
      return reply("❌ Only HTTP and HTTPS download links are supported.");
    }

    const workDir = await mkdtemp(path.join(config?.tempDir || tmpdir(), "direct-download-"));
    let statusKey;
    let jobId;
    let lastPercent = -1;
    let lastEditAt = 0;
    try {
      const status = await reply(referer
        ? "🔗 Checking download link with its source page…"
        : "🔗 Checking direct download link…");
      statusKey = status?.key;
      jobId = randomUUID();
      const label = parsed.hostname.replace(/^www\\./, "");
      void dashboardEvent("download-start", jobId, label, { detail: "Starting download" });
      const result = await runDownloader(url, workDir, async progress => {
        if (progress.stage === "browser") {
          void dashboardEvent("download-stage", jobId, label, { detail: "Retrying with browser" });
          try {
            await editStatus(sock, chat, statusKey,
              "🌐 Normal download failed. Retrying with Chromium browser…");
          } catch {}
          return;
        }
        void dashboardEvent("download-progress", jobId, label, {
          percent: progress.percent,
          detail: progress.total ? `${(progress.downloaded / 1024 / 1024).toFixed(1)} MB received` : "Receiving data"
        });
        const now = Date.now();
        if (progress.percent < lastPercent + 5 && now - lastEditAt < 5000) return;
        lastPercent = progress.percent;
        lastEditAt = now;
        try {
          await editStatus(sock, chat, statusKey,
            `📥 Downloading… ${progress.total ? `${progress.percent}%` : "receiving data"}`);
        } catch {}
      }, referer, downloadCookies);

      const fileInfo = await stat(result.path);
      if (!fileInfo.size || fileInfo.size !== result.size) {
        throw new Error("The downloaded file is empty or its reported size is inconsistent.");
      }

      let parts;
      if (fileInfo.size > SPLIT_THRESHOLD) {
        await editStatus(sock, chat, statusKey, "✂️ Download complete. Splitting into WhatsApp-sized parts…");
        parts = await splitIntoParts(result.path, workDir, result.filename, fileInfo.size);
      } else {
        parts = [{ path: result.path, filename: result.filename }];
      }

      await editStatus(sock, chat, statusKey,
        `📤 Download complete. Sending ${parts.length > 1 ? `${parts.length} parts` : "file"} to WhatsApp…`);

      for (let index = 0; index < parts.length; index++) {
        const part = parts[index];
        const caption = parts.length > 1
          ? `📦 ${part.filename} · Part ${index + 1}/${parts.length}`
          : `📁 ${part.filename}`;
        const sent = await sock.sendMessage(chat, {
          document: { url: part.path },
          mimetype: result.mimetype || "application/octet-stream",
          fileName: part.filename,
          caption
        }, { quoted: msg });
        if (!sent?.key?.id) {
          throw new Error(`WhatsApp did not confirm upload of file part ${index + 1}.`);
        }
        if (parts.length > 1) {
          await editStatus(sock, chat, statusKey,
            `📤 Sending file parts… ${index + 1}/${parts.length}`);
        }
      }

      void dashboardEvent("download-complete", jobId, label, { percent: 100, detail: result.filename });
      await editStatus(sock, chat, statusKey,
        `✅ ${parts.length > 1 ? `All ${parts.length} file parts` : "File"} sent successfully!`);
    } catch (error) {
      if (jobId) void dashboardEvent("download-failed", jobId, parsed.hostname, { detail: String(error.message || "Download failed").slice(0, 220) });
      const detail = String(error.message || "Unknown error").trim().split("\n").slice(-3).join("\n");
      try {
        await editStatus(sock, chat, statusKey, "❌ Direct download failed.\n" + detail.slice(0, 800));
      } catch {
        await reply("❌ Direct download failed.\n" + detail.slice(0, 800));
      }
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }
};
