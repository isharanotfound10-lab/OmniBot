import { spawn } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sessionKey, storeSession } from "../../core/reply-session.js";

const scriptPath = fileURLToPath(new URL("../../../scripts/xanime_downloader.py", import.meta.url));
const MAX_VIDEO_BYTES = 2_000_000_000;
const PENDING_TTL = 20 * 60 * 1000;
const pending = new Map();
const active = new Set();

function extractUrl(input) {
  const cleaned = input.replace(/\\/g, "");
  const markdown = cleaned.match(/\]\((https?:\/\/[^)\s]+)\)/i);
  const plain = cleaned.match(/https?:\/\/[^\s<>\]]+/i);
  return (markdown?.[1] || plain?.[0] || "").replace(/[),.]+$/, "");
}

function runPython(args, onProgress) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [scriptPath, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let buffer = "";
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

async function editStatus(sock, chat, key, text) {
  if (key) await sock.sendMessage(chat, { text, edit: key });
}

function episodeMenu(episodes) {
  const lines = episodes.map((episode, index) =>
    (index + 1) + ". " + (episode.label || ("Episode " + episode.number))
  );
  lines.push((episodes.length + 1) + ". ALL");
  return [
    "🎬 XAnime — choose an episode",
    "",
    ...lines,
    "",
    "Reply with an episode(s) number",
    "This selection expires in 20 minutes."
  ].join("\n");
}

function sharedQualities(episodes) {
  if (!episodes.length) return [];
  const supported = ["480p", "720p", "1080p"];
  return supported.filter(quality =>
    episodes.every(episode => episode.qualities?.includes(quality))
  );
}

function qualityMenu(qualities, allMode) {
  return [
    "🎞️ XAnime — choose a quality" + (allMode ? " (available in every episode)" : ""),
    "",
    ...qualities.map((quality, index) => (index + 1) + ". " + quality),
    "",
    "Reply with " + qualities.map((_, index) => index + 1).join(", ") +
      (qualities.length > 1 ? " or " + qualities.length : "") + "."
  ].join("\n");
}

function selectionKey(chat, senderJid, sender) {
  return chat + ":" + (senderJid || sender);
}

export default {
  name: "xanimedl",
  aliases: [],
  category: "download",
  description: "Download one or all XAnime episode videos and send them to WhatsApp",

  async execute({ args, reply, sock, chat, msg, config, isOwner, senderJid, sender }) {

    const input = args.join(" ").trim();
    const key = selectionKey(chat, senderJid, sender);
    const replyKey = sessionKey({ msg }, key);
    const existing = pending.get(replyKey);

    if (args[0]?.toLowerCase() === "reply") {
      if (!existing || Date.now() - existing.createdAt > PENDING_TTL) {
        pending.delete(replyKey);
        return reply("⌛ That XAnime selection expired. Send the episode link again.");
      }
      const answer = args.slice(1).join(" ").trim().toLowerCase();
      if (existing.stage === "episode") {
        let selectedEpisodes;
        let allMode = false;
        const allOption = existing.episodes.length + 1;
        if (/^(all|all episodes|all eps)$/i.test(answer) || answer === String(allOption)) {
          allMode = true;
          selectedEpisodes = existing.episodes;
        } else if (/^\d+(?:[\s,]+\d+)*$/.test(answer)) {
          const indexes = [...new Set(answer.split(/[\s,]+/).map(value => Number(value) - 1))];
          if (indexes.some(index => index < 0 || index >= existing.episodes.length)) {
            return reply("❌ Choose episode numbers from 1 to " + existing.episodes.length +
              ", or " + allOption + " for ALL.");
          }
          selectedEpisodes = indexes.map(index => existing.episodes[index]);
        } else {
          return reply("❌ Reply with episode number(s), separated by commas, or choose " + allOption + " for ALL.");
        }

        const qualities = sharedQualities(selectedEpisodes);
        if (!qualities.length) {
          pending.delete(replyKey);
          return reply("❌ No supported quality (480p, 720p or 1080p) is available across that selection.");
        }
        if (!qualities.length) return reply("❌ No supported quality is available for that selection.");
        // Remove the episode menu once the user has made a valid selection.
        if (existing.promptKey) {
          try {
            await sock.sendMessage(chat, { delete: existing.promptKey });
          } catch {}
        }
        // Start a fresh quality-selection message. This same message becomes
        // the live download/upload status message after a quality is chosen.
        const prompt = await reply(qualityMenu(qualities, allMode));
        pending.delete(replyKey);
        storeSession(pending, key, prompt?.key, {
          ...existing,
          stage: "quality",
          selectedEpisodes,
          allMode,
          qualities,
          promptKey: prompt?.key,
          createdAt: Date.now()
        });
        return prompt;
      }

      if (existing.stage === "quality") {
        const choice = answer.replace(/\s+/g, "");
        const numericChoice = /^\d+$/.test(choice) ? Number(choice) : 0;
        const quality = numericChoice >= 1 && numericChoice <= existing.qualities.length
          ? existing.qualities[numericChoice - 1]
          : choice;
        if (!existing.qualities.includes(quality)) {
          return reply("❌ Invalid choice. Reply with " +
            existing.qualities.map((_, index) => index + 1).join(", ") +
            (existing.qualities.length > 1 ? " or " + existing.qualities.length : "") + ".");
        }
        pending.delete(replyKey);
        return this.downloadAll({
          episodes: existing.selectedEpisodes,
          quality,
          allMode: existing.allMode,
          promptKey: existing.promptKey,
          key,
          reply,
          sock,
          chat,
          msg,
          config
        });
      }
      return reply("❌ That XAnime selection is no longer valid. Send the link again.");
    }

    const url = extractUrl(input);
    if (!url) return reply("ℹ️ Usage: .xanimedl https://xanimeporn.com/episode-name/");
    let parsed;
    try { parsed = new URL(url); } catch {
      return reply("❌ Please send a valid XAnime episode link.");
    }
    if (!["xanimeporn.com", "www.xanimeporn.com"].includes(parsed.hostname) ||
        !/^https?:$/.test(parsed.protocol) || !/episode/i.test(parsed.pathname)) {
      return reply("❌ Only XAnimePorn episode-page links are supported.");
    }

    if (active.has(key)) return reply("⏳ An XAnime download is already running for you.");
    active.add(key);
    pending.delete(replyKey);
    try {
      const status = await reply("🔎 XAnime — reading the Episodes and Downloads sections…");
      const result = await runPython([url, "--inspect"]);
      let data;
      try { data = JSON.parse(result.stdout.trim()); }
      catch { throw new Error("The XAnime inspector returned an invalid response."); }
      if (!Array.isArray(data.episodes) || !data.episodes.length) {
        throw new Error("No episode links were found on that page.");
      }
      const episodes = data.episodes;
      const commonQualities = (data.common_qualities || [])
        .filter(q => ["480p", "720p", "1080p"].includes(q));
      storeSession(pending, key, status?.key, {
        stage: "episode",
        url,
        episodes,
        commonQualities,
        promptKey: status?.key,
        createdAt: Date.now()
      });
      const skipped = Array.isArray(data.skipped_episodes) ? data.skipped_episodes : [];
      const skippedNotice = skipped.length
        ? "\\n\\n⚠️ " + skipped.length + " unavailable episode page(s) were skipped. Showing the " +
          episodes.length + " episode(s) that could be inspected."
        : "";
      await editStatus(sock, chat, status?.key, episodeMenu(episodes) + skippedNotice);
    } catch (error) {
      await reply("❌ Could not inspect the XAnime episode page.\n" +
        String(error.message || "Unknown error").slice(0, 700));
    } finally {
      active.delete(key);
    }
  },

  async downloadAll({ episodes, quality, allMode, promptKey, key, reply, sock, chat, msg, config }) {
    active.add(key);
    const workDir = await mkdtemp(path.join(config.tempDir, "xanime-"));
    let completed = 0;
    let lastPercent = -1;
    let lastEditAt = 0;
    try {
      for (const episode of episodes) {
        const label = episode.label || ("Episode " + episode.number);
        await editStatus(sock, chat, promptKey,
          "📥 XAnime — downloading " + label + " (" + quality + ")…\nEpisode " +
          (completed + 1) + "/" + episodes.length);
        const result = await runPython([
          episode.url, "--quality", quality, "-o", workDir
        ], async progress => {
          const now = Date.now();
          if (progress.percent < lastPercent + 5 && now - lastEditAt < 5000) return;
          lastPercent = progress.percent;
          lastEditAt = now;
          try {
            await editStatus(sock, chat, promptKey,
              "📥 XAnime — downloading " + label + " (" + quality + ")…\n" +
              "Episode " + (completed + 1) + "/" + episodes.length + " · " +
              progress.percent.toFixed(1) + "% · " +
              progress.downloaded.toFixed(1) + " / " + progress.total.toFixed(1) + " MB");
          } catch {}
        });

        const savedMatches = [...result.stdout.matchAll(/^Saved:\s*(.+)\s*$/gm)];
        if (!savedMatches.length) throw new Error(label + ": downloader did not report the saved video path.");
        const filePath = path.resolve(savedMatches[savedMatches.length - 1][1].trim());
        if (!filePath.startsWith(path.resolve(workDir) + path.sep)) {
          throw new Error(label + ": downloader returned a file outside its temporary folder.");
        }
        const info = await stat(filePath);
        if (!info.size || info.size > MAX_VIDEO_BYTES) {
          throw new Error(label + ": video is empty or exceeds WhatsApp document size limits.");
        }

        await editStatus(sock, chat, promptKey,
          "📤 XAnime — uploading " + label + " (" + quality + ")…\nFile size: " +
          (info.size / 1048576).toFixed(1) + " MB");
        const sent = await sock.sendMessage(chat, {
          document: { url: filePath },
          mimetype: "video/mp4",
          fileName: path.basename(filePath),
          caption: "✅ XAnime · " + label + " · " + quality + " · " +
            (info.size / 1048576).toFixed(1) + " MB"
        }, { quoted: msg });
        if (!sent?.key?.id) throw new Error(label + ": WhatsApp did not confirm the video upload.");

        completed += 1;
        lastPercent = -1;
      }

      await editStatus(sock, chat, promptKey,
        "✅ XAnime download complete!\n" +
        (episodes.length > 1 ? "Episodes sent: " + completed : "Episode sent successfully.") +
        "\nQuality: " + quality);
    } catch (error) {
      await editStatus(sock, chat, promptKey,
        "❌ XAnime stopped after " + completed + "/" + episodes.length + " episode(s).\n" +
        String(error.message || "Unknown error").slice(0, 700));
    } finally {
      await rm(workDir, { recursive: true, force: true });
      active.delete(key);
    }
  }
};
