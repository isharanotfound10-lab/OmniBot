import { spawn } from "node:child_process";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm, stat, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sessionKey, storeSession } from "../../core/reply-session.js";

const execFileAsync = promisify(execFile);
const scriptPath = fileURLToPath(new URL("../../../scripts/jav_guru_downloader.py", import.meta.url));
const SPLIT_THRESHOLD_BYTES = 1_900_000_000;
const PART_TARGET_BYTES = 1_000_000_000;
const searchScriptPath = fileURLToPath(new URL("../../../scripts/jav_guru_search.py", import.meta.url));
const pending = new Map();
const active = new Set();
const TTL = 20 * 60 * 1000;

function extractUrl(input) {
  const markdown = input.match(/\]\((https?:\/\/[^)\s]+)\)/i);
  const plain = input.match(/https?:\/\/[^\s<>\]]+/i);
  return (markdown?.[1] || plain?.[0] || "").replace(/[),.]+$/, "");
}

function runDownloader(url, outputDir, onStatus) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [scriptPath, url, outputDir], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    let buffer = "";
    child.stdout.on("data", chunk => {
      const value = chunk.toString();
      stdout += value;
      buffer += value;
      const lines = buffer.split(/[\r\n]+/);
      buffer = lines.pop() || "";
      for (const line of lines) {
        if (line.startsWith("STATUS:")) onStatus?.(line.slice(7));
        if (line.startsWith("ERROR:")) stderr += line.slice(6) + "\n";
      }
    });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", code => {
      if (code === 0) resolve(stdout);
      else reject(new Error((stderr || stdout || `Downloader exited with code ${code}`).trim().slice(-1200)));
    });
  });
}

async function editStatus(sock, chat, key, text) {
  if (key) {
    try { await sock.sendMessage(chat, { text, edit: key }); }
    catch {}
  }
}

async function splitVideo(filePath, outputDir, onStatus) {
  const info = await stat(filePath);
  if (info.size <= SPLIT_THRESHOLD_BYTES) return [filePath];

  onStatus("Video is larger than 1.9 GB. Splitting into ~1 GB MP4 parts…");
  const { stdout: durationText } = await execFileAsync("ffprobe", [
    "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", filePath
  ]);
  const duration = Number.parseFloat(durationText.trim());
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error("Could not determine video duration to split the large file safely.");
  }

  // The segment muxer cuts on keyframes so every part remains a playable MP4
  // without re-encoding. The resulting sizes can vary slightly around 1 GB.
  const segmentTime = Math.max(1, duration * PART_TARGET_BYTES / info.size);
  const pattern = path.join(outputDir, "video-part-%03d.mp4");
  await execFileAsync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y",
    "-i", filePath, "-map", "0", "-c", "copy",
    "-f", "segment", "-segment_time", String(segmentTime),
    "-reset_timestamps", "1", "-segment_format", "mp4", pattern
  ], { maxBuffer: 10 * 1024 * 1024 });

  const names = (await readdir(outputDir))
    .filter(name => /^video-part-\d{3}\.mp4$/i.test(name))
    .sort();
  if (names.length < 2) {
    throw new Error("FFmpeg could not create multiple playable parts from this video.");
  }

  const parts = names.map(name => path.join(outputDir, name));
  for (const part of parts) {
    const partInfo = await stat(part);
    if (!partInfo.size || partInfo.size > SPLIT_THRESHOLD_BYTES) {
      throw new Error("A split part exceeded WhatsApp's 1.9 GB upload threshold. The video was not sent.");
    }
  }
  return parts;
}

function runSearch(query, page, screenshotPath) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [searchScriptPath, query, "--page", String(page), "--screenshot", screenshotPath], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk.toString(); });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) return reject(new Error((stderr || "JAV.GURU search failed").trim().slice(-900)));
      try { resolve(JSON.parse(stdout)); }
      catch { reject(new Error("JAV.GURU search returned invalid JSON.")); }
    });
  });
}

function searchMenu(results, page, totalPages) {
  const lines = [
    "🔎 JAV.GURU — search results",
    "Page " + page + "/" + totalPages + " · " + results.length + " results",
    "",
    ...results.map((item, index) => (index + 1) + ". " + item.title),
    "",
    "Reply with a result number to download it.",
    ...(page < totalPages ? ['Reply "Next page" to see more results.'] : []),
    "Selection expires in 20 minutes."
  ];
  const output = lines.join("\n");
  if (output.length > 64000) throw new Error("JAV.GURU results exceed WhatsApp's message limit.");
  return output;
}

function keyFor(context) {
  return context.chat + ":" + (context.senderJid || context.sender);
}

function storeSearchSession(fallbackKey, prompt, imageMessage, state) {
  storeSession(pending, fallbackKey, prompt?.key, state);
  if (imageMessage?.key?.id) {
    pending.set(fallbackKey + ":" + imageMessage.key.id, state);
  }
}

export default {
  name: "jguru",
  aliases: [],
  category: "download",
  description: "Search JAV.GURU or download a video-page link",
  async execute(context) {
    const { args, reply, sock, chat, config } = context;
    const input = args.join(" ").trim();
    const key = keyFor(context);
    const stateKey = sessionKey(context, key);
    const current = pending.get(stateKey);

    if (args[0]?.toLowerCase() === "reply") {
      if (!current || Date.now() - current.createdAt > TTL) {
        pending.delete(stateKey);
        return reply("⌛ That JAV.GURU search selection expired. Search again.");
      }
      const answer = args.slice(1).join(" ").trim().toLowerCase();
      if (answer === "next" || answer === "next page") {
        if (current.page >= current.totalPages) return reply("ℹ️ You're already on the last JAV.GURU page.");
        if (active.has(key)) return reply("⏳ Your next JAV.GURU page is already loading.");
        active.add(key);
        const workDir = await mkdtemp(path.join(config.tempDir, "jav-guru-search-"));
        try {
          const screenshotPath = path.join(workDir, "jav-guru-results.png");
          const data = await runSearch(current.query, current.page + 1, screenshotPath);
          if (!data.results?.length) return reply("ℹ️ No more JAV.GURU results were found.");
          let imageMessage = null;
          if (data.screenshot) {
            const screenshot = await readFile(data.screenshot);
            imageMessage = await sock.sendMessage(chat, {
              image: screenshot,
              caption: "🔎 JAV.GURU — search results screenshot (page " + data.page + "). Reply with a number."
            });
          }
          const prompt = await reply(searchMenu(data.results, data.page, data.total_pages));
          storeSearchSession(key, prompt, imageMessage, {
            query: current.query, page: data.page, totalPages: data.total_pages,
            results: data.results, promptKey: prompt?.key, createdAt: Date.now()
          });
        } finally {
          await rm(workDir, { recursive: true, force: true });
          active.delete(key);
        }
        return;
      }
      if (!/^\d+$/.test(answer)) return reply('❌ Reply with a result number or "Next page".');
      const index = Number(answer) - 1;
      if (index < 0 || index >= current.results.length) {
        return reply("❌ Choose a result from 1 to " + current.results.length + ".");
      }
      // Keep the search session active so multiple results can be selected.
      const downloader = context.plugins?.find(plugin => plugin.name === "jguru");
      if (!downloader) return reply("❌ The existing JAV.GURU downloader plugin is not loaded.");
      return downloader.execute({ ...context, args: [current.results[index].url], command: "jguru" });
    }

    const url = extractUrl(input);
    if (!url && input) {
      if (active.has(key)) return reply("⏳ A JAV.GURU search is already running for you.");
      active.add(key);
      const workDir = await mkdtemp(path.join(config.tempDir, "jav-guru-search-"));
      const status = await reply("🔎 Searching JAV.GURU for: " + input);
      try {
        const screenshotPath = path.join(workDir, "jav-guru-results.png");
        const data = await runSearch(input, 1, screenshotPath);
        if (!data.results?.length) {
          await editStatus(sock, chat, status?.key, "❌ No matching JAV.GURU videos found.");
          return;
        }
        let imageMessage = null;
        if (data.screenshot) {
          const screenshot = await readFile(data.screenshot);
          imageMessage = await sock.sendMessage(chat, {
            image: screenshot,
            caption: "🔎 JAV.GURU — search results screenshot (page 1). Reply with a number."
          });
        }
        const prompt = await reply(searchMenu(data.results, data.page, data.total_pages));
        if (status?.key) {
          try { await sock.sendMessage(chat, { delete: status.key }); } catch {}
        }
        storeSearchSession(key, prompt, imageMessage, {
          query: input, page: data.page, totalPages: data.total_pages,
          results: data.results, promptKey: prompt?.key, createdAt: Date.now()
        });
      } catch (error) {
        await editStatus(sock, chat, status?.key,
          "❌ JAV.GURU search failed.\n" + String(error.message || error).slice(0, 700));
      } finally {
        await rm(workDir, { recursive: true, force: true });
        active.delete(key);
      }
      return;
    }
    if (!url) return reply("ℹ️ Usage: .jguru <search words> or .jguru <JAV.GURU video link>");
    let parsed;
    try { parsed = new URL(url); }
    catch { return reply("❌ Please provide a valid JAV.GURU video-page URL."); }
    if (parsed.protocol !== "https:" || !["jav.guru", "www.jav.guru"].includes(parsed.hostname)) {
      return reply("❌ Only HTTPS JAV.GURU video-page links are supported.");
    }

    const workDir = await mkdtemp(path.join(config.tempDir, "jav-guru-"));
    const status = await reply("🎬 JAV.GURU — opening the video page…");
    try {
      const downloaderOutput = await runDownloader(url, workDir, async message => {
        await editStatus(sock, chat, status?.key, "🎬 JAV.GURU — " + message);
      });
      const savedMatch = /(?:^|\n)Saved:(.+?)(?:\r?\n|$)/.exec(downloaderOutput);
      const fileName = savedMatch ? path.basename(savedMatch[1].trim()) : "jav-guru-video.mp4";
      const filePath = path.join(workDir, fileName);
      const info = await stat(filePath);
      if (!info.size) throw new Error("The downloaded video is empty.");

      const parts = await splitVideo(filePath, workDir, async message => {
        await editStatus(sock, chat, status?.key, "🎬 JAV.GURU — " + message);
      });
      await editStatus(sock, chat, status?.key,
        parts.length === 1
          ? "📤 JAV.GURU — download complete. Uploading to WhatsApp…"
          : `📤 JAV.GURU — split into ${parts.length} parts. Uploading sequentially…`);

      for (let index = 0; index < parts.length; index++) {
        const partPath = parts[index];
        const partName = parts.length === 1
          ? fileName
          : `${path.parse(fileName).name}.part${String(index + 1).padStart(2, "0")}.mp4`;
        const caption = parts.length === 1
          ? "✅ JAV.GURU video"
          : `✅ JAV.GURU video — Part ${index + 1}/${parts.length}`;
        await editStatus(sock, chat, status?.key,
          parts.length === 1
            ? "📤 JAV.GURU — uploading video to WhatsApp…"
            : `📤 JAV.GURU — uploading part ${index + 1}/${parts.length}…`);
        const sent = await sock.sendMessage(chat, {
          document: { url: partPath },
          mimetype: "video/mp4",
          fileName: partName,
          caption
        });
        if (!sent?.key?.id) {
          throw new Error(`WhatsApp did not confirm upload of part ${index + 1}/${parts.length}.`);
        }
      }
      await editStatus(sock, chat, status?.key,
        parts.length === 1
          ? "✅ JAV.GURU video sent successfully."
          : `✅ JAV.GURU — all ${parts.length} parts sent successfully.`);
    } catch (error) {
      await editStatus(sock, chat, status?.key,
        "❌ JAV.GURU download failed.\n" + String(error.message || error).slice(0, 850));
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }
};
