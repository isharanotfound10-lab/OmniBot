import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sessionKey, storeSession } from "../../core/reply-session.js";

const searchScript = fileURLToPath(new URL("../../../scripts/cporn_search.py", import.meta.url));
const extractScript = fileURLToPath(new URL("../../../scripts/cporn_extract.py", import.meta.url));
const grabnwatchScript = fileURLToPath(new URL("../../../scripts/cporn_grabnwatch.py", import.meta.url));
const directDownloader = fileURLToPath(new URL("../../../scripts/direct_file_downloader.py", import.meta.url));
const pending = new Map();
const qualityPending = new Map();
const active = new Set();
const TTL = 20 * 60 * 1000;
const MAX_UPLOAD_BYTES = 2_000_000_000;
const fallbackKey = ctx => ctx.chat + ":" + (ctx.senderJid || ctx.sender || ctx.chat);

function runProcess(command, args, onLine, onErrorLine) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", buffer = "";
    child.stdout.on("data", chunk => {
      const value = chunk.toString();
      stdout += value;
      buffer += value;
      const lines = buffer.split(/[\r\n]+/);
      buffer = lines.pop() || "";
      for (const line of lines) onLine?.(line);
    });
    let errorBuffer = "";
    child.stderr.on("data", chunk => {
      const value = chunk.toString();
      stderr += value;
      errorBuffer += value;
      const lines = errorBuffer.split(/[\r\n]+/);
      errorBuffer = lines.pop() || "";
      for (const line of lines) onErrorLine?.(line);
    });
    child.on("error", reject);
    child.on("close", code => code === 0
      ? resolve(stdout)
      : reject(new Error((stderr || stdout || command + " failed with code " + code).trim().slice(-1100))));
  });
}

async function removeMessage(sock, chat, key) {
  if (key) try { await sock.sendMessage(chat, { delete: key }); } catch {}
}

function formatBytes(value) {
  if (!Number.isFinite(value) || value <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = value, index = 0;
  while (size >= 1024 && index < units.length - 1) { size /= 1024; index++; }
  return size.toFixed(index ? 1 : 0) + " " + units[index];
}

function extractUrl(input) {
  return (input.match(/https?:\/\/[^\s<>\]]+/i)?.[0] || "").replace(/[),.]+$/, "");
}

function menu(data) {
  return [
    "🔎 CPORN — search results",
    "",
    ...data.results.map((item, index) => (index + 1) + ". " + item.title + (item.duration ? " [" + item.duration + "]" : "")),
    "",
    "Reply to this message with a result number to download it.",
    "Selection expires after 20 minutes."
  ].join("\n");
}

async function search(query, screenshot) {
  const output = await runProcess("python3", [searchScript, query, screenshot]);
  try { return JSON.parse(output); }
  catch { throw new Error("CPORN search returned invalid JSON."); }
}

async function getGrabnWatchQualities(url, screenshotPath, onAttempt) {
  const output = await runProcess("python3", [grabnwatchScript, url, "--screenshot", screenshotPath], undefined, line => {
    if (line.startsWith("CPORN_GRAB_PROGRESS:")) onAttempt?.(line.slice(20));
  });
  try { return JSON.parse(output).qualities || []; }
  catch { throw new Error("GrabnWatch returned invalid quality data."); }
}

async function extractGrabnWatchUrl(url, quality, screenshotPath, onAttempt) {
  const output = await runProcess("python3", [grabnwatchScript, url, "--quality", quality, "--screenshot", screenshotPath], undefined, line => {
    if (line.startsWith("CPORN_GRAB_PROGRESS:")) onAttempt?.(line.slice(20));
  });
  const value = output.split(/\r?\n/).find(line => line.startsWith("DIRECT_URL:"))?.slice(11).trim();
  if (!value) throw new Error("GrabnWatch did not return a direct video URL.");
  return value;
}

function startGrabnWatchSession(url, screenshotPath, onAttempt) {
  const child = spawn("python3", [grabnwatchScript, url, "--interactive", "--screenshot", screenshotPath], { stdio: ["pipe", "pipe", "pipe"] });
  let buffer = "", stderr = "", qualityResolve, qualityReject, urlResolve, urlReject;
  const qualitiesReady = new Promise((resolve, reject) => { qualityResolve = resolve; qualityReject = reject; });
  const directUrlReady = new Promise((resolve, reject) => { urlResolve = resolve; urlReject = reject; });
  child.stdout.on("data", chunk => {
    buffer += chunk.toString();
    const lines = buffer.split(/[\r\n]+/);
    buffer = lines.pop() || "";
    for (const line of lines) {
      if (line.startsWith("QUALITIES:")) {
        try { qualityResolve(JSON.parse(line.slice("QUALITIES:".length))); }
        catch (error) { qualityReject(error); }
      } else if (line.startsWith("DIRECT_URL:")) {
        urlResolve(line.slice(11).trim());
      }
    }
  });
  child.stderr.on("data", chunk => {
    const value = chunk.toString();
    stderr = (stderr + value).slice(-3000);
    for (const line of value.split(/[\r\n]+/)) {
      if (line.startsWith("CPORN_GRAB_PROGRESS:")) onAttempt?.(line.slice(20));
    }
  });
  child.on("error", error => { qualityReject(error); urlReject(error); });
  child.on("close", code => {
    if (code !== 0) {
      const error = new Error((stderr || "GrabnWatch session exited with code " + code).trim().slice(-1100));
      qualityReject(error);
      urlReject(error);
    } else {
      urlReject(new Error("GrabnWatch session closed without returning a media URL."));
    }
  });
  return {
    child, screenshotPath,
    qualities: qualitiesReady,
    select(label) {
      child.stdin.write(String(label) + "\n");
      return directUrlReady;
    },
    close() { try { child.kill(); } catch {} }
  };
}

async function extractDirectUrl(url) {
  const output = await runProcess("python3", [extractScript, url]);
  const value = output.split(/\r?\n/).find(line => line.startsWith("DIRECT_URL:"))?.slice(11).trim();
  if (!value) throw new Error("The player did not return a direct video URL.");
  return value;
}

async function downloadDirect(url, referer, outputDir, onProgress) {
  let result = null;
  const args = [directDownloader, url, "-o", outputDir, "--connections", "128", "--referer", referer];
  await runProcess("python3", args, line => {
    if (line.startsWith("PROGRESS:")) {
      const [, percent, done, total] = line.split(":");
      onProgress?.(Number(percent), Number(done), Number(total));
    } else if (line.startsWith("RESULT:")) {
      try { result = JSON.parse(line.slice(7)); } catch {}
    } else if (line.startsWith("BROWSER_FALLBACK:")) {
      onProgress?.(-1, 0, 0);
    }
  });
  if (!result?.path) throw new Error("The direct downloader did not return a saved file.");
  return result;
}

export default {
  name: "cporn",
  aliases: [],
  category: "download",
  description: "Search CartoonPorn videos and download a selected video",
  async execute(ctx) {
    const { args, reply, sock, chat, msg, config } = ctx;
    const input = args.join(" ").trim();
    const stateKey = sessionKey(ctx, fallbackKey(ctx));
    const current = pending.get(stateKey);

    if (args[0]?.toLowerCase() === "reply" && qualityPending.has(stateKey)) {
      const choice = qualityPending.get(stateKey);
      if (Date.now() - choice.createdAt > TTL) {
        qualityPending.delete(stateKey);
        choice.session?.close();
        if (choice.session?.workDir) await rm(choice.session.workDir, { recursive: true, force: true });
        return reply("⌛ CPORN quality selection expired. Search again.");
      }
      const answer = args.slice(1).join(" ").trim();
      if (!/^\d+$/.test(answer)) return reply("❌ Reply with a quality number.");
      const index = Number(answer) - 1;
      if (index < 0 || index >= choice.qualities.length) return reply("❌ Choose a quality from 1 to " + choice.qualities.length + ".");
      qualityPending.delete(stateKey);
      return this.execute({ ...ctx, args: [choice.url], _cpornQuality: choice.qualities[index].label, _cpornGrabSession: choice.session });
    }

    if (args[0]?.toLowerCase() === "reply") {
      if (!current || Date.now() - current.createdAt > TTL) {
        pending.delete(stateKey);
        return reply("⌛ CPORN search selection expired. Search again.");
      }
      const answer = args.slice(1).join(" ").trim();
      if (!/^\d+$/.test(answer)) return reply("❌ Reply with a result number.");
      const index = Number(answer) - 1;
      if (index < 0 || index >= current.results.length) {
        return reply("❌ Choose a result from 1 to " + current.results.length + ".");
      }
      return this.execute({ ...ctx, args: [current.results[index].url], _cpornSelection: true });
    }

    const url = extractUrl(input);
    if (!url) {
      if (!input) return reply("ℹ️ Usage: .cporn <search words> or .cporn <CartoonPorn video URL>");
      const key = fallbackKey(ctx);
      if (active.has(key)) return reply("⏳ A CPORN task is already running for you.");
      active.add(key);
      const workDir = await mkdtemp(path.join(config.tempDir, "cporn-search-"));
      let status;
      try {
        status = await reply("🔎 CPORN — searching for: " + input);
        const screenshotPath = path.join(workDir, "cporn-results.png");
        const data = await search(input, screenshotPath);
        if (!data.results?.length) {
          if (status?.key) await sock.sendMessage(chat, { text: "❌ No CPORN results found.", edit: status.key });
          return;
        }
        const screenshot = await readFile(data.screenshot || screenshotPath);
        await sock.sendMessage(chat, { image: screenshot, caption: "🔎 CPORN — fully loaded search results" });
        const prompt = await sock.sendMessage(chat, { text: menu(data) });
        if (status?.key) await removeMessage(sock, chat, status.key);
        storeSession(pending, key, prompt?.key, { query: input, results: data.results, createdAt: Date.now() });
      } catch (error) {
        const message = "❌ CPORN search failed.\n" + String(error.message || error).slice(0, 750);
        if (status?.key) await sock.sendMessage(chat, { text: message, edit: status.key });
        else await reply(message);
      } finally {
        await rm(workDir, { recursive: true, force: true });
        active.delete(key);
      }
      return;
    }

    let parsed;
    try { parsed = new URL(url); } catch { return reply("❌ Please provide a valid CartoonPorn video URL."); }
    if (parsed.protocol !== "https:" || !["www.cartoonporn.com", "cartoonporn.com"].includes(parsed.hostname) || parsed.pathname === "/") {
      return reply("❌ Only HTTPS CartoonPorn video-page URLs are supported.");
    }

    const key = fallbackKey(ctx);
    if (active.has(key)) return reply("⏳ A CPORN download is already running for you.");
    active.add(key);
    const workDir = await mkdtemp(path.join(config.tempDir, "cporn-download-"));
    const selected = Boolean(ctx._cpornSelection);
    let statusKey = null;
    let lastProgressAt = 0;
    let keepWorkDir = false;
    try {
      const status = await reply("📨 CPORN — sending selected video URL to GrabnWatch…");
      statusKey = status?.key;
      if (selected) await removeMessage(sock, chat, msg?.key);

      const grabScreenshot = ctx._cpornGrabSession?.screenshotPath || path.join(workDir, "cporn-grabnwatch-last.png");
      let directUrl;
      if (ctx._cpornGrabSession) {
        directUrl = await ctx._cpornGrabSession.select(ctx._cpornQuality);
      } else {
        const grabSession = startGrabnWatchSession(url, grabScreenshot, attempt => {
          void editStatus("🔄 CPORN — " + attempt);
        });
        const qualities = await grabSession.qualities;
        if (!qualities.length) {
          grabSession.close();
          throw new Error("GrabnWatch did not show any downloadable qualities.");
        }
        const promptText = ["🎞️ CPORN — choose video quality", "", ...qualities.map((item, index) => (index + 1) + ". " + item.label), "", "Reply to this message with the quality number. GrabnWatch tabs will stay open while you choose. Selection expires after 20 minutes."].join("\n");
        const prompt = await sock.sendMessage(chat, { text: promptText });
        storeSession(qualityPending, key, prompt?.key, { url, qualities, session: grabSession, createdAt: Date.now() });
        keepWorkDir = true;
        grabSession.workDir = workDir;
        await editStatus("✅ CPORN quality options are ready. GrabnWatch is staying open while you choose.");
        return;
      }
      await editStatus("⬇️ CPORN — " + ctx._cpornQuality + " source found. Starting download…");
      let lastPercent = -1;
      const downloaded = await downloadDirect(directUrl, url, workDir, (percent, done, total) => {
        const now = Date.now();
        if (percent === -1) {
          if (now - lastProgressAt > 5000) {
            lastProgressAt = now;
            void editStatus("🌐 CPORN — retrying download with Chromium…");
          }
          return;
        }
        if (total > 0 && (percent === 100 || percent >= lastPercent + 3) && now - lastProgressAt > 2500) {
          lastPercent = percent;
          lastProgressAt = now;
          void editStatus("⬇️ CPORN — downloading " + percent + "% (" + formatBytes(done) + " / " + formatBytes(total) + ")");
        }
      });
      const info = await stat(downloaded.path);
      if (!info.size || info.size !== downloaded.size || info.size > MAX_UPLOAD_BYTES) {
        throw new Error("Downloaded video is empty, inconsistent, or exceeds WhatsApp's 2 GB upload limit.");
      }
      await editStatus("📤 CPORN — download complete. Uploading to WhatsApp…");
      const sent = await sock.sendMessage(chat, {
        document: { url: downloaded.path },
        mimetype: downloaded.mimetype || "video/mp4",
        fileName: downloaded.filename,
        caption: "✅ " + downloaded.filename
      });
      if (!sent?.key?.id) throw new Error("WhatsApp did not confirm the video upload.");
      await editStatus("✅ CPORN video sent successfully.");
    } catch (error) {
      await editStatus("❌ CPORN download failed.\n" + String(error.message || error).slice(0, 850));
      try {
        const screenshotPath = ctx._cpornGrabSession?.screenshotPath || path.join(workDir, "cporn-grabnwatch-last.png");
        const screenshot = await readFile(screenshotPath);
        await sock.sendMessage(chat, {
          image: screenshot,
          caption: "📸 CPORN — last GrabnWatch page seen before the failure."
        });
      } catch {}
    } finally {
      if (ctx._cpornGrabSession?.workDir) {
        ctx._cpornGrabSession.close();
        await rm(ctx._cpornGrabSession.workDir, { recursive: true, force: true });
      } else if (!keepWorkDir) {
        await rm(workDir, { recursive: true, force: true });
      }
      active.delete(key);
    }

    async function editStatus(text) {
      if (!statusKey) return;
      try { await sock.sendMessage(chat, { text, edit: statusKey }); } catch {}
    }
  }
};
