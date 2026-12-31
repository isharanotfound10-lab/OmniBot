import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sessionKey, storeSession } from "../../core/reply-session.js";

const helper = fileURLToPath(new URL("../../../scripts/hentaiprn.py", import.meta.url));
const fastDownloader = fileURLToPath(new URL("../../../scripts/direct_file_downloader.py", import.meta.url));
const pending = new Map();
const active = new Set();
const TTL = 20 * 60 * 1000;
const keyFor = ctx => ctx.chat + ":" + (ctx.senderJid || ctx.sender || ctx.chat);
const extractUrl = value => (value.match(/https?:\/\/[^\s<>\]]+/i)?.[0] || "").replace(/[),.]+$/, "");

function runHelper(mode, input, screenshotPath) {
  return new Promise((resolve, reject) => {
    const args = mode === "search" ? [helper, "search", input, screenshotPath] : [helper, "resolve", input];
    const child = spawn("python3", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => stdout += chunk.toString());
    child.stderr.on("data", chunk => stderr += chunk.toString());
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) return reject(new Error((stderr || stdout || "HentaiPRN helper failed").trim().slice(-900)));
      try { resolve(JSON.parse(stdout)); }
      catch { reject(new Error("HentaiPRN helper returned invalid JSON.")); }
    });
  });
}

function runFastDownload(url, outputDir, referer, onProgress) {
  return new Promise((resolve, reject) => {
    const args = [fastDownloader, url, "-o", outputDir, "--connections", "128"];
    if (referer) args.push("--referer", referer);
    const child = spawn("python3", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", buffer = "";
    child.stdout.on("data", chunk => {
      const value = chunk.toString();
      stdout += value;
      buffer += value;
      const lines = buffer.split(/[\r\n]+/);
      buffer = lines.pop() || "";
      for (const line of lines) {
        if (line.startsWith("PROGRESS:")) {
          const [, percent, done, total] = line.split(":");
          onProgress?.(Number(percent), Number(done), Number(total));
        }
      }
    });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", code => {
      const resultLine = stdout.split(/[\r\n]+/).find(line => line.startsWith("RESULT:"));
      let result = null;
      if (resultLine) {
        try { result = JSON.parse(resultLine.slice(7)); } catch {}
      }
      if (code !== 0 || !result?.path) {
        return reject(new Error((stderr || stdout || "Fast downloader did not return a saved file.").trim().slice(-1000)));
      }
      resolve(result);
    });
  });
}

async function deleteMessage(sock, chat, key) {
  if (!key) return;
  try { await sock.sendMessage(chat, { delete: key }); } catch {}
}

function formatBytes(value) {
  if (!Number.isFinite(value) || value <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = value, index = 0;
  while (size >= 1024 && index < units.length - 1) { size /= 1024; index++; }
  return size.toFixed(index === 0 ? 0 : 1) + " " + units[index];
}

function menu(results) {
  const value = ["🔎 HentaiPRN — search results", "", ...results.map((item, i) => (i + 1) + ". " + item.title), "", "Reply to this message with a number to get the direct video link.", "Selection expires in 20 minutes."].join("\n");
  if (value.length > 64000) throw new Error("Search results exceed WhatsApp's message limit.");
  return value;
}

export default {
  name: "hprn",
  aliases: [],
  category: "download",
  description: "Search HentaiPRN and return a selected video's direct MP4 link",
  async execute(ctx) {
    const { args, reply, sock, chat, config, msg } = ctx;
    const input = args.join(" ").trim();
    const fallback = keyFor(ctx);
    const replyKey = sessionKey(ctx, fallback);
    const current = pending.get(replyKey);

    if (args[0]?.toLowerCase() === "reply" || /^\d+$/.test(args[0] || "")) {
      if (!current || Date.now() - current.createdAt > TTL) {
        pending.delete(replyKey);
        return reply("⌛ HentaiPRN selection expired. Search again with .hprn <query>.");
      }
      const answer = (args[0]?.toLowerCase() === "reply" ? args.slice(1) : args).join(" ").trim();
      if (!/^\d+$/.test(answer)) return reply("❌ Reply with a result number.");
      const selected = current.results[Number(answer) - 1];
      if (!selected) return reply("❌ Choose a number from 1 to " + current.results.length + ".");
      if (active.has(fallback)) return reply("⏳ Your HentaiPRN task is already running.");
      active.add(fallback);
      let processMessage = await sock.sendMessage(chat, { text: "🔎 HentaiPRN — extracting the direct video source…" });
      await deleteMessage(sock, chat, msg?.key);
      let latestProgressText = "";
      let lastRenderedText = "🔎 HentaiPRN — extracting the direct video source…";
      let progressBusy = false;
      const renderProgress = async text => {
        if (!processMessage?.key || progressBusy) return;
        progressBusy = true;
        try {
          await sock.sendMessage(chat, { text, edit: processMessage.key });
          lastRenderedText = text;
        } catch (error) {
          console.error("HentaiPRN progress edit failed:", error);
        } finally {
          progressBusy = false;
        }
      };
      const updateProgress = text => {
        latestProgressText = text;
        return Promise.resolve();
      };
      const progressTimer = setInterval(() => {
        if (latestProgressText && latestProgressText !== lastRenderedText) {
          void renderProgress(latestProgressText);
        }
      }, 5000);
      let sentSuccessfully = false;
      try {
        await updateProgress("🔎 HentaiPRN — extracting the direct video source…");
        const data = await runHelper("resolve", selected.url);
        const direct = new URL(data.url);
        if (direct.protocol !== "https:" || !/(^|\.)hentaiprn\.(xyz|com)$/i.test(direct.hostname) || !/\.mp4$/i.test(direct.pathname)) {
          throw new Error("The page did not return a valid HentaiPRN MP4 source.");
        }
        const workDir = await mkdtemp(path.join(config.tempDir, "hprn-video-"));
        try {
          await updateProgress("⬇️ HentaiPRN — downloading video (128 connections)…");
          let lastShownPercent = -1;
          const downloaded = await runFastDownload(direct.href, workDir, selected.url, (percent, done, total) => {
            if (total > 0 && (percent === 100 || percent >= lastShownPercent + 2)) {
              lastShownPercent = percent;
              void updateProgress("⬇️ HentaiPRN — downloading: " + percent + "% (" + formatBytes(done) + " / " + formatBytes(total) + ")");
            } else if (!total && done > 0) {
              void updateProgress("⬇️ HentaiPRN — downloaded " + formatBytes(done) + "…");
            }
          });
          const info = await stat(downloaded.path);
          if (!info.size || info.size !== downloaded.size) throw new Error("Downloaded MP4 size check failed.");
          clearInterval(progressTimer);
          await renderProgress("📤 HentaiPRN — download complete. Uploading file to WhatsApp…");
          const sent = await sock.sendMessage(chat, {
            document: { url: downloaded.path },
            mimetype: "video/mp4",
            fileName: downloaded.filename,
            caption: "📁 " + downloaded.filename
          });
          if (!sent?.key?.id) throw new Error("WhatsApp did not confirm that the file was sent.");
          sentSuccessfully = true;
        } finally {
          await rm(workDir, { recursive: true, force: true });
        }
      } catch (error) {
        clearInterval(progressTimer);
        await renderProgress("❌ HentaiPRN download failed.\n" + String(error.message || error).slice(0, 700));
      } finally {
        clearInterval(progressTimer);
        active.delete(fallback);
        if (sentSuccessfully) await deleteMessage(sock, chat, processMessage?.key);
      }
      return;
    }

    if (!input) return reply("ℹ️ Usage: .hprn <search words> or .hprn <HentaiPRN video-page URL>");
    const url = extractUrl(input);
    if (url) {
      let parsed;
      try { parsed = new URL(url); } catch { return reply("❌ Please provide a valid HentaiPRN URL."); }
      if (parsed.protocol !== "https:" || !/(^|\.)hentaiprn\.com$/i.test(parsed.hostname) || parsed.pathname === "/") {
        return reply("❌ Only HTTPS HentaiPRN video-page URLs are supported.");
      }
      if (active.has(fallback)) return reply("⏳ Your HentaiPRN task is already running.");
      active.add(fallback);
      try {
        const data = await runHelper("resolve", url);
        const direct = new URL(data.url);
        if (direct.protocol !== "https:" || !/(^|\.)hentaiprn\.(xyz|com)$/i.test(direct.hostname) || !/\.mp4$/i.test(direct.pathname)) {
          throw new Error("The page did not return a valid HentaiPRN MP4 source.");
        }
        const workDir = await mkdtemp(path.join(config.tempDir, "hprn-video-"));
        try {
          const downloaded = await runFastDownload(direct.href, workDir, url);
          const info = await stat(downloaded.path);
          if (!info.size || info.size !== downloaded.size) throw new Error("Downloaded MP4 size check failed.");
          await sock.sendMessage(chat, {
            document: { url: downloaded.path },
            mimetype: "video/mp4",
            fileName: downloaded.filename,
            caption: "📁 " + downloaded.filename
          }, { quoted: msg });
          await reply("✅ HentaiPRN video downloaded with requests and sent as a document.");
        } finally {
          await rm(workDir, { recursive: true, force: true });
        }
      } catch (error) {
        const message = "❌ HentaiPRN link extraction failed.\n" + String(error.message || error).slice(0, 700);
        await reply(message);
      } finally { active.delete(fallback); }
      return;
    }

    if (active.has(fallback)) return reply("⏳ Your HentaiPRN search is already running.");
    active.add(fallback);
    const workDir = await mkdtemp(path.join(config.tempDir, "hprn-search-"));
    let status;
    try {
      try { status = await reply("🔎 Searching HentaiPRN for: " + input); } catch {}
      const screenshotPath = path.join(workDir, "hentaiprn-results.png");
      const data = await runHelper("search", input, screenshotPath);
      if (!data.results?.length) {
        const message = "❌ No matching HentaiPRN videos found.";
        if (status?.key) await sock.sendMessage(chat, { text: message, edit: status.key });
        else await reply(message);
        return;
      }
      const screenshot = await readFile(data.screenshot || screenshotPath);
      await sock.sendMessage(chat, { image: screenshot, caption: "🔎 HentaiPRN — search results screenshot" });
      const prompt = await sock.sendMessage(chat, { text: menu(data.results) });
      if (status?.key) { try { await sock.sendMessage(chat, { delete: status.key }); } catch {} }
      storeSession(pending, fallback, prompt?.key, { query: input, results: data.results, promptKey: prompt?.key, createdAt: Date.now() });
    } catch (error) {
      const message = "❌ HentaiPRN search failed.\n" + String(error.message || error).slice(0, 700);
      if (status?.key) await sock.sendMessage(chat, { text: message, edit: status.key });
      else await reply(message);
    } finally {
      await rm(workDir, { recursive: true, force: true });
      active.delete(fallback);
    }
  }
};
