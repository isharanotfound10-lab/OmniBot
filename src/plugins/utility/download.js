import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { Readable, Transform } from "node:stream";
import path from "node:path";

let downloadInProgress = false;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;
const REQUEST_TIMEOUT_MS = 60 * 60 * 1000;
const PROGRESS_INTERVAL_MS = 10 * 1000;
// Decimal sizes keep the split sizes intuitive: 1 GB = 1,000 MB.
const SPLIT_THRESHOLD_BYTES = 1_800_000_000;
const PART_SIZE_BYTES = 1_000_000_000;

function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 4) {
    const [a, b, c] = address.split(".").map(Number);
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && (b === 0 || b === 168)) return false;
    if (a === 192 && b === 0 && c === 2) return false;
    if (a === 198 && (b === 18 || b === 19 || b === 51)) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    return true;
  }
  if (family === 6) {
    const value = address.toLowerCase();
    return (value.startsWith("2") || value.startsWith("3")) && !value.startsWith("2001:db8:");
  }
  return false;
}

async function validateUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error("That doesn't look like a valid direct URL."); }
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("Only HTTP and HTTPS download links are supported.");
  if (url.username || url.password) throw new Error("Links containing embedded usernames or passwords are not supported.");
  if (url.port && !["80", "443"].includes(url.port)) throw new Error("Only standard HTTP/HTTPS ports are supported.");

  const host = url.hostname.replace(/^\\[|\\]$/g, "");
  const family = isIP(host);
  const addresses = family ? [{ address: host }] : await lookup(host, { all: true, verbatim: true }).catch(() => []);
  if (!addresses.length || addresses.some(item => !isPublicAddress(item.address))) {
    throw new Error("That host is unavailable or resolves to a private/restricted network address.");
  }
  return url;
}

async function fetchDirectFile(input) {
  let url = await validateUrl(input);
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await fetch(url, {
      redirect: "manual",
      signal,
      headers: { "User-Agent": "OmniBot/1.0 (direct file download)" }
    });
    if (REDIRECTS.has(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (!location || hop === MAX_REDIRECTS) throw new Error("The link redirected too many times.");
      url = await validateUrl(new URL(location, url).toString());
      continue;
    }
    if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new Error("The download server returned HTTP " + response.status + "."); }
    if (!response.body) throw new Error("The server returned an empty response.");
    return response;
  }
  throw new Error("Too many redirects.");
}

function filenameFrom(response, url) {
  const disposition = response.headers.get("content-disposition") || "";
  let name = "";
  const encoded = disposition.match(/filename\\*=UTF-8''([^;]+)/i);
  const plain = disposition.match(/filename\\s*=\\s*"?([^";]+)"?/i);
  if (encoded) {
    try { name = decodeURIComponent(encoded[1]); } catch { name = encoded[1]; }
  } else if (plain) name = plain[1];
  if (!name) {
    const last = new URL(url).pathname.split("/").filter(Boolean).pop();
    try { name = last ? decodeURIComponent(last) : "download"; } catch { name = "download.bin"; }
  }
  name = path.basename(String(name).replace(/\\\\/g, "/")).replace(/[\\u0000-\\u001f\\u007f]/g, "").trim();
  name = name.replace(/[<>:"|?*]/g, "_").slice(0, 120);
  return name || "download.bin";
}

function formatSize(bytes) {
  if (bytes >= 1_000_000_000) return (bytes / 1_000_000_000).toFixed(2) + " GB";
  if (bytes >= 1_000_000) return (bytes / 1_000_000).toFixed(1) + " MB";
  return (bytes / 1_000).toFixed(1) + " KB";
}

function progressText(downloaded, total) {
  const current = (downloaded / 1_000_000).toFixed(1);
  if (total > 0) {
    const totalMb = (total / 1_000_000).toFixed(1);
    const percent = Math.min(100, (downloaded / total) * 100).toFixed(1);
    return `⬇️ *Downloading:* ${current} / ${totalMb} MB (${percent}%)`;
  }
  return `⬇️ *Downloaded:* ${current} MB (total size not provided by server)`;
}

async function splitIfNeeded(filePath, fileName, workDir, size) {
  if (size <= SPLIT_THRESHOLD_BYTES) return [{ filePath, fileName }];

  const extension = path.extname(fileName);
  const baseName = path.basename(fileName, extension);
  const totalParts = Math.ceil(size / PART_SIZE_BYTES);
  const parts = [];

  for (let index = 0; index < totalParts; index++) {
    const start = index * PART_SIZE_BYTES;
    const end = Math.min(size - 1, start + PART_SIZE_BYTES - 1);
    const partName = `${baseName}.part${String(index + 1).padStart(2, "0")}-of-${String(totalParts).padStart(2, "0")}${extension}`;
    const partPath = path.join(workDir, partName);
    await pipeline(
      createReadStream(filePath, { start, end }),
      createWriteStream(partPath, { flags: "wx" })
    );
    parts.push({ filePath: partPath, fileName: partName, size: end - start + 1 });
  }

  // Once all parts exist, remove the original to free runner disk space before uploads.
  await rm(filePath, { force: true });
  return parts;
}

export default {
  name: "download",
  aliases: [],
  category: "utility",
  description: "Download a direct file link and send it back to this chat",
  async execute({ sock, chat, msg, args, reply, isOwner, config, logger }) {
    const input = args.join(" ").trim();
    if (!input) return reply("📥 *How to use:* .download <direct download link>\\nExample: .download https://example.com/file.mp4\\n\\nThe file will be sent back to this chat.");
    if (!isOwner) return reply("🔒 For now, .download is owner-only because large downloads use GitHub Actions storage and bandwidth.");
    if (downloadInProgress) return reply("⏳ Another download is already running. Please wait until it finishes.");
    downloadInProgress = true;

    let workDir;
    let progressTimer;
    let statusMessage;
    let statusBusy = false;
    let statusEditingAvailable = true;
    let downloaded = 0;
    let totalBytes = 0;

    const updateStatus = async (text, { log = false } = {}) => {
      if (log) logger?.info?.({ downloadedBytes: downloaded, totalBytes }, text);
      if (!statusMessage?.key?.id || !statusEditingAvailable || statusBusy) return;
      statusBusy = true;
      try {
        await sock.sendMessage(chat, { text, edit: statusMessage.key });
      } catch (error) {
        statusEditingAvailable = false;
        logger?.warn?.({ err: error }, "WhatsApp progress-message editing is unavailable; continuing with Actions logs");
      } finally {
        statusBusy = false;
      }
    };

    try {
      const maxMb = Math.min(Math.max(Number(config?.maxDownloadMb) || 4096, 1), 4096);
      const maxBytes = maxMb * 1024 * 1024;
      statusMessage = await sock.sendMessage(chat, {
        text: "⏬ *Download started*\\nI'm fetching the direct link on this GitHub Actions runner. Progress will update about every 10 seconds."
      }, { quoted: msg });

      const response = await fetchDirectFile(input);
      totalBytes = Number(response.headers.get("content-length") || 0);
      if (totalBytes > maxBytes) {
        await response.body.cancel().catch(() => {});
        throw new Error("That file is " + formatSize(totalBytes) + ", above the current " + maxMb + " MB limit.");
      }
      const mimeType = (response.headers.get("content-type") || "application/octet-stream").split(";")[0].trim().toLowerCase();
      if (mimeType === "text/html" || mimeType === "application/json") {
        await response.body.cancel().catch(() => {});
        throw new Error("The link returned a web page or JSON response, not a direct file. Use a link that starts the file download.");
      }

      workDir = await mkdtemp(path.join(config.tempDir, "omnibot-download-"));
      const fileName = filenameFrom(response, input);
      const filePath = path.join(workDir, fileName);
      const limiter = new Transform({
        transform(chunk, encoding, callback) {
          downloaded += chunk.length;
          if (downloaded > maxBytes) return callback(new Error("The file exceeded the " + maxMb + " MB download limit."));
          callback(null, chunk);
        }
      });

      progressTimer = setInterval(() => {
        const line = progressText(downloaded, totalBytes);
        void updateStatus(line, { log: true });
      }, PROGRESS_INTERVAL_MS);
      progressTimer.unref?.();

      await pipeline(Readable.fromWeb(response.body), limiter, createWriteStream(filePath, { flags: "wx" }));
      clearInterval(progressTimer);
      progressTimer = undefined;
      if (!downloaded) throw new Error("The server returned an empty file.");

      const fileStat = await stat(filePath);
      const parts = await splitIfNeeded(filePath, fileName, workDir, fileStat.size);
      if (parts.length > 1) {
        await updateStatus(`✅ *Download complete:* ${formatSize(fileStat.size)}\\n✂️ Split into ${parts.length} parts (up to 1 GB each). Starting WhatsApp uploads...`, { log: true });
      } else {
        await updateStatus(`✅ *Download complete:* ${formatSize(fileStat.size)}\\n📤 Sending ${fileName} to this chat now...`, { log: true });
      }

      for (let index = 0; index < parts.length; index++) {
        const part = parts[index];
        const partCaption = parts.length > 1
          ? `📥 *OmniBot file part ${index + 1}/${parts.length}*\\n📄 ${part.fileName}\\n📦 ${formatSize(part.size)}\\nCombine the parts in order to reconstruct the original file.`
          : `📥 *Downloaded by OmniBot*\\n📄 ${part.fileName}\\n📦 ${formatSize(part.size)}`;

        await updateStatus(`📤 *Uploading to WhatsApp:* part ${index + 1}/${parts.length}\\n📦 ${formatSize(part.size)}\\nBaileys does not expose reliable byte-by-byte upload progress, so I'll confirm each part when it finishes.`, { log: true });

        await sock.sendMessage(chat, {
          document: { url: part.filePath },
          mimetype: mimeType || "application/octet-stream",
          fileName: part.fileName,
          caption: partCaption
        }, { quoted: msg, mediaUploadTimeoutMs: 60 * 60 * 1000 });

        await updateStatus(`✅ *Sent part ${index + 1}/${parts.length}*\\n${parts.length > 1 ? "Continuing with the next part..." : "Your file has been delivered."}`, { log: true });
      }

      logger?.info?.({ fileName, bytes: fileStat.size, parts: parts.length, chat }, "Direct download sent");
    } catch (error) {
      logger?.error?.({ err: error, chat }, "Direct download failed");
      await reply("❌ *Download failed*\\n" + String(error?.message || "Unknown error").slice(0, 220));
    } finally {
      if (progressTimer) clearInterval(progressTimer);
      if (workDir) await rm(workDir, { recursive: true, force: true }).catch(error =>
        logger?.warn?.({ err: error }, "Could not remove temporary download")
      );
      downloadInProgress = false;
    }
  }
};
