import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { Readable, Transform } from "node:stream";
import path from "node:path";

let downloadInProgress = false;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;
const REQUEST_TIMEOUT_MS = 60 * 60 * 1000;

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
    // Only allow globally routable IPv6 unicast (2000::/3).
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

  const host = url.hostname.replace(/^\[|\]$/g, "");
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
  const encoded = disposition.match(/filename\*=UTF-8''([^;]+)/i);
  const plain = disposition.match(/filename\s*=\s*"?([^";]+)"?/i);
  if (encoded) {
    try { name = decodeURIComponent(encoded[1]); } catch { name = encoded[1]; }
  } else if (plain) name = plain[1];
  if (!name) {
    const last = new URL(url).pathname.split("/").filter(Boolean).pop();
    try { name = last ? decodeURIComponent(last) : "download"; } catch { name = "download.bin"; }
  }
  name = path.basename(String(name).replace(/\\/g, "/")).replace(/[\u0000-\u001f\u007f]/g, "").trim();
  name = name.replace(/[<>:"|?*]/g, "_").slice(0, 120);
  return name || "download.bin";
}

function formatSize(bytes) {
  if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(2) + " GB";
  if (bytes >= 1024 ** 2) return (bytes / 1024 ** 2).toFixed(1) + " MB";
  return (bytes / 1024).toFixed(1) + " KB";
}

export default {
  name: "download",
  aliases: [],
  category: "utility",
  description: "Download a direct file link and send it back to this chat",
  async execute({ sock, chat, msg, args, reply, isOwner, config, logger }) {
    const input = args.join(" ").trim();
    if (!input) return reply("📥 *How to use:* .download <direct download link>\nExample: .download https://example.com/file.mp4\n\nThe file will be sent back to this chat.");
    if (!isOwner) return reply("🔒 For now, .download is owner-only because large downloads use GitHub Actions storage and bandwidth.");
    if (downloadInProgress) return reply("⏳ Another download is already running. Please wait until it finishes.");
    downloadInProgress = true;

    let workDir;
    try {
      const maxMb = Math.min(Math.max(Number(config?.maxDownloadMb) || 1800, 1), 1800);
      const maxBytes = maxMb * 1024 * 1024;
      const status = await sock.sendMessage(chat, {
        text: "⏬ *Download started*\nI'm fetching the direct link on this GitHub Actions runner. I'll send the file here when it's ready."
      }, { quoted: msg });

      const response = await fetchDirectFile(input);
      const contentLength = Number(response.headers.get("content-length") || 0);
      if (contentLength > maxBytes) { await response.body.cancel().catch(() => {}); throw new Error("That file is " + formatSize(contentLength) + ", above the current " + maxMb + " MB limit."); }
      const mimeType = (response.headers.get("content-type") || "application/octet-stream").split(";")[0].trim().toLowerCase();
      if (mimeType === "text/html" || mimeType === "application/json") {
        await response.body.cancel().catch(() => {});
        throw new Error("The link returned a web page or JSON response, not a direct file. Use a link that starts the file download.");
      }

      workDir = await mkdtemp(path.join(config.tempDir, "omnibot-download-"));
      const fileName = filenameFrom(response, input);
      const filePath = path.join(workDir, fileName);
      let downloaded = 0;
      const limiter = new Transform({
        transform(chunk, encoding, callback) {
          downloaded += chunk.length;
          if (downloaded > maxBytes) return callback(new Error("The file exceeded the " + maxMb + " MB download limit."));
          callback(null, chunk);
        }
      });
      await pipeline(Readable.fromWeb(response.body), limiter, createWriteStream(filePath, { flags: "wx" }));
      if (!downloaded) throw new Error("The server returned an empty file.");

      const fileStat = await stat(filePath);
      await sock.sendMessage(chat, {
        text: "📤 *Download complete!*\n📄 " + fileName + "\n📦 " + formatSize(fileStat.size) + "\nSending it to this chat now..."
      }, { quoted: msg });

      await sock.sendMessage(chat, {
        document: { url: filePath },
        mimetype: mimeType || "application/octet-stream",
        fileName,
        caption: "📥 *Downloaded by OmniBot*\n📄 " + fileName + "\n📦 " + formatSize(fileStat.size)
      }, { quoted: msg, mediaUploadTimeoutMs: 60 * 60 * 1000 });

      logger?.info?.({ fileName, bytes: fileStat.size, chat }, "Direct download sent");
    } catch (error) {
      logger?.error?.({ err: error, chat }, "Direct download failed");
      await reply("❌ *Download failed*\n" + String(error?.message || "Unknown error").slice(0, 220));
    } finally {
      if (workDir) await rm(workDir, { recursive: true, force: true }).catch(error =>
        logger?.warn?.({ err: error }, "Could not remove temporary download")
      );
      downloadInProgress = false;
    }
  }
};
