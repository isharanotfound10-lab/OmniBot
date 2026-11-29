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
function normalizeSearchText(value = "") {
  return cleanText(value).normalize("NFKD").toLowerCase().replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "");
}
function extractElementAt(html, index, tag) {
  const openPattern = new RegExp("<" + tag + "\\b[^>]*>", "gi");
  let opening = null;
  for (const match of html.slice(0, index).matchAll(openPattern)) opening = { index: match.index };
  if (!opening) return "";
  const tokenPattern = new RegExp("<\\/?"+ tag + "\\b[^>]*>", "gi");
  tokenPattern.lastIndex = opening.index;
  let depth = 0, match;
  while ((match = tokenPattern.exec(html))) {
    if (/^<\\//.test(match[0])) depth--;
    else if (!/\\/\\s*>$/.test(match[0])) depth++;
    if (depth === 0) return html.slice(opening.index, tokenPattern.lastIndex);
  }
  return "";
}
function extractSearchResults(html, query = "") {
  const results = [];
  const seen = new Set();
  const normalizedQuery = normalizeSearchText(query);
  const queryTokens = String(query).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const anchorPattern = /<a\\b[^>]*>[\\s\\S]*?<\\/a>/gi;
  for (const match of html.matchAll(anchorPattern)) {
    const opening = match[0].match(/^<a\\b[^>]*>/i)?.[0] || "";
    const url = safeVideoUrl(attr(opening, ["href"]));
    if (!url || seen.has(url)) continue;
    const card = extractElementAt(html, match.index, "li") || extractElementAt(html, match.index, "div") || match[0];
    if (/\\b(?:sponsored|promoted|advertisement|ad[-_ ]?slot)\\b/i.test(card.slice(0, 500))) continue;
    const title = attr(opening, ["title", "aria-label", "data-title"]) ||
      attr(card, ["data-title", "data-video-title"]) ||
      cleanText(match[0].replace(/^<a\\b[^>]*>/i, "").replace(/<\\/a>$/i, ""));
    const normalizedTitle = normalizeSearchText(title);
    const relevant = !normalizedQuery || normalizedTitle.includes(normalizedQuery) ||
      (queryTokens.length > 0 && queryTokens.every(token => normalizedTitle.includes(normalizeSearchText(token))));
    if (!title || title.length < 3 || !relevant) continue;
    const thumbnailRaw = attr(card, ["data-thumb_url", "data-thumb", "data-src", "data-mediumthumb"]) ||
      attr(match[0], ["data-thumb_url", "data-thumb", "data-src", "src"]);
    let thumbnail = "";
    try {
      const parsed = new URL(thumbnailRaw, "https://www.pornhub.com");
      if (parsed.protocol === "https:" && (parsed.hostname.endsWith(".phncdn.com") || parsed.hostname === "phncdn.com" || parsed.hostname.endsWith(".pornhub.com"))) thumbnail = parsed.toString();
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
  const scripts = [...String(html).matchAll(/<script\\b[^>]*>([\\s\\S]*?)<\\/script>/gi)].map(match => match[1]);
  for (const script of scripts) {
    const assignment = /(?:var\\s+|window\\.)?flashvars_\\d+\\s*=\\s*/g;
    let match;
    while ((match = assignment.exec(script))) {
      const start = script.indexOf("{", assignment.lastIndex);
      if (start < 0) continue;
      let depth = 0, quote = "", escaped = false;
      for (let i = start; i < script.length; i++) {
        const ch = script[i];
        if (quote) {
          if (escaped) escaped = false;
          else if (ch === "\\\\") escaped = true;
          else if (ch === quote) quote = "";
          continue;
        }
        if (ch === '"' || ch === "'") { quote = ch; continue; }
        if (ch === "{") depth++;
        else if (ch === "}" && --depth === 0) {
          const raw = script.slice(start, i + 1).replace(/,\\s*([}\\]])/g, "$1");
          try { return JSON.parse(raw); } catch {}
          break;
        }
      }
    }
  }
  return null;
}
async function collectMp4Sources(flashvars, pageUrl) {
  const definitions = Array.isArray(flashvars?.mediaDefinitions) ? flashvars.mediaDefinitions : [];
  const results = [], seenUrls = new Set(), fetched = new Set();
  const isJsonMediaUrl = value => /\\.json(?:\\?|$)/i.test(value) || /\\/video\\/get_media/i.test(value);
  const isMp4Format = value => ["mp4", "mp4_qs"].includes(String(value || "mp4").toLowerCase());
  const add = item => {
    if (!item || typeof item.videoUrl !== "string" || !item.videoUrl || (item.format && !isMp4Format(item.format)) || isJsonMediaUrl(item.videoUrl)) return;
    let url;
    try {
      url = new URL(item.videoUrl);
      if (url.protocol !== "https:" || !(url.hostname.endsWith(".phncdn.com") || url.hostname === "phncdn.com")) return;
    } catch { return; }
    if (seenUrls.has(url.toString())) return;
    seenUrls.add(url.toString());
    const rawQuality = Array.isArray(item.quality) ? item.quality[0] : item.quality;
    const quality = Number.parseInt(String(rawQuality || "").replace(/[^0-9]/g, ""), 10) || 0;
    results.push({ quality, url: url.toString() });
  };
  for (const definition of definitions) {
    if (!definition?.videoUrl) continue;
    const format = String(definition.format || "").toLowerCase();
    if (format.includes("hls")) continue;
    const mediaUrl = String(definition.videoUrl);
    const shouldFetch = Boolean(definition.remote) || isJsonMediaUrl(mediaUrl) || isMp4Format(format);
    if (shouldFetch && !fetched.has(mediaUrl)) {
      fetched.add(mediaUrl);
      try {
        const endpoint = new URL(mediaUrl);
        if (endpoint.protocol !== "https:" || !(
          endpoint.hostname.endsWith(".phncdn.com") || endpoint.hostname === "phncdn.com" ||
          endpoint.hostname.endsWith(".pornhub.com") || endpoint.hostname === "pornhub.com"
        )) continue;
        const response = await fetch(endpoint, {
          headers: { "User-Agent": "Mozilla/5.0", "Accept": "application/json,text/plain,*/*", "Referer": pageUrl },
          signal: AbortSignal.timeout(15000)
        });
        if (response.ok) {
          const body = await response.text();
          if (body && !body.trimStart().startsWith("<")) {
            const data = JSON.parse(body);
            if (Array.isArray(data) && data.length) { data.forEach(add); continue; }
          }
        }
      } catch {}
    }
    if (isMp4Format(format) || /\\.mp4(?:\\?|$)/i.test(mediaUrl)) add(definition);
  }
  results.sort((a, b) => b.quality - a.quality);
  const unique = [], seenQuality = new Set();
  for (const item of results) {
    const key = item.quality || item.url;
    if (seenQuality.has(key)) continue;
    seenQuality.add(key);
    unique.push(item);
  }
  return unique;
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
      const results = extractSearchResults(html, query);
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
