import { PornHub } from "pornhub.js";
import { downloadVideo, getAvailableQualities, inspectVideo } from "../../utils/ytdlp.js";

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

export default {
  name: "ph",
  aliases: ["pornhub"],
  category: "adult",
  description: "Search and download Pornhub videos",
  async execute({ args, chat, sender, reply, logger }) {
    const query = args.join(" ").trim();
    if (!query) return reply("🔎 *Usage:* .ph <search query>\nExample: .ph search terms");
    if (query.length > 100) return reply("⚠️ Search query is too long (maximum 100 characters).");

    try {
      const response = await pornhub.searchVideo(query, { page: 1, order: "Most Relevant" });
      const results = (response?.data || []).map(item => ({
        title: String(item.title || "Untitled video").slice(0, 240),
        url: safeVideoUrl(item.url),
        thumbnail: item.preview,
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
    if (session.stage === "downloading") {
      await reply("⏳ Your selected video is still downloading. Please wait for it to finish.");
      return true;
    }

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
        const info = await inspectVideo(selected.url);
        const qualities = getAvailableQualities(info);
        if (!qualities.length) {
          session.stage = "result";
          session.updatedAt = Date.now();
          return reply("⚠️ yt-dlp couldn't find downloadable video qualities for this result. Try another result (1–" + session.results.length + ").");
        }

        session.stage = "quality";
        session.selected = {
          ...selected,
          title: String(info.title || selected.title).slice(0, 240),
          duration: info.duration_string || selected.duration,
          qualities
        };
        session.updatedAt = Date.now();

        return reply("🎬 *" + session.selected.title + "*\n⏱️ Duration: " + session.selected.duration +
          "\n🔗 " + selected.url + "\n\n🎥 *Available qualities*\n" +
          qualities.map((quality, i) => (i + 1) + ". " + quality + "p + audio").join("\n") +
          "\n\n⬇️ Reply with a number to start downloading.\n↩️ Type back to return to results.");
      } catch (error) {
        logger?.warn?.({ err: error }, "yt-dlp video inspection failed");
        session.stage = "result";
        session.updatedAt = Date.now();
        return reply("❌ Couldn't inspect this video with yt-dlp. It may be unavailable or restricted.\n" +
          String(error?.message || "").slice(0, 220) +
          "\n↩️ Select another result (1–" + session.results.length + ").");
      }
    }

    if (session.stage === "quality") {
      const optionIndex = Number(numericMatch[1]) - 1;
      const quality = session.selected?.qualities?.[optionIndex];
      if (!quality) return reply("⚠️ Choose one of the quality numbers shown above.");

      session.stage = "downloading";
      session.updatedAt = Date.now();
      await reply("⬇️ *Starting download*\n🎬 " + session.selected.title +
        "\n📺 Quality: " + quality + "p + audio\n⏳ Preparing video...");

      let lastReported = 0;
      let downloaded;
      try {
        downloaded = await downloadVideo(session.selected.url, quality, {
          onProgress: async percent => {
            if (percent >= lastReported + 10 && percent < 100) {
              lastReported = percent;
              await reply("⬇️ *Download progress:* " + percent + "%\n🎬 " + session.selected.title +
                "\n📺 " + quality + "p + audio");
            }
          }
        });

        await reply("📤 *Download complete!*\n📺 " + quality + "p + audio\n📦 Uploading video to WhatsApp...");
        await sock.sendMessage(chat, {
          video: { url: downloaded.filePath },
          mimetype: "video/mp4",
          caption: "🎬 " + session.selected.title + "\n📺 " + quality + "p • audio included"
        });

        session.stage = "quality";
        session.updatedAt = Date.now();
        return reply("✅ *Video sent successfully!*\nYou can choose another quality number, another video (v1–v" +
          session.results.length + "), or type back.");
      } catch (error) {
        logger?.warn?.({ err: error }, "Pornhub yt-dlp download or WhatsApp upload failed");
        session.stage = "quality";
        session.updatedAt = Date.now();
        return reply("❌ *Download/send failed.*\n" + String(error?.message || "Please try again.").slice(0, 260) +
          "\n\nYou can retry this quality or choose another one.");
      } finally {
        if (downloaded?.cleanup) await downloaded.cleanup().catch(error => logger?.warn?.({ err: error }, "Could not remove temporary video"));
      }
    }

    return false;
  }
};
