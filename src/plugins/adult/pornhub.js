const SEARCH_URL = "https://www.pornhub.com/video/search";
const ALLOWED_HOSTS = new Set(["www.pornhub.com", "pornhub.com"]);
const SESSION_TTL_MS = 2 * 60 * 1000;
const sessions = new Map();

function cleanText(value = "") {
  return String(value).replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/\s+/g, " ").trim();
}
function attr(fragment, names) {
  for (const name of names) {
    const match = fragment.match(new RegExp(name + "\\s*=\\s*[\"']([^\"']+)[\"']", "i"));
    if (match) return cleanText(match[1]);
  }
  return "";
}
function safeVideoUrl(value) {
  try {
    const url = new URL(value, "https://www.pornhub.com");
    if (url.protocol !== "https:" || !ALLOWED_HOSTS.has(url.hostname) || !url.pathname.endsWith("/view_video.php")) return null;
    const key = url.searchParams.get("viewkey");
    return key && /^[a-zA-Z0-9_-]{5,80}$/.test(key) ? url.toString() : null;
  } catch { return null; }
}
function extractSearchResults(html) {
  const results = [];
  const seen = new Set();
  const anchorPattern = /<a\b[^>]*href=["']([^"']*view_video\.php\?[^"']*viewkey=[^"'&]+[^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi;
  for (const match of html.matchAll(anchorPattern)) {
    const url = safeVideoUrl(match[1]);
    if (!url || seen.has(url)) continue;
    const start = Math.max(0, match.index - 1800);
    const end = Math.min(html.length, match.index + match[0].length + 1200);
    const card = html.slice(start, end);
    const title = attr(match[0], ["title", "aria-label"]) ||
      attr(card, ["data-title", "data-video-title"]) || cleanText(match[2]);
    if (!title || title.length < 3) continue;
    const thumbnailRaw = attr(card, ["data-thumb_url", "data-thumb", "data-src", "data-mediumthumb", "src"]);
    let thumbnail = "";
    try {
      const parsed = new URL(thumbnailRaw, "https://www.pornhub.com");
      if (parsed.protocol === "https:" && (parsed.hostname.endsWith(".phncdn.com") || parsed.hostname.endsWith(".pornhub.com"))) thumbnail = parsed.toString();
    } catch {}
    const durationMatch = card.match(/(?:class=["'][^"']*duration[^"']*["'][^>]*>|data-duration=["'])([^<"']+)/i);
    const duration = durationMatch ? cleanText(durationMatch[1]) : "";
    seen.add(url);
    results.push({ title: title.slice(0, 240), url, thumbnail, duration });
    if (results.length >= 4) break;
  }
  return results;
}
function parseFlashvars(html) {
  const patterns = [
    /var\s+flashvars_\d+\s*=\s*(\{[\s\S]*?\});/,
    /(?:window\.)?flashvars_\d+\s*=\s*(\{[\s\S]*?\});/
  ];
  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (!match) continue;
    try { return JSON.parse(match[1].replace(/,\s*([}\]])/g, "$1")); } catch {}
  }
  return null;
}
async function collectMp4Sources(flashvars, pageUrl) {
  const definitions = Array.isArray(flashvars?.mediaDefinitions) ? flashvars.mediaDefinitions : [];
  const results = [];
  const seen = new Set();
  const add = item => {
    if (!item || typeof item.videoUrl !== "string") return;
    const format = String(item.format || "mp4").toLowerCase();
    if (format && format !== "mp4" && format !== "mp4_qs") return;
    let url;
    try {
      url = new URL(item.videoUrl);
      if (url.protocol !== "https:" || !(url.hostname.endsWith(".phncdn.com") || url.hostname === "phncdn.com")) return;
    } catch { return; }
    const quality = Number.parseInt(String(Array.isArray(item.quality) ? item.quality[0] : item.quality || "").replace(/[^0-9]/g, ""), 10);
    if (!quality || seen.has(quality)) return;
    seen.add(quality);
    results.push({ quality, url: url.toString() });
  };
  for (const definition of definitions) {
    if (!definition?.videoUrl || String(definition.format || "").toLowerCase().includes("hls")) continue;
    const mediaUrl = String(definition.videoUrl);
    if (/\.json(?:\?|$)/i.test(mediaUrl) || /\/video\/get_media/i.test(mediaUrl) || definition.remote) {
      try {
        const endpoint = new URL(mediaUrl);
        if (endpoint.protocol !== "https:" || !(endpoint.hostname.endsWith(".phncdn.com") || endpoint.hostname === "phncdn.com" || endpoint.hostname.endsWith(".pornhub.com") || endpoint.hostname === "pornhub.com")) continue;
        const response = await fetch(endpoint, {
          headers: { "User-Agent": "Mozilla/5.0", "Referer": pageUrl },
          signal: AbortSignal.timeout(15000)
        });
        if (!response.ok) continue;
        const data = await response.json();
        if (Array.isArray(data)) data.forEach(add);
      } catch {}
      continue;
    }
    add(definition);
  }
  return results.sort((a, b) => b.quality - a.quality);
}
async function requestPage(url, referer = "https://www.pornhub.com/") {
  const response = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36",
      "Accept": "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
      "Referer": referer
    },
    redirect: "follow",
    signal: AbortSignal.timeout(20000)
  });
  if (!response.ok) throw new Error("Pornhub returned HTTP " + response.status + ".");
  return response.text();
}
function sessionKey(chat, sender) { return chat + ":" + sender; }
function pruneSessions() {
  const now = Date.now();
  for (const [key, value] of sessions) if (now - value.updatedAt > SESSION_TTL_MS) sessions.delete(key);
  while (sessions.size > 500) sessions.delete(sessions.keys().next().value);
}
export default {
  name: "ph",
  aliases: ["pornhub"],
  category: "adult",
  description: "Search Pornhub and select a video",
  async execute({ args, chat, sender, isGroup, reply, logger }) {
    if (isGroup) return reply("🔞 Pornhub search is available in private chats only.");
    const query = args.join(" ").trim();
    if (!query) return reply("🔎 *Usage:* .ph <search query>\nExample: .ph stepsis");
    if (query.length > 100) return reply("⚠️ Search query is too long (maximum 100 characters).");
    try {
      const url = new URL(SEARCH_URL);
      url.searchParams.set("search", query);
      const html = await requestPage(url.toString());
      const results = extractSearchResults(html);
      if (!results.length) return reply("❌ I couldn't find any results. The site may have changed its page or blocked this request.");
      pruneSessions();
      sessions.set(sessionKey(chat, sender), { stage: "result", query, results, updatedAt: Date.now() });
      const lines = results.map((item, index) => "🔸 *" + (index + 1) + "* ❯❯◦ " + item.title);
      return reply("🫣 *PORNHub Search Results*\n🔎 Query: *" + query + "*\n\n🔢 Reply with a number to select a result\n\n" + lines.join("\n"));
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
    if (!/^[1-4]$/.test(value)) return false;
    const index = Number(value) - 1;
    if (session.stage === "result") {
      const selected = session.results[index];
      if (!selected) return reply("⚠️ That result number isn't available. Reply with a number from the list.");
      try {
        const html = await requestPage(selected.url, "https://www.pornhub.com/");
        const flashvars = parseFlashvars(html);
        const title = cleanText(flashvars?.video_title || selected.title).slice(0, 240);
        const duration = cleanText(flashvars?.video_duration || selected.duration || "Unknown");
        const sources = await collectMp4Sources(flashvars, selected.url);
        const qualities = sources.map(item => item.quality);
        const thumbnail = selected.thumbnail || flashvars?.image_url || flashvars?.thumb;
        if (thumbnail && typeof thumbnail === "string" && /^https:\/\//i.test(thumbnail) &&
            (thumbnail.includes(".phncdn.com/") || thumbnail.includes(".pornhub.com/"))) {
          await sock.sendMessage(chat, { image: { url: thumbnail }, caption: "🎬 *" + title + "*\n⏱️ Duration: " + duration + "\n🔗 Video URL: " + selected.url });
        } else {
          await reply("🎬 *" + title + "*\n⏱️ Duration: " + duration + "\n🔗 Video URL: " + selected.url);
        }
        if (!qualities.length) {
          session.stage = "result";
          session.selected = null;
          session.updatedAt = Date.now();
          return reply("⚠️ I couldn't read available MP4 qualities from that video.\\n↩️ You can select another result by replying 1–4. Your search stays active for 2 minutes.");
        }
        session.stage = "quality";
        session.selected = { ...selected, title, duration, qualities, sources };
        session.updatedAt = Date.now();
        return reply("🎥 *Select available quality*\n" + qualities.map((quality, i) => (i + 1) + ". " + quality + "p").join("\n") + "\n\n↩️ Reply with a number.");
      } catch (error) {
        logger?.warn?.({ err: error }, "Pornhub video details failed");
        session.stage = "result";
        session.selected = null;
        session.updatedAt = Date.now();
        return reply("❌ Couldn't load that video's details. You can still choose another result (1–4) for 2 minutes. " + String(error?.message || "").slice(0, 120));
      }
    }
    if (session.stage === "quality") {
      const source = session.selected.sources[index];
      const quality = source?.quality;
      if (!quality) return reply("⚠️ Choose one of the quality numbers shown above.");
      sessions.delete(key);
      return reply("✅ Selected *" + quality + "p* for:\n🎬 " + session.selected.title +
        "\n🔗 Video URL: " + session.selected.url +
        "\n📥 MP4 URL: " + source.url +
        "\n\n⏳ Download sending is not connected yet; this shows the extracted source link for now.");
    }
    return false;
  }
};
