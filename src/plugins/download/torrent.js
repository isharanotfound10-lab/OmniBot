import { spawn } from "node:child_process";
import { downloadMediaMessage } from "@whiskeysockets/baileys";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import path from "node:path";
import { tmpdir } from "node:os";

const MAX_FILE_BYTES = Math.floor(1.8 * 1024 * 1024 * 1024);
const PART_FILE_BYTES = Math.floor(1.7 * 1024 * 1024 * 1024);

function normalizeSource(value) {
  const input = String(value || "").trim();
  if (/^[a-f0-9]{40}$/i.test(input)) {
    return "magnet:?xt=urn:btih:" + input.toLowerCase();
  }
  if (/^magnet:\?/i.test(input)) return input;
  let url;
  try { url = new URL(input); } catch { throw new Error("Send a magnet link, a 40-character info hash, or a direct .torrent URL."); }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("Only magnet links and HTTP(S) .torrent URLs are supported.");
  }
  return url.toString();
}

function walkFiles(directory) {
  return readdir(directory, { withFileTypes: true }).then(async entries => {
    const files = [];
    for (const entry of entries) {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) files.push(...await walkFiles(fullPath));
      else if (entry.isFile() && !entry.name.endsWith(".aria2") && entry.name !== "aria2.log") files.push(fullPath);
    }
    return files;
  });
}

async function splitLargeFile(filePath, outputDir, size) {
  const partCount = Math.ceil(size / PART_FILE_BYTES);
  const baseName = path.basename(filePath);
  const parts = [];
  for (let index = 0; index < partCount; index++) {
    const start = index * PART_FILE_BYTES;
    const end = Math.min(size - 1, start + PART_FILE_BYTES - 1);
    const partNumber = String(index + 1).padStart(3, "0");
    const partPath = path.join(outputDir, baseName + ".part" + partNumber);
    await pipeline(
      createReadStream(filePath, { start, end }),
      createWriteStream(partPath, { flags: "wx" })
    );
    parts.push({
      path: partPath,
      filename: path.basename(partPath),
      originalFilename: baseName,
      partNumber: index + 1,
      partCount
    });
  }
  return parts;
}

function parseSizeToBytes(value) {
  const match = String(value || "").match(/^([\d.]+)\s*([KMGT]?i?B)$/i);
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = match[2].toUpperCase();
  const powers = { B: 0, KB: 1, KIB: 1, MB: 2, MIB: 2, GB: 3, GIB: 3, TB: 4, TIB: 4 };
  const power = powers[unit];
  if (!Number.isFinite(amount) || power === undefined) return null;
  const base = unit.endsWith("IB") ? 1024 : 1000;
  return amount * Math.pow(base, power);
}

function formatBytes(value) {
  if (!Number.isFinite(value) || value < 0) return "unknown";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let size = value;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index++;
  }
  return size.toFixed(index === 0 ? 0 : 2) + " " + units[index];
}

function runAria2(source, outputDir, selectedIndex, onProgress) {
  return new Promise((resolve, reject) => {
    const args = [
      "--dir=" + outputDir,
      "--continue=true",
      "--file-allocation=none",
      "--seed-time=0",
      "--seed-ratio=0.0",
      // Keep a large peer pool available; the swarm and runner still determine actual throughput.
      "--bt-max-peers=256",
      // Do not disconnect otherwise-useful peers solely for falling below aria2's peer-speed threshold.
      "--bt-request-peer-speed-limit=0",
      "--enable-dht=true",
      "--enable-dht6=true",
      "--enable-peer-exchange=true",
      "--bt-enable-lpd=true",
      "--bt-tracker=udp://tracker.opentrackr.org:1337/announce,udp://tracker.openbittorrent.com:80/announce,udp://open.stealth.si:80/announce,udp://tracker.torrent.eu.org:451/announce,udp://exodus.desync.com:6969/announce,udp://tracker.moeking.me:6969/announce,udp://tracker.dler.org:6969/announce,udp://opentracker.i2p.rocks:6969/announce,https://tracker.tamersunion.org:443/announce",
      "--bt-tracker-connect-timeout=5",
      "--bt-tracker-timeout=10",
      "--disk-cache=256M",
      "--max-tries=10",
      "--retry-wait=2",
      "--connect-timeout=10",
      "--timeout=30",
      "--summary-interval=2",
      "--console-log-level=notice",
      "--show-console-readout=true",
      "--download-result=hide",
      "--enable-color=false",
      "--allow-overwrite=true",
      "--auto-file-renaming=false"
    ];
    if (selectedIndex !== null) args.push("--select-file=" + (selectedIndex + 1));
    args.push(source);

    let output = "";
    let buffer = "";
    const child = spawn("aria2c", args, { stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", chunk => {
      const value = chunk.toString();
      output += value;
      buffer += value;
      const lines = buffer.split(/[\r\n]+/);
      buffer = lines.pop() || "";
      for (const line of lines) {
        const match = line.match(/([^\s]+)\/([^\s(]+)\((\d+(?:\.\d+)?)%\)/);
        if (match) {
          onProgress?.({
            downloaded: parseSizeToBytes(match[1]),
            total: parseSizeToBytes(match[2]),
            percent: Number(match[3])
          });
        }
      }
    });
    child.stderr.on("data", chunk => {
      const value = chunk.toString();
      output += value;
      buffer += value;
      const lines = buffer.split(/[\r\n]+/);
      buffer = lines.pop() || "";
      for (const line of lines) {
        const match = line.match(/([^\s]+)\/([^\s(]+)\((\d+(?:\.\d+)?)%\)/);
        if (match) {
          onProgress?.({
            downloaded: parseSizeToBytes(match[1]),
            total: parseSizeToBytes(match[2]),
            percent: Number(match[3])
          });
        }
      }
    });
    child.on("error", error => {
      if (error.code === "ENOENT") reject(new Error("aria2 is not installed on this runner. The workflow must install aria2 before starting OmniBot."));
      else reject(error);
    });
    child.on("close", code => {
      if (code === 0) resolve(output);
      else {
        const detail = output.trim().split("\n").slice(-12).join("\n");
        reject(new Error((detail || "aria2 download failed with exit code " + code).slice(-1600)));
      }
    });
  });
}

async function editStatus(sock, chat, key, text) {
  if (!key) return;
  await sock.sendMessage(chat, { text, edit: key });
}

export default {
  name: "torrent",
  aliases: ["magnet", "tor"],
  category: "download",
  description: "Download a torrent or magnet link, optionally selecting one file",
  async execute({ args, reply, sock, chat, config, msg }) {
    const input = args.join(" ").trim();
    const selectionMatch = input.match(/\s+(\d+)\s*$/);
    const selectedIndex = selectionMatch ? Number(selectionMatch[1]) : null;
    const sourceText = selectionMatch ? input.slice(0, selectionMatch.index).trim() : input;
    const directDocument = msg?.message?.documentMessage;
    const quotedContext = msg?.message?.extendedTextMessage?.contextInfo
      || msg?.message?.imageMessage?.contextInfo
      || msg?.message?.videoMessage?.contextInfo;
    const quotedDocument = quotedContext?.quotedMessage?.documentMessage;
    const attachment = directDocument || quotedDocument;
    const attachmentName = attachment?.fileName || "";
    const isTorrentAttachment = Boolean(attachment &&
      (/\.torrent$/i.test(attachmentName) || /bittorrent|x-bittorrent/i.test(attachment.mimetype || "")));
    let source;
    try {
      if (!sourceText && !isTorrentAttachment) {
        throw new Error("Usage: .torrent <magnet link | info hash | .torrent URL> [file index], or send/reply to a .torrent file with caption .torrent");
      }
      source = sourceText ? normalizeSource(sourceText) : null;
      if (selectedIndex !== null && (!Number.isSafeInteger(selectedIndex) || selectedIndex < 0 || selectedIndex > 9999)) {
        throw new Error("File index must be a number from 0 to 9999.");
      }
    } catch (error) {
      return reply("ℹ️ " + error.message);
    }

    const workDir = await mkdtemp(path.join(config?.tempDir || tmpdir(), "omnibot-torrent-"));
    let statusKey;
    let lastPercent = -1;
    let lastEditAt = 0;
    let lastStatusText = "";
    let heartbeat;
    const updateStatus = async text => {
      if (text === lastStatusText) return;
      lastStatusText = text;
      lastEditAt = Date.now();
      try { await editStatus(sock, chat, statusKey, text); } catch {}
    };
    try {
      if (!source) {
        const mediaMessage = directDocument ? msg : {
          key: {
            remoteJid: chat,
            id: quotedContext?.stanzaId,
            participant: quotedContext?.participant
          },
          message: quotedContext?.quotedMessage
        };
        if (!mediaMessage?.message?.documentMessage) {
          throw new Error("Could not read the attached .torrent document.");
        }
        const declaredSize = Number(attachment.fileLength || 0);
        if (declaredSize > 10 * 1024 * 1024) {
          throw new Error("The .torrent file is unexpectedly large (maximum 10 MB).");
        }
        const torrentBytes = await downloadMediaMessage(mediaMessage, "buffer", {});
        if (!Buffer.isBuffer(torrentBytes) || !torrentBytes.length || torrentBytes.length > 10 * 1024 * 1024) {
          throw new Error("The attached .torrent file is empty or exceeds 10 MB.");
        }
        source = path.join(workDir, "input.torrent");
        await writeFile(source, torrentBytes);
      }

      const status = await reply(selectedIndex === null
        ? "🧲 Torrent added. Connecting to peers and downloading…"
        : "🧲 Torrent added. Downloading selected file #" + selectedIndex + "…");
      statusKey = status?.key;
      lastStatusText = "🧲 Torrent added. Waiting for aria2 to contact trackers and peers…";
      heartbeat = setInterval(() => {
        if (Date.now() - lastEditAt >= 25000) {
          void updateStatus("⏳ Torrent is still running, but aria2 has not reported progress yet. Checking trackers/peers…");
        }
      }, 10000);

      await runAria2(source, workDir, selectedIndex, async progress => {
        const now = Date.now();
        const percent = Number.isFinite(progress.downloaded) && Number.isFinite(progress.total) && progress.total > 0
          ? Math.min(100, (progress.downloaded / progress.total) * 100)
          : progress.percent;
        if (percent < lastPercent + 5 && now - lastEditAt < 5000) return;
        lastPercent = percent;
        const downloaded = formatBytes(progress.downloaded);
        const total = formatBytes(progress.total);
        const remaining = progress.downloaded !== null && progress.total !== null
          ? formatBytes(Math.max(0, progress.total - progress.downloaded))
          : "unknown";
        const percentText = Number.isFinite(percent)
          ? percent.toFixed(percent < 1 ? 2 : 1) + "%"
          : "unknown";
        await updateStatus(
          "📥 Torrent downloading…\\n" +
          downloaded + " / " + total + " (" + percentText + ")\\n" +
          "Remaining: " + remaining
        );
      });

      const files = (await walkFiles(workDir)).filter(file => path.resolve(file) !== path.resolve(source));
      if (!files.length) throw new Error("aria2 finished, but no downloaded files were found.");
      if (selectedIndex !== null && files.length > 1) {
        throw new Error("The selected-file download returned more than one file. Try another file index.");
      }

      const deliverable = [];
      for (const filePath of files) {
        const info = await stat(filePath);
        if (!info.size) continue;
        if (info.size > MAX_FILE_BYTES) {
          const parts = await splitLargeFile(filePath, workDir, info.size);
          deliverable.push(...parts);
        } else {
          deliverable.push({ path: filePath, filename: path.basename(filePath) });
        }
      }
      if (!deliverable.length) throw new Error("The torrent did not produce any non-empty files.");

      await editStatus(sock, chat, statusKey,
        "📤 Torrent download complete. Sending " + deliverable.length + (deliverable.length === 1 ? " file" : " files") + " to WhatsApp…");

      for (let index = 0; index < deliverable.length; index++) {
        const file = deliverable[index];
        const sent = await sock.sendMessage(chat, {
          document: { url: file.path },
          mimetype: "application/octet-stream",
          fileName: file.filename,
          caption: file.partNumber
            ? "🧩 Part " + file.partNumber + "/" + file.partCount + "\nOriginal file: " + file.originalFilename + "\nJoin all parts in order to restore the original file."
            : "🧲 " + file.filename
        }, { quoted: msg });
        if (!sent?.key?.id) throw new Error("WhatsApp did not confirm upload of " + file.filename + ".");
        await editStatus(sock, chat, statusKey,
          "📤 Sending torrent files… " + (index + 1) + "/" + deliverable.length);
      }

      await editStatus(sock, chat, statusKey, "✅ Torrent download and upload completed!");
    } catch (error) {
      const detail = String(error.message || "Unknown error").trim().slice(-900);
      try { await editStatus(sock, chat, statusKey, "❌ Torrent download failed.\n" + detail); }
      catch { await reply("❌ Torrent download failed.\n" + detail); }
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      await rm(workDir, { recursive: true, force: true });
    }
  }
};
