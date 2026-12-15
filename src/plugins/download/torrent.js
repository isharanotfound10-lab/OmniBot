import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";

const MAX_FILE_BYTES = Math.floor(1.8 * 1024 * 1024 * 1024);
const pending = new Map();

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
      else if (entry.isFile() && !entry.name.endsWith(".aria2") && !entry.endsWith?.(".torrent")) files.push(fullPath);
    }
    return files;
  });
}

function runAria2(source, outputDir, selectedIndex, onProgress) {
  return new Promise((resolve, reject) => {
    const args = [
      "--dir=" + outputDir,
      "--continue=true",
      "--file-allocation=none",
      "--seed-time=0",
      "--bt-stop-timeout=30",
      "--bt-max-peers=40",
      "--max-tries=5",
      "--retry-wait=5",
      "--connect-timeout=30",
      "--timeout=60",
      "--summary-interval=2",
      "--console-log-level=warn",
      "--show-console-readout=true",
      "--download-result=hide",
      "--enable-color=false",
      "--allow-overwrite=true",
      "--auto-file-renaming=false"
    ];
    if (selectedIndex !== null) args.push("--select-file=" + (selectedIndex + 1));
    args.push(source);

    const child = spawn("aria2c", args, { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let buffer = "";
    child.stdout.on("data", chunk => {
      const value = chunk.toString();
      output += value;
      buffer += value;
      const lines = buffer.split(/[\r\n]+/);
      buffer = lines.pop() || "";
      for (const line of lines) {
        const match = line.match(/\((\d+(?:\.\d+)?)%\)/);
        if (match) onProgress?.(Number(match[1]));
      }
    });
    child.stderr.on("data", chunk => {
      const value = chunk.toString();
      output += value;
      buffer += value;
      const lines = buffer.split(/[\r\n]+/);
      buffer = lines.pop() || "";
      for (const line of lines) {
        const match = line.match(/\((\d+(?:\.\d+)?)%\)/);
        if (match) onProgress?.(Number(match[1]));
      }
    });
    child.on("error", error => {
      if (error.code === "ENOENT") reject(new Error("aria2 is not installed on this runner. The workflow must install aria2 before starting OmniBot."));
      else reject(error);
    });
    child.on("close", code => {
      if (code === 0) resolve(output);
      else reject(new Error((output.trim().split("\n").slice(-5).join("\n") || "aria2 download failed with exit code " + code).slice(-1000)));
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
    let source;
    try {
      if (!sourceText) throw new Error("Usage: .torrent <magnet link | info hash | .torrent URL> [file index]");
      source = normalizeSource(sourceText);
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
    try {
      const status = await reply(selectedIndex === null
        ? "🧲 Torrent added. Connecting to peers and downloading…"
        : "🧲 Torrent added. Downloading selected file #" + selectedIndex + "…");
      statusKey = status?.key;

      await runAria2(source, workDir, selectedIndex, async percent => {
        const now = Date.now();
        if (percent < lastPercent + 5 && now - lastEditAt < 5000) return;
        lastPercent = percent;
        lastEditAt = now;
        try {
          await editStatus(sock, chat, statusKey, "📥 Torrent downloading… " + percent.toFixed(1) + "%");
        } catch {}
      });

      const files = (await walkFiles(workDir)).filter(file => !file.endsWith(".torrent"));
      if (!files.length) throw new Error("aria2 finished, but no downloaded files were found.");
      if (selectedIndex !== null && files.length > 1) {
        throw new Error("The selected-file download returned more than one file. Try another file index.");
      }

      const deliverable = [];
      for (const filePath of files) {
        const info = await stat(filePath);
        if (!info.size) continue;
        if (info.size > MAX_FILE_BYTES) {
          throw new Error(path.basename(filePath) + " exceeds the 1.8 GB per-file WhatsApp upload limit.");
        }
        deliverable.push({ path: filePath, filename: path.basename(filePath) });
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
          caption: "🧲 " + file.filename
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
      await rm(workDir, { recursive: true, force: true });
    }
  }
};
