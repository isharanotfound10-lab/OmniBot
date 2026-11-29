import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { mkdtemp, rm, stat, rename } from "node:fs/promises";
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

async function fetchDirectFile(input, extraHeaders = {}) {
  let url = await validateUrl(input);
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await fetch(url, {
      redirect: "manual",
      signal,
      headers: { "User-Agent": "OmniBot/1.0 (direct file download)", ...extraHeaders }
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


const PARALLEL_RANGE_COUNT = 6;
const RANGE_MIN_SIZE_BYTES = 8 * 1024 * 1024;

async function downloadFileFast(input, workDir, filePath, maxBytes, onProgress) {
  const probe = await fetchDirectFile(input, { Range: "bytes=0-0" });
  const match = (probe.headers.get("content-range") || "").match(/^bytes 0-0\/(\d+)$/i);
  const total = match ? Number(match[1]) : 0;
  const supportsRanges = probe.status === 206 && total > 0;
  const mimeType = (probe.headers.get("content-type") || "application/octet-stream").split(";")[0].trim().toLowerCase();
  const fileName = filenameFrom(probe, probe.url || input);
  const etag = probe.headers.get("etag");
  const modified = probe.headers.get("last-modified");
  const finalUrl = probe.url || input;
  await probe.body?.cancel().catch(() => {});
  if (total > maxBytes) throw new Error("That file is " + formatSize(total) + ", above the current download limit.");
  if (mimeType === "text/html" || mimeType === "application/json") throw new Error("The link returned a web page or JSON response, not a direct file.");

  if (!supportsRanges || total < RANGE_MIN_SIZE_BYTES) {
    const response = await fetchDirectFile(input);
    const length = Number(response.headers.get("content-length") || 0);
    if (length > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new Error("That file is " + formatSize(length) + ", above the current download limit.");
    }
    const type = (response.headers.get("content-type") || mimeType).split(";")[0].trim().toLowerCase();
    if (type === "text/html" || type === "application/json") {
      await response.body?.cancel().catch(() => {});
      throw new Error("The link returned a web page or JSON response, not a direct file.");
    }
    let bytes = 0;
    const meter = new Transform({ transform(chunk, enc, cb) {
      bytes += chunk.length; onProgress(bytes, length);
      if (bytes > maxBytes) return cb(new Error("The file exceeded the download limit."));
      cb(null, chunk);
    }});
    await pipeline(Readable.fromWeb(response.body), meter, createWriteStream(filePath, { flags: "wx" }));
    return { fileName: filenameFrom(response, response.url || input), mimeType: type || "application/octet-stream", size: bytes, mode: "single connection (server does not support ranges or file is small)" };
  }

  const chunkSize = Math.ceil(total / PARALLEL_RANGE_COUNT);
  const chunks = [];
  for (let i = 0; i < PARALLEL_RANGE_COUNT; i++) {
    const start = i * chunkSize, end = Math.min(total - 1, start + chunkSize - 1);
    if (start <= end) chunks.push({ start, end, path: path.join(workDir, `range-${i}.tmp`) });
  }
  let bytesDownloaded = 0;
  try {
    const outcomes = await Promise.allSettled(chunks.map(async chunk => {
      const headers = { Range: `bytes=${chunk.start}-${chunk.end}` };
      if (etag) headers["If-Range"] = etag;
      else if (modified) headers["If-Range"] = modified;
      const response = await fetchDirectFile(input, headers);
      const expected = `bytes ${chunk.start}-${chunk.end}/${total}`;
      if (response.status !== 206 || (response.headers.get("content-range") || "").toLowerCase() !== expected.toLowerCase() || (response.url && response.url !== finalUrl)) {
        await response.body?.cancel().catch(() => {});
        throw new Error("The server did not return consistent byte ranges. Please retry the download.");
      }
      if (etag && response.headers.get("etag") && response.headers.get("etag") !== etag) {
        await response.body?.cancel().catch(() => {});
        throw new Error("The file changed during download. Please retry.");
      }
      const meter = new Transform({ transform(chunkData, enc, cb) {
        bytesDownloaded += chunkData.length; onProgress(bytesDownloaded, total);
        if (bytesDownloaded > maxBytes) return cb(new Error("The file exceeded the download limit."));
        cb(null, chunkData);
      }});
      await pipeline(Readable.fromWeb(response.body), meter, createWriteStream(chunk.path, { flags: "wx" }));
      const info = await stat(chunk.path);
      if (info.size !== chunk.end - chunk.start + 1) throw new Error("A download segment was incomplete. Please retry.");
    }));
    const failed = outcomes.find(item => item.status === "rejected");
    if (failed) throw failed.reason;
    const combined = Readable.from((async function* () {
      for (const chunk of chunks) {
        for await (const data of createReadStream(chunk.path)) yield data;
      }
    })());
    await pipeline(combined, createWriteStream(filePath, { flags: "wx" }));
    return { fileName, mimeType: mimeType || "application/octet-stream", size: total, mode: `${chunks.length} parallel connections` };
  } catch (error) {
    const reason = String(error?.message || "");
    const canFallback = /consistent byte ranges|file changed during download|segment was incomplete/i.test(reason);
    if (!canFallback) throw error;

    await Promise.all(chunks.map(chunk => rm(chunk.path, { force: true }).catch(() => {})));
    const response = await fetchDirectFile(input);
    const length = Number(response.headers.get("content-length") || 0);
    if (length > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new Error("That file is " + formatSize(length) + ", above the current download limit.");
    }
    const type = (response.headers.get("content-type") || mimeType).split(";")[0].trim().toLowerCase();
    if (type === "text/html" || type === "application/json") {
      await response.body?.cancel().catch(() => {});
      throw new Error("The link returned a web page or JSON response, not a direct file.");
    }
    let fallbackBytes = 0;
    const meter = new Transform({ transform(chunk, enc, cb) {
      fallbackBytes += chunk.length;
      onProgress(fallbackBytes, length || total);
      if (fallbackBytes > maxBytes) return cb(new Error("The file exceeded the download limit."));
      cb(null, chunk);
    }});
    await pipeline(Readable.fromWeb(response.body), meter, createWriteStream(filePath, { flags: "wx" }));
    return {
      fileName: filenameFrom(response, response.url || input),
      mimeType: type || mimeType || "application/octet-stream",
      size: fallbackBytes,
      mode: "single connection (parallel ranges were inconsistent)"
    };
  } finally {
    await Promise.all(chunks.map(chunk => rm(chunk.path, { force: true }).catch(() => {})));
  }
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
  description: "Download one or more direct file links sequentially and send them back to this chat",
  async execute({ sock, chat, msg, args, reply, isOwner, config, logger }) {
    const inputs = args.join(" ").split(",").map(value => value.trim()).filter(Boolean);
    if (!inputs.length) return reply("📥 *How to use:* .download <direct link 1>,<direct link 2>\nExample: .download https://example.com/file1.mp4,https://example.com/file2.mp4\n\nLinks are downloaded and sent one at a time.");
    if (inputs.length > 10) return reply("⚠️ You can queue up to 10 links in one .download command.");
    if (!isOwner) return reply("🔒 For now, .download is owner-only because large downloads use GitHub Actions storage and bandwidth.");
    if (downloadInProgress) return reply("⏳ Another download batch is already running. Please wait until it finishes.");
    downloadInProgress = true;

    let statusMessage;
    let statusBusy = false;
    let statusEditingAvailable = true;
    const updateStatus = async (text, logData = {}) => {
      logger?.info?.(logData, text);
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

    let succeeded = 0;
    const failures = [];
    try {
      statusMessage = await sock.sendMessage(chat, {
        text: `⏬ *Download batch started*\n📦 ${inputs.length} file(s) queued. I'll download and send them sequentially.`
      }, { quoted: msg });

      for (let index = 0; index < inputs.length; index++) {
        const input = inputs[index];
        let workDir;
        let progressTimer;
        let downloaded = 0;
        let totalBytes = 0;
        const itemLabel = `File ${index + 1}/${inputs.length}`;

        try {
          await updateStatus(`⏬ *${itemLabel}: Downloading*\n🔗 ${input.slice(0, 180)}\nProgress updates every 10 seconds.`, { file: index + 1, totalFiles: inputs.length });
          const maxMb = Math.min(Math.max(Number(config?.maxDownloadMb) || 4096, 1), 4096);
          const maxBytes = maxMb * 1024 * 1024;
          workDir = await mkdtemp(path.join(config.tempDir, "omnibot-download-"));
          const filePath = path.join(workDir, "download.tmp");

          progressTimer = setInterval(() => {
            const current = (downloaded / 1_000_000).toFixed(1);
            let line;
            if (totalBytes > 0) {
              const totalMb = (totalBytes / 1_000_000).toFixed(1);
              const percent = Math.min(100, (downloaded / totalBytes) * 100).toFixed(1);
              line = `⬇️ *${itemLabel}: ${current} / ${totalMb} MB (${percent}%)*`;
            } else {
              line = `⬇️ *${itemLabel}: ${current} MB downloaded*`;
            }
            void updateStatus(line, { file: index + 1, downloadedBytes: downloaded, totalBytes });
          }, PROGRESS_INTERVAL_MS);
          progressTimer.unref?.();

          const result = await downloadFileFast(input, workDir, filePath, maxBytes, (current, total) => {
            downloaded = current;
            totalBytes = total;
          });
          clearInterval(progressTimer);
          progressTimer = undefined;
          if (!result.size) throw new Error("The server returned an empty file.");

          const fileName = result.fileName;
          const mimeType = result.mimeType;
          const finalPath = path.join(workDir, fileName);
          await rename(filePath, finalPath);
          const fileStat = await stat(finalPath);
          const parts = await splitIfNeeded(finalPath, fileName, workDir, fileStat.size);
          await updateStatus(`✅ *${itemLabel}: Download complete*\n📦 ${formatSize(fileStat.size)}\n⚡ Method: ${result.mode}\n${parts.length > 1 ? `✂️ Split into ${parts.length} parts. Sending now...` : "📤 Sending to WhatsApp now..."}`, { file: index + 1, bytes: fileStat.size, parts: parts.length, mode: result.mode });

          for (let partIndex = 0; partIndex < parts.length; partIndex++) {
            const part = parts[partIndex];
            const partCaption = parts.length > 1
              ? `📥 *OmniBot file part ${partIndex + 1}/${parts.length}*\n📄 ${part.fileName}\n📦 ${formatSize(part.size)}\nCombine the parts in order to reconstruct the original file.`
              : `📥 *Downloaded by OmniBot*\n📄 ${part.fileName}\n📦 ${formatSize(part.size)}`;

            await updateStatus(`📤 *${itemLabel}: Uploading part ${partIndex + 1}/${parts.length}*\n📦 ${formatSize(part.size)}\nI'll confirm each part when it finishes uploading.`, { file: index + 1, part: partIndex + 1, totalParts: parts.length });
            await sock.sendMessage(chat, {
              document: { url: part.filePath },
              mimetype: mimeType || "application/octet-stream",
              fileName: part.fileName,
              caption: partCaption
            }, { quoted: msg, mediaUploadTimeoutMs: 60 * 60 * 1000 });
            await updateStatus(`✅ *${itemLabel}: Sent part ${partIndex + 1}/${parts.length}*`, { file: index + 1, part: partIndex + 1, totalParts: parts.length });
          }

          succeeded++;
          logger?.info?.({ fileName, bytes: fileStat.size, parts: parts.length, chat, fileIndex: index + 1 }, "Direct download sent");
        } catch (error) {
          const reason = String(error?.message || "Unknown error").slice(0, 220);
          failures.push({ index: index + 1, reason });
          logger?.error?.({ err: error, chat, fileIndex: index + 1 }, "Direct download failed; continuing with next link");
          await updateStatus(`❌ *${itemLabel} failed*\n${reason}\n⏭️ Moving to the next link...`, { file: index + 1, failed: true });
        } finally {
          if (progressTimer) clearInterval(progressTimer);
          if (workDir) await rm(workDir, { recursive: true, force: true }).catch(error =>
            logger?.warn?.({ err: error }, "Could not remove temporary download")
          );
        }
      }

      const summary = `🏁 *Download batch finished*\n✅ Successful: ${succeeded}/${inputs.length}\n❌ Failed: ${failures.length}/${inputs.length}`;
      await updateStatus(summary, { succeeded, failed: failures.length, total: inputs.length });
      if (failures.length) {
        const details = failures.map(item => `• Link ${item.index}: ${item.reason}`).join("\n");
        await reply(summary + "\n\n" + details.slice(0, 1200));
      }
    } finally {
      downloadInProgress = false;
    }
  }
};
