import { spawn } from "node:child_process";
import { mkdtemp, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sessionKey, storeSession } from "../../core/reply-session.js";

const resolver = fileURLToPath(new URL("../../../scripts/eporner_downloader.py", import.meta.url));
const downloader = fileURLToPath(new URL("../../../scripts/direct_file_downloader.py", import.meta.url));
const pending = new Map();
const active = new Set();
const TTL = 20 * 60 * 1000;

function keyFor(context) {
  return context.chat + ":" + (context.senderJid || context.sender);
}

function extractUrl(input) {
  const markdown = input.match(/\\]\\((https?:\\/\\/[^)\\s]+)\\)/i);
  const plain = input.match(/https?:\\/\\/[^\\s<>\\]]+/i);
  return (markdown?.[1] || plain?.[0] || "").replace(/[),.]+$/, "");
}

function safeFilename(title, extension = ".mp4") {
  let name = String(title || "eporner-video")
    .replace(/\\s*[-|–—:]\\s*(?:ePorner|Eporner).*$/i, "")
    .replace(/[\\\\/:*?"<>|\\x00-\\x1f]/g, " ")
    .replace(/\\s+/g, " ")
    .trim()
    .replace(/^[. ]+|[. ]+$/g, "")
    .slice(0, 150);
  if (!name) name = "eporner-video";
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(name)) name = "_" + name;
  const ext = /^\\.[a-z0-9]{1,8}$/i.test(extension) ? extension : ".mp4";
  return name + ext.toLowerCase();
}

function run(script, args, onStatus) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [script, ...args], {
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    let buffer = "";
    child.stdout.on("data", chunk => {
      const value = chunk.toString();
      stdout += value;
      buffer += value;
      const lines = buffer.split(/[\\r\\n]+/);
      buffer = lines.pop() || "";
      for (const line of lines) {
        if (line.startsWith("STATUS:")) {
          Promise.resolve(onStatus?.(line.slice(7))).catch(() => {});
        } else if (line.startsWith("PROGRESS:")) {
          const match = line.match(/^PROGRESS:(\\d+):(\\d+):(\\d+)$/);
          if (match) Promise.resolve(onStatus?.("Downloading video… " + match[1] + "%")).catch(() => {});
        }
      }
    });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", code => {
      if (code === 0) resolve(stdout);
      else reject(new Error((stderr || stdout || "Eporner helper failed").trim().slice(-1200)));
    });
  });
}

async function editStatus(sock, chat, key, text) {
  if (!key) return;
  try { await sock.sendMessage(chat, { text, edit: key }); } catch {}
}

function makeMenu(options) {
  return [
    "🎬 EPORNER — choose a download",
    "",
    ...options.map((item, index) =>
      (index + 1) + ". " + item.quality + " | " + item.codec + " | " + item.size
    ),
    "",
    "Reply to this message with a number.",
    "Selection expires in 20 minutes."
  ].join("\\n");
}

function parseResult(output, prefix) {
  const line = output.split(/\\r?\\n/).find(value => value.startsWith(prefix));
  if (!line) throw new Error("The downloader returned no result.");
  return JSON.parse(line.slice(prefix.length));
}

export default {
  name: "ep",
  aliases: [],
  category: "download",
  description: "Download an Eporner video after selecting its resolution and codec",
  async execute(context) {
    const { args, reply, sock, chat, config, msg } = context;
    const fallbackKey = keyFor(context);
    const stateKey = sessionKey(context, fallbackKey);
    const current = pending.get(stateKey);

    if (args[0]?.toLowerCase() === "reply") {
      const answer = args.slice(1).join(" ").trim();
      if (!current || Date.now() - current.createdAt > TTL) {
        pending.delete(stateKey);
        return reply("⌛ Eporner selection expired. Send the video link again.");
      }
      if (!/^\\d+$/.test(answer)) return reply("❌ Reply with a number from the Eporner download menu.");
      const index = Number(answer) - 1;
      if (index < 0 || index >= current.options.length) {
        return reply("❌ Choose an option from 1 to " + current.options.length + ".");
      }
      if (active.has(fallbackKey)) return reply("⏳ Your Eporner download is already running.");

      active.add(fallbackKey);
      const workDir = await mkdtemp(path.join(config.tempDir, "eporner-"));
      const option = current.options[index];
      try {
        await editStatus(sock, chat, current.promptKey, "⏳ EPORNER — preparing " + option.quality + " " + option.codec + "…");
        const output = await run(downloader, [
          option.url, "--output", workDir, "--connections", "32", "--referer", current.url
        ], message => {
          if (message.startsWith("Downloading video")) {
            void editStatus(sock, chat, current.promptKey, "📥 EPORNER — " + message);
          } else {
            void editStatus(sock, chat, current.promptKey, "⏳ EPORNER — " + message);
          }
        });
        const file = parseResult(output, "RESULT:");
        let filePath = path.resolve(file.path);
        const root = path.resolve(workDir) + path.sep;
        if (!filePath.startsWith(root)) throw new Error("The downloader returned a file outside its temporary directory.");
        const info = await stat(filePath);
        if (!info.size || file.mimetype === "text/html") {
          throw new Error("The selected link did not return a valid video file.");
        }

        const extension = path.extname(filePath) || ".mp4";
        const desiredName = safeFilename(current.title, extension);
        const desiredPath = path.join(workDir, desiredName);
        if (filePath !== desiredPath) {
          await rename(filePath, desiredPath);
          filePath = desiredPath;
        }

        await editStatus(sock, chat, current.promptKey, "📤 EPORNER — uploading video to WhatsApp…");
        const sent = await sock.sendMessage(chat, {
          document: { url: filePath },
          mimetype: file.mimetype || "video/mp4",
          fileName: path.basename(filePath),
          caption: "✅ EPORNER · " + option.quality + " | " + option.codec
        }, { quoted: msg });
        if (!sent?.key?.id) throw new Error("WhatsApp did not confirm the video upload.");
        await editStatus(sock, chat, current.promptKey, "✅ EPORNER video sent successfully.");
      } catch (error) {
        await editStatus(sock, chat, current.promptKey,
          "❌ EPORNER download failed.\\n" + String(error.message || error).slice(0, 900));
      } finally {
        await rm(workDir, { recursive: true, force: true });
        active.delete(fallbackKey);
      }
      return;
    }

    const input = args.join(" ").trim();
    const url = extractUrl(input);
    let parsed;
    try { parsed = new URL(url); }
    catch { return reply("ℹ️ Usage: .ep <Eporner video URL>"); }
    if (parsed.protocol !== "https:" || !["eporner.com", "www.eporner.com"].includes(parsed.hostname)) {
      return reply("❌ Only HTTPS Eporner video-page links are supported. Usage: .ep <URL>");
    }
    if (active.has(fallbackKey)) return reply("⏳ Your Eporner task is already running.");

    active.add(fallbackKey);
    const status = await reply("⏳ EPORNER — opening the video page and loading download options…");
    try {
      const output = await run(resolver, [url], message =>
        editStatus(sock, chat, status?.key, "⏳ EPORNER — " + message)
      );
      const data = parseResult(output, "RESULT:");
      if (!Array.isArray(data.options) || !data.options.length) {
        throw new Error("No downloadable Eporner options were returned.");
      }
      const menu = makeMenu(data.options);
      await editStatus(sock, chat, status?.key, menu);
      storeSession(pending, fallbackKey, status?.key, {
        url,
        title: data.title || "eporner-video",
        options: data.options,
        promptKey: status?.key,
        createdAt: Date.now()
      });
    } catch (error) {
      await editStatus(sock, chat, status?.key,
        "❌ EPORNER could not load download options.\\n" + String(error.message || error).slice(0, 900));
    } finally {
      active.delete(fallbackKey);
    }
  }
};
