import { PornHub } from "pornhub.js";

const SESSION_TTL_MS = 2 * 60 * 1000;
const sessions = new Map();
const pornhub = new PornHub();

function safeVideoUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !["www.pornhub.com", "pornhub.com"].includes(url.hostname)) return null;
    if (url.pathname !== "/view_video.php" || !/^[a-zA-Z0-9_-]{5,80}$/.test(url.searchParams.get("viewkey") || "")) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function safeMediaUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !(url.hostname === "phncdn.com" || url.hostname.endsWith(".phncdn.com"))) return null;
    return url.toString();
  } catch {
    return null;
  }
}

export function extractQualityOptions(mediaDefinitions = []) {
  if (!Array.isArray(mediaDefinitions)) return [];
  const seen = new Set();
  const options = [];

  for (const definition of mediaDefinitions) {
    if (!definition || definition.remote || typeof definition.videoUrl !== "string") continue;
    const url = safeMediaUrl(definition.videoUrl);
    if (!url) continue;

    const format = String(definition.format || "unknown").toLowerCase();
    if (!["mp4", "hls", "webm"].includes(format)) continue;

    const rawQualities = Array.isArray(definition.quality) ? definition.quality : [definition.quality];
    const qualities = [...new Set(rawQualities.map(value => Number.parseInt(String(value), 10)).filter(value => Number.isFinite(value) && value > 0))]
      .sort((a, b) => b - a);
    if (!qualities.length) continue;

    const key = format + ":" + url;
    if (seen.has(key)) continue;
    seen.add(key);
    options.push({ qualities, format, url });
  }

  return options.sort((a, b) => Math.max(...b.qualities) - Math.max(...a.qualities));
}

function sessionKey(chat, sender) {
  return chat + ":" + sender;
}

function pruneSessions() {
  const now = Date.now();
  for (const [key, value] of sessions) {
    if (now - value.updatedAt > SESSION_TTL_MS) sessions.delete(key);
  }
  while (sessions.size > 500) sessions.delete(sessions.keys().next().value);
}

function formatOption(option) {
  return option.qualities.map(quality => quality + "p").join(" / ") + " (" + option.format.toUpperCase() + ")";
}

export default {
  name: "ph",
  aliases: ["pornhub"],
  category: "adult",
  description: "Search Pornhub and inspect available video streams",
  async execute({ args, chat, sender, reply, logger }) {

    const query = args.join(" ").trim();
    if (!query) return reply("🔎 *Usage:* .ph <search query>\nExample: .ph stepsis");
    if (query.length > 100) return reply("⚠️ Search query is too long (maximum 100 characters).");

    try {
      const response = await pornhub.searchVideo(query, { page: 1, order: "Most Relevant" });
      const results = (response?.data || []).map(item => ({
        title: String(item.title || "Untitled video").slice(0, 240),
        url: safeVideoUrl(item.url),
        thumbnail: safeMediaUrl(item.preview),
        duration: String(item.duration || "Unknown")
      })).filter(item => item.url);

      if (!results.length) {
        return reply("❌ No results were returned. Pornhub may have changed its page or blocked the request.");
      }

      pruneSessions();
      sessions.set(sessionKey(chat, sender), {
        stage: "result",
        query,
        results,
        updatedAt: Date.now()
      });

      const lines = results.map((item, index) => "🔸 *" + (index + 1) + "* ❯❯◦ " + item.title + "\n   ⏱️ " + item.duration);
      return reply("🫣 *PORNHub Search Results*\n🔎 Query: *" + query + "*\n📚 Results on this page: *" + results.length + "*\n\n🔢 Reply with any result number to select it\n\n" + lines.join("\n"));
    } catch (error) {
      logger?.warn?.({ err: error }, "Pornhub search failed");
      return reply("❌ *Pornhub search failed.*\n" + String(error?.message || "Please try again later.").slice(0, 180));
    }
  },

  async handleMessage({ chat, sender, text, reply, sock, logger }) {
    const key = sessionKey(chat, sender);
    const session = sessions.get(key);
    if (!session || Date.now() - session.updatedAt > SESSION_TTL_MS) {
      sessions.delete(key);
      return false;
    }

    const value = String(text || "").trim();
    if (value.toLowerCase() === "back" && session.stage === "quality") {
      session.stage = "result";
      session.updatedAt = Date.now();
      return reply("↩️ Back to search results. Reply with any result number (1–" + session.results.length + ").");
    }
    const videoMatch = /^v(\d+)$/i.exec(value);
    const numericMatch = /^(\d+)$/.exec(value);
    if (!videoMatch && !numericMatch) return false;
    const index = Number((videoMatch || numericMatch)[1]) - 1;

    if (session.stage === "result" || videoMatch) {
      const selected = session.results[index];
      if (!selected) return reply("⚠️ That result number isn't available. Choose 1–" + session.results.length + ".");

      try {
        const video = await pornhub.video(selected.url);
        const title = String(video?.title || selected.title).slice(0, 240);
        const duration = video?.durationFormatted || selected.duration || "Unknown";
        const thumbnail = safeMediaUrl(video?.preview || video?.thumb || selected.thumbnail);
        const options = extractQualityOptions(video?.mediaDefinitions);

        const caption = "🎬 *" + title + "*\n⏱️ Duration: " + duration + "\n🔗 Video URL: " + selected.url;
        if (thumbnail) {
          await sock.sendMessage(chat, { image: { url: thumbnail }, caption });
        } else {
          await reply(caption);
        }

        if (!options.length) {
          session.stage = "result";
          session.updatedAt = Date.now();
          return reply("⚠️ The library returned no usable media stream options for this video.\n↩️ Select another result (1–" + session.results.length + ") within 2 minutes.");
        }

        session.stage = "quality";
        session.selected = { ...selected, title, duration, options };
        session.updatedAt = Date.now();

        return reply("🎥 *Available stream options*\n" + options.map((option, i) => (i + 1) + ". " + formatOption(option)).join("\n") +
          "\n\n↩️ Reply with a number.\nℹ️ These are the formats exposed by Pornhub.js; they are not guaranteed to be direct MP4 downloads.");
      } catch (error) {
        logger?.warn?.({ err: error }, "Pornhub video details failed");
        session.stage = "result";
        session.updatedAt = Date.now();
        return reply("❌ Couldn't load that video's details. Select another result (1–" + session.results.length + ") within 2 minutes. " +
          String(error?.message || "").slice(0, 120));
      }
    }

    if (session.stage === "quality") {
      const optionIndex = Number(numericMatch[1]) - 1;
      const option = session.selected?.options?.[optionIndex];
      if (!option) return reply("⚠️ Choose one of the option numbers shown above.");

      session.updatedAt = Date.now();
      return reply("✅ *Selected stream option*\n🎬 " + session.selected.title +
        "\n📺 Quality: " + formatOption(option) +
        "\n🔗 Video URL: " + session.selected.url +
        "\n🌐 Stream URL: " + option.url +
        "\n\nℹ️ pornhub.js provides stream metadata, not a downloader. Sending the video file is not connected yet. Choose another option (number), another video (v1–v" + session.results.length + "), or type back within 2 minutes.");
    }

    return false;
  }
};
