import { spawn } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sessionKey, storeSession } from "../../core/reply-session.js";

const videoScript = fileURLToPath(new URL("../../../scripts/rule34video_downloader.py", import.meta.url));
const worldScript = fileURLToPath(new URL("../../../scripts/rule34world.py", import.meta.url));
const MAX_MEDIA_BYTES = 2_000_000_000;
const pending = new Map();
const PENDING_TTL = 15 * 60 * 1000;

function extractUrl(input) {
  const markdown = input.match(/\]\((https?:\/\/[^)\s]+)\)/i);
  const plain = input.match(/https?:\/\/[^\s<>\]]+/i);
  return (markdown?.[1] || plain?.[0] || "").replace(/[),.]+$/, "");
}

function parseVideoOptions(stdout) {
  return stdout.split(/\r?\n/).map(line => {
    const match = line.match(/^\s*(\d{3,4}p)\s+(.+?)\s{2,}(.+?)\s*$/i);
    if (!match) return null;
    return { quality: match[1].toLowerCase(), size: match[2].trim(), label: match[3].trim() };
  }).filter(Boolean);
}

function runProcess(script, args, onProgress) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [script, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", buffer = "";
    child.stdout.on("data", chunk => {
      const value = chunk.toString();
      stdout += value;
      buffer += value;
      const lines = buffer.split(/[\r\n]+/);
      buffer = lines.pop() || "";
      for (const line of lines) {
        const match = line.match(/Downloaded\s+([\d.]+)\s*\/\s*([\d.]+)\s*MB\s*\(([\d.]+)%\)/i);
        if (match) onProgress?.({ downloaded: Number(match[1]), total: Number(match[2]), percent: Number(match[3]) });
      }
    });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", code => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error((stderr || stdout || "Downloader exited with code " + code).trim()));
    });
  });
}

function isWorldPostUrl(parsed) {
  return ["rule34.world", "www.rule34.world"].includes((parsed.hostname || "").toLowerCase()) &&
    /^\/post\/\d+\/?$/.test(parsed.pathname);
}

async function editStatus(sock, chat, key, text) {
  if (!key) return;
  await sock.sendMessage(chat, { text, edit: key });
}

export default {
  name: "r34dl",
  aliases: [],
  category: "download",
  description: "Download Rule34Video or Rule34.world media",
  async execute({ args, reply, sock, chat, config, senderJid, sender, msg }) {
    const input = args.join(" ").trim().replace(/^reply\s+/i, "");
    const url = extractUrl(input);
    const fallbackKey = chat + ":" + (senderJid || sender);
    const replyKey = sessionKey({ msg }, fallbackKey);
    const existing = pending.get(replyKey);

    if (url) {
      let parsed;
      try { parsed = new URL(url); }
      catch { return reply("ℹ️ Usage: .r34dl <Rule34.world post link or Rule34Video video link>"); }

      if (isWorldPostUrl(parsed)) {
        const postId = parsed.pathname.match(/\d+/)[0];
        try {
          const result = await runProcess(worldScript, ["options", postId]);
          const options = JSON.parse(result.stdout).options || [];
          if (!options.length) throw new Error("No downloadable formats were returned.");
          const menu = options.map((item, index) => (index + 1) + ". " + item.label).join("\n");
          const prompt = await reply(
            "🎞️ Rule34.world — choose a format:\n\n" + menu +
            "\n\nReply with the number. This selection expires in 15 minutes."
          );
          storeSession(pending, fallbackKey, prompt?.key, {
            site: "world", postId, options, promptKey: prompt?.key, createdAt: Date.now()
          });
          return prompt;
        } catch (error) {
          return reply("❌ Could not load Rule34.world download options.\n" + String(error.message).slice(0, 700));
        }
      }

      if (!["rule34video.com", "www.rule34video.com"].includes((parsed.hostname || "").toLowerCase()) ||
          !/^\/(?:video|videos)\/\d+/.test(parsed.pathname)) {
        return reply("❌ Supported links: Rule34.world post pages and Rule34Video video pages.");
      }
      try {
        const result = await runProcess(videoScript, [url, "--list"]);
        const options = parseVideoOptions(result.stdout);
        if (!options.length) throw new Error("The downloader returned no quality options.");
        const menu = options.map((item, index) => (index + 1) + ". " + item.label + " — " + item.size).join("\n");
        const prompt = await reply("🎞️ Rule34Video — choose a quality:\n\n" + menu +
          "\n\nReply with the number. This selection expires in 15 minutes.");
        storeSession(pending, fallbackKey, prompt?.key, {
          site: "video", url, options, promptKey: prompt?.key, createdAt: Date.now()
        });
        return prompt;
      } catch (error) {
        return reply("❌ Could not load Rule34Video download options.\n" + String(error.message).slice(0, 800));
      }
    }

    if (existing && Date.now() - existing.createdAt <= PENDING_TTL) {
      if (!/^\d+$/.test(input)) return reply("❌ Reply to the download menu with a number.");
      const selected = existing.options[Number(input) - 1];
      if (!selected) return reply("❌ That format number is not available.");
      pending.delete(replyKey);
      if (existing.site === "world") {
        return this.downloadWorld({
          postId: existing.postId, selected, promptKey: existing.promptKey,
          reply, sock, chat, config
        });
      }
      return this.downloadVideo({
        url: existing.url, selected, promptKey: existing.promptKey,
        reply, sock, chat, config
      });
    }

    if (existing) pending.delete(replyKey);
    return reply("ℹ️ Send a Rule34.world post link or Rule34Video video link first.");
  },

  async downloadWorld({ postId, selected, promptKey, reply, sock, chat, config }) {
    const workDir = await mkdtemp(path.join(config.tempDir, "r34world-"));
    let lastPercent = -1, lastEditAt = 0;
    try {
      await editStatus(sock, chat, promptKey, "📥 Rule34.world — downloading " + selected.label + "…\nProgress: starting");
      const result = await runProcess(
        worldScript, ["download", String(postId), selected.format, workDir],
        async progress => {
          const now = Date.now();
          if (progress.percent >= lastPercent + 5 || now - lastEditAt >= 5000) {
            lastPercent = progress.percent;
            lastEditAt = now;
            try {
              await editStatus(sock, chat, promptKey,
                "📥 Rule34.world — downloading " + selected.label + "…\n" +
                progress.percent.toFixed(1) + "% · " + progress.downloaded.toFixed(1) + " / " + progress.total.toFixed(1) + " MB");
            } catch {}
          }
        }
      );
      const saved = result.stdout.match(/^Saved:\s*(.+)\s*$/m);
      const mime = result.stdout.match(/^Mime:\s*(.+)\s*$/m)?.[1]?.trim() || selected.mimetype;
      if (!saved) throw new Error("The downloader did not report a saved media file.");
      const filePath = path.resolve(saved[1].trim());
      if (!filePath.startsWith(path.resolve(workDir) + path.sep)) throw new Error("Invalid download output path.");
      const info = await stat(filePath);
      if (!info.size || info.size > MAX_MEDIA_BYTES) throw new Error("The media file is empty or exceeds WhatsApp's upload limit.");
      await editStatus(sock, chat, promptKey, "📤 Download complete. Uploading to WhatsApp…");
      const caption = "✅ Rule34.world · Post #" + postId + " · " + selected.label;
      const sent = mime.startsWith("image/")
        ? await sock.sendMessage(chat, { image: { url: filePath }, caption })
        : await sock.sendMessage(chat, {
            document: { url: filePath }, mimetype: mime,
            fileName: path.basename(filePath), caption
          });
      if (!sent?.key?.id) throw new Error("WhatsApp did not confirm the media upload.");
      await editStatus(sock, chat, promptKey, "✅ Rule34.world media sent!\nFormat: " + selected.label);
    } catch (error) {
      const detail = String(error.message || "Unknown error").trim().split("\n").slice(-3).join("\n");
      try { await editStatus(sock, chat, promptKey, "❌ Rule34.world download/upload failed.\n" + detail.slice(0, 650)); }
      catch { await reply("❌ Rule34.world download/upload failed.\n" + detail.slice(0, 650)); }
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  },

  async downloadVideo({ url, selected, promptKey, reply, sock, chat, config }) {
    const workDir = await mkdtemp(path.join(config.tempDir, "r34-"));
    let lastPercent = -1, lastEditAt = 0;
    try {
      await editStatus(sock, chat, promptKey, "📥 Rule34Video — downloading " + selected.label + "…\nProgress: starting");
      const result = await runProcess(videoScript, [
        url, "--quality", selected.quality, "-o", workDir
      ], async progress => {
        const now = Date.now();
        if (progress.percent >= lastPercent + 5 || now - lastEditAt >= 5000) {
          lastPercent = progress.percent;
          lastEditAt = now;
          try {
            await editStatus(sock, chat, promptKey,
              "📥 Rule34Video — downloading " + selected.label + "…\n" +
              progress.percent.toFixed(1) + "% · " + progress.downloaded.toFixed(1) + " / " + progress.total.toFixed(1) + " MB");
          } catch {}
        }
      });
      const saved = result.stdout.match(/^Saved:\s*(.+)\s*$/m);
      if (!saved) throw new Error("Downloader finished but did not report the saved MP4 path.");
      const filePath = path.resolve(saved[1].trim());
      if (!filePath.startsWith(path.resolve(workDir) + path.sep)) throw new Error("Invalid download output path.");
      const info = await stat(filePath);
      if (!info.size || info.size > MAX_MEDIA_BYTES) throw new Error("The video is empty or exceeds WhatsApp's upload limit.");
      await editStatus(sock, chat, promptKey, "📤 Download complete. Uploading to WhatsApp…");
      const sent = await sock.sendMessage(chat, {
        document: { url: filePath }, mimetype: "video/mp4",
        fileName: path.basename(filePath),
        caption: "✅ Rule34Video · " + selected.label
      });
      if (!sent?.key?.id) throw new Error("WhatsApp did not confirm the MP4 upload.");
      await editStatus(sock, chat, promptKey, "✅ Rule34Video file sent!\nQuality: " + selected.label);
    } catch (error) {
      const detail = String(error.message || "Unknown error").trim().split("\n").slice(-3).join("\n");
      try { await editStatus(sock, chat, promptKey, "❌ Rule34Video download/upload failed.\n" + detail.slice(0, 650)); }
      catch { await reply("❌ Rule34Video download/upload failed.\n" + detail.slice(0, 650)); }
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }
};
