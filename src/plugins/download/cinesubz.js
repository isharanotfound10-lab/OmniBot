import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { sessionKey, storeSession } from "../../core/reply-session.js";

const scriptPath = fileURLToPath(new URL("../../../scripts/cinesubz_search.py", import.meta.url));
const pending = new Map();
const active = new Set();
const TTL = 20 * 60 * 1000;
const BASE = "https://cinesubz.net";

function runHelper(action, ...args) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [scriptPath, action, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk.toString(); });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) return reject(new Error((stderr || "CineSubz request failed").trim()));
      try { resolve(JSON.parse(stdout)); }
      catch { reject(new Error("CineSubz returned an invalid response.")); }
    });
  });
}

function userKey(ctx) {
  return ctx.chat + ":" + (ctx.senderJid || ctx.sender);
}

function validPageUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && ["cinesubz.net", "www.cinesubz.net"].includes(url.hostname);
  } catch { return false; }
}

function resultsMenu(results) {
  return [
    "🎬 CineSubz — search results",
    "",
    ...results.map((item, index) => (index + 1) + ". " + item.title + (item.kind === "series" ? " · TV series" : " · Movie")),
    "",
    "Reply with a result number.",
    "Selections expire in 20 minutes."
  ].join("\n").slice(0, 4000);
}

function seasonsMenu(seasons, title) {
  return [
    "📺 " + title + " — choose a season",
    "",
    ...seasons.map((season, index) => (index + 1) + ". " + season.title),
    "",
    "Reply with a season number."
  ].join("\n").slice(0, 4000);
}

function episodesMenu(episodes, title, season) {
  return [
    "🎞️ " + title + " — " + season,
    "",
    ...episodes.map((episode, index) => (index + 1) + ". " + episode.title),
    "",
    (episodes.length + 1) + ". ALL EPISODES IN THIS SEASON",
    "",
    "Reply with one episode number, or choose ALL.",
    "This only opens the matching CineSubz episode pages."
  ].join("\n").slice(0, 4000);
}

async function sendPageLinks(ctx, title, pages, allMode) {
  const lines = [
    "🔗 CineSubz — " + title,
    "",
    allMode ? "Selected season · all listed episodes:" : "Selected episode:",
    ""
  ];
  for (const item of pages) lines.push("• " + item.title + "\n" + item.url);
  lines.push("", "Open these official CineSubz pages to view the available options.");
  await ctx.reply(lines.join("\n").slice(0, 4000));
}

export default {
  name: "cinesubz",
  aliases: ["csz"],
  category: "download",
  description: "Search CineSubz movies and series, then browse seasons and episodes",
  async execute(ctx) {
    const { args, reply, sock, chat, msg } = ctx;
    const input = args.join(" ").trim();
    const fallback = userKey(ctx);
    const key = sessionKey(ctx, fallback);
    const current = pending.get(key);

    if (args[0]?.toLowerCase() === "reply") {
      if (!current || Date.now() - current.createdAt > TTL) {
        pending.delete(key);
        return reply("⌛ That CineSubz selection expired. Search again.");
      }
      const answer = args.slice(1).join(" ").trim();
      if (!/^\d+$/.test(answer)) return reply("❌ Reply with the number shown in the CineSubz menu.");
      const choice = Number(answer) - 1;

      if (current.stage === "results") {
        if (choice < 0 || choice >= current.results.length) return reply("❌ Choose a result from 1 to " + current.results.length + ".");
        const selected = current.results[choice];
        if (!validPageUrl(selected.url)) return reply("❌ That result has an invalid CineSubz page URL.");
        if (selected.kind === "movie") {
          pending.delete(key);
          await sock.sendMessage(chat, { text: "🎬 " + selected.title + "\nOfficial CineSubz page:\n" + selected.url }, { quoted: msg });
          return;
        }
        const status = await reply("📺 Loading seasons for " + selected.title + "…");
        try {
          const detail = await runHelper("inspect", selected.url);
          const seasons = (detail.seasons || []).filter(item => validPageUrl(item.url));
          if (!seasons.length) {
            const episodes = (detail.episodes || []).filter(item => validPageUrl(item.url));
            if (!episodes.length) {
              pending.delete(key);
              return sock.sendMessage(chat, { text: "I couldn't identify season or episode pages on that listing. Open the series page instead:\n" + selected.url, edit: status?.key });
            }
            const grouped = new Map();
            for (const episode of episodes) {
              const season = episode.season || "Episodes";
              if (!grouped.has(season)) grouped.set(season, []);
              grouped.get(season).push(episode);
            }
            const derived = [...grouped].map(([title, items]) => ({ title, url: selected.url, episodes: items }));
            const prompt = await reply(seasonsMenu(derived, selected.title));
            pending.delete(key);
            storeSession(pending, fallback, prompt?.key, { stage: "seasons", title: selected.title, seasons: derived, createdAt: Date.now() });
            if (status?.key) try { await sock.sendMessage(chat, { delete: status.key }); } catch {}
            return;
          }
          const prompt = await reply(seasonsMenu(seasons, selected.title));
          pending.delete(key);
          storeSession(pending, fallback, prompt?.key, { stage: "seasons", title: selected.title, seasons, createdAt: Date.now() });
          if (status?.key) try { await sock.sendMessage(chat, { delete: status.key }); } catch {}
        } catch (error) {
          const text = "❌ Could not read that CineSubz series page.\n" + String(error.message || error).slice(0, 500);
          if (status?.key) await sock.sendMessage(chat, { text, edit: status.key });
          else await reply(text);
        }
        return;
      }

      if (current.stage === "seasons") {
        if (choice < 0 || choice >= current.seasons.length) return reply("❌ Choose a season from 1 to " + current.seasons.length + ".");
        const season = current.seasons[choice];
        const status = await reply("🎞️ Loading " + season.title + "…");
        try {
          let episodes = season.episodes || [];
          if (!episodes.length) {
            const detail = await runHelper("inspect", season.url);
            episodes = detail.episodes || [];
          }
          episodes = episodes.filter(item => validPageUrl(item.url));
          if (!episodes.length) {
            pending.delete(key);
            return sock.sendMessage(chat, { text: "I couldn't identify episode pages for " + season.title + ". Open the CineSubz season page:\n" + season.url, edit: status?.key });
          }
          const prompt = await reply(episodesMenu(episodes, current.title, season.title));
          pending.delete(key);
          storeSession(pending, fallback, prompt?.key, { stage: "episodes", title: current.title, season: season.title, episodes, createdAt: Date.now() });
          if (status?.key) try { await sock.sendMessage(chat, { delete: status.key }); } catch {}
        } catch (error) {
          const text = "❌ Could not read the season page.\n" + String(error.message || error).slice(0, 500);
          if (status?.key) await sock.sendMessage(chat, { text, edit: status.key });
          else await reply(text);
        }
        return;
      }

      if (current.stage === "episodes") {
        if (choice === current.episodes.length) {
          pending.delete(key);
          return sendPageLinks(ctx, current.title + " · " + current.season, current.episodes, true);
        }
        if (choice < 0 || choice >= current.episodes.length) return reply("❌ Choose an episode from 1 to " + current.episodes.length + ", or " + (current.episodes.length + 1) + " for the whole selected season.");
        pending.delete(key);
        return sendPageLinks(ctx, current.title + " · " + current.season, [current.episodes[choice]], false);
      }
      return reply("❌ That CineSubz selection is no longer valid. Search again.");
    }

    if (!input) return reply("ℹ️ Usage: .cinesubz <movie or series name>");
    if (active.has(fallback)) return reply("⏳ A CineSubz search is already running for you.");
    active.add(fallback);
    try {
      const status = await reply("🔎 Searching CineSubz for: " + input);
      const data = await runHelper("search", input);
      const results = (data.results || []).filter(item => item.title && validPageUrl(item.url)).slice(0, 15);
      if (!results.length) {
        const text = "❌ No CineSubz results found. Try another title.";
        if (status?.key) await sock.sendMessage(chat, { text, edit: status.key });
        else await reply(text);
        return;
      }
      const prompt = await reply(resultsMenu(results));
      if (status?.key) try { await sock.sendMessage(chat, { delete: status.key }); } catch {}
      storeSession(pending, fallback, prompt?.key, { stage: "results", results, createdAt: Date.now() });
    } catch (error) {
      await reply("❌ CineSubz search failed.\n" + String(error.message || error).slice(0, 600));
    } finally {
      active.delete(fallback);
    }
  }
};
