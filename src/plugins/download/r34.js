import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sessionKey, storeSession } from "../../core/reply-session.js";

const scriptPath = fileURLToPath(new URL("../../../scripts/rule34video_search.py", import.meta.url));
const pending = new Map();
const active = new Set();
const TTL = 15 * 60 * 1000;
const SORTS = {
  newest: "post_date",
  views: "video_viewed",
  rating: "rating",
  longest: "duration",
  random: "pseudo_rand",
};


function runPython(args) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [scriptPath, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", chunk => { out += chunk.toString(); });
    child.stderr.on("data", chunk => { err += chunk.toString(); });
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) return reject(new Error((err || "Rule34Video request failed").trim()));
      try { resolve(JSON.parse(out)); }
      catch { reject(new Error("Invalid Rule34Video response.")); }
    });
  });
}

function extractUrl(value) {
  const text = value.replace(/\\/g, "");
  const markdown = text.match(/\]\((https?:\/\/[^)\s]+)\)/i);
  const plain = text.match(/https?:\/\/[^\s<>\]]+/i);
  return (markdown?.[1] || plain?.[0] || "").replace(/[),.]+$/, "");
}

function parseSearchInput(input) {
  const filters = { tag: [], category: [], artist: [] };
  let sort = "post_date";
  const queryParts = [];
  const token = /(?:^|\s)(tag|category|cat|artist|sort):(?:"([^"]+)"|'([^']+)'|(\S+))/gi;
  let last = 0, match;
  while ((match = token.exec(input))) {
    queryParts.push(input.slice(last, match.index));
    const rawKind = match[1].toLowerCase();
    const kind = rawKind === "cat" ? "category" : rawKind;
    const value = (match[2] || match[3] || match[4] || "").trim();
    if (kind === "sort") {
      const normalized = value.toLowerCase();
      sort = SORTS[normalized] || (Object.values(SORTS).includes(normalized) ? normalized : "post_date");
    } else if (value) {
      filters[kind].push(value);
    }
    last = token.lastIndex;
  }
  queryParts.push(input.slice(last));
  return { query: queryParts.join(" ").replace(/\s+/g, " ").trim(), filters, sort };
}

async function getSuggestions(kind, query) {
  const data = await runPython(["suggest", "--kind", kind, "--query", query]);
  return (data.items || []).slice(0, 10);
}

function buildFilterMenu(query, groups, sort) {
  const lines = ["🔎 Rule34Video — filter selection", ""];
  for (const group of groups) {
    lines.push(group.label + ": " + group.query);
    if (!group.items.length) lines.push("No matches found.");
    else group.items.forEach((item, index) => {
      const count = item.total ? " · " + item.total + " videos" : "";
      lines.push((index + 1) + ". " + item.title + count);
    });
    lines.push("");
  }
  lines.push("Reply with one number per section, separated by commas.");
  lines.push("Example: 2,2,1 · Reply 0 to skip a section.");
  if (sort !== "post_date") lines.push("Sorting: " + sort);
  lines.push("Multiple choices in one section: use + (example: 1+3).");
  lines.push("This selection expires in 10 minutes.");
  return lines.join("\n").slice(0, 4000);
}

function buildResultsMenu(results, page, totalPages) {
  const heading = "🔎 Rule34Video — page " + page + "/" + totalPages + " (" + results.length + " results)\n\n";
  const lines = results.map((item, index) =>
    (index + 1) + ". " + item.title + (item.duration ? " · " + item.duration : "")
  );
  const footer = "\n\nReply with a result number to download it." +
    (page < totalPages ? '\nReply "Next page" to load the next website page.' : "");
  const text = heading + lines.join("\n") + footer;
  if (text.length > 64000) throw new Error("This page has too many results to fit in one WhatsApp message (" + text.length + " characters).");
  return text;
}

async function deleteMessage(sock, chat, key) {
  if (key) try { await sock.sendMessage(chat, { delete: key }); } catch {}
}

function parseSelections(answer, groups) {
  const sections = answer.split(",").map(value => value.trim());
  if (sections.length !== groups.length || sections.some(value => !/^(?:0|\d+(?:\+\d+)*)$/.test(value))) return null;
  const selected = { tag: [], category: [], artist: [] };
  for (let index = 0; index < groups.length; index++) {
    const value = sections[index];
    if (value === "0") continue;
    const choices = [...new Set(value.split("+").map(Number))];
    for (const choice of choices) {
      if (choice < 1 || choice > groups[index].items.length) return null;
      selected[groups[index].kind].push(groups[index].items[choice - 1].id);
    }
  }
  return selected;
}

async function executeSearch(ctx, state, promptKey, sourceStateKey) {
  const { sock, chat, reply, msg, config } = ctx;
  const workDir = await mkdtemp(path.join(config.tempDir, "r34-search-"));
  try {
  const screenshotPath = path.join(workDir, "r34-results.png");
  const args = [
    "search", "--query", state.query, "--page", String(state.page || 1),
    "--tag-ids", state.selected.tag.join(","),
    "--category-ids", state.selected.category.join(","),
    "--model-ids", state.selected.artist.join(","),
    "--sort", state.sort, "--screenshot", screenshotPath,
  ];
  await deleteMessage(sock, chat, msg?.key);
  await sock.sendMessage(chat, { text: "🔎 Searching Rule34Video…" + (state.sort !== "post_date" ? "\nSort: " + state.sort : ""), edit: promptKey });
  try {
    const data = await runPython(args);
    if (!data.results?.length) {
      const diagnostic = data.diagnostic?.body ? "\n\n" + data.diagnostic.body.slice(0, 300) : "";
      await sock.sendMessage(chat, { text: "❌ No matching Rule34Video videos found." + diagnostic, edit: promptKey });
      pending.delete(sourceStateKey);
      return;
    }
    const listing = buildResultsMenu(data.results, data.page || state.page || 1, data.total_pages || state.page || 1);
    const screenshot = await readFile(data.screenshot || screenshotPath);
    await sock.sendMessage(chat, { image: screenshot, caption: "🔎 Rule34Video — results screenshot" });
    const image = await sock.sendMessage(chat, { text: listing });
    const session = { mode: "results", key: state.key, query: state.query, page: data.page || state.page || 1,
      totalPages: data.total_pages || state.page || 1, results: data.results,
      promptKey: image?.key, createdAt: Date.now(), selected: state.selected, sort: state.sort };
    storeSession(pending, state.key, image?.key, session);
    await deleteMessage(sock, chat, promptKey);
    pending.delete(sourceStateKey);
  } catch (error) {
    await sock.sendMessage(chat, { text: "❌ Rule34Video search failed.\n" + String(error.message || error).slice(0, 500), edit: promptKey });
    pending.delete(sourceStateKey);
  }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

async function handleReply(ctx, stateKey, current, answer) {
  const { sock, chat, reply, msg, plugins } = ctx;
  if (current.mode === "quality") {
    if (!/^\d+$/.test(answer)) return reply("❌ Reply with a quality number.");
    const selected = current.options[Number(answer) - 1];
    if (!selected) return reply("❌ Choose a quality from 1 to " + current.options.length + ".");
    const downloader = plugins?.find(plugin => plugin.name === "r34dl");
    if (!downloader?.download) return reply("❌ The existing Rule34Video downloader plugin is not loaded.");
    pending.delete(stateKey);
    return downloader.download({ url: current.url, selected, promptKey: current.promptKey, reply, sock, chat, config: ctx.config });
  }

  if (current.mode === "filters") {
    const selected = parseSelections(answer, current.groups);
    if (!selected) return reply("❌ Please reply with one selection per section, like 2,2,1. Use 0 to skip a section or + for multiple choices.");
    return executeSearch(ctx, { ...current, selected }, current.promptKey, stateKey);
  }

  if (["next", "next page"].includes(answer)) {
    if (current.page >= current.totalPages) return reply("ℹ️ You're already on the last Rule34Video page.");
    return executeSearch(ctx, { ...current, page: current.page + 1 }, current.promptKey, stateKey);
  }
  if (!/^\d+$/.test(answer)) return reply('❌ Reply with a video number or "Next page".');
  const index = Number(answer) - 1;
  if (index < 0 || index >= current.results.length) return reply("❌ Choose a video from 1 to " + current.results.length + ".");
  // Keep the original results session alive so more than one result can be selected.
  // It expires naturally after TTL, or is replaced when the user loads another page.
  await deleteMessage(sock, chat, msg?.key);
  const downloader = plugins?.find(plugin => plugin.name === "r34dl");
  if (!downloader?.getOptions || !downloader?.download) return reply("❌ The existing Rule34Video downloader plugin is not loaded.");
  try {
    const selectedVideo = current.results[index];
    const options = await downloader.getOptions(selectedVideo.url);
    const qualityMenu = "🎞️ Rule34Video — choose a quality:\n\n" +
      options.map((item, optionIndex) => (optionIndex + 1) + ". " + item.label + " — " + item.size).join("\n") +
      "\\n\\nReply with a quality number. Selection expires in 15 minutes.";
    if (!/^\d+$/.test(answer)) return reply("❌ Reply with a quality number.");
    let prompt;
    if (selectedVideo.thumbnail) {
      try {
        const thumbnailUrl = new URL(selectedVideo.thumbnail);
        if (["http:", "https:"].includes(thumbnailUrl.protocol)) prompt = await sock.sendMessage(chat, { image: { url: selectedVideo.thumbnail }, caption: qualityMenu });
      } catch {}
    }
    if (!prompt) prompt = await reply(qualityMenu);
    storeSession(pending, current.key, prompt?.key, { mode: "quality", url: selectedVideo.url, options, promptKey: prompt?.key, createdAt: Date.now() });
    return prompt;
  } catch (error) {
    return reply("❌ Could not load Rule34Video quality options.\n" + String(error.message || error).slice(0, 700));
  }
}

export default {
  name: "r34",
  aliases: [],
  category: "download",
  description: "Search Rule34Video with tag, category and artist filters",
  async execute(ctx) {
    const { args, reply, sock, chat, senderJid, sender, plugins, config } = ctx;
    const key = chat + ":" + (senderJid || sender);
    const input = args.join(" ").trim();
    const stateKey = sessionKey(ctx, key);
    const current = pending.get(stateKey);

    if (args[0]?.toLowerCase() === "reply") {
      if (!current || Date.now() - current.createdAt > TTL) {
        if (current) pending.delete(stateKey);
        return reply("⌛ That Rule34Video selection expired. Search again.");
      }
      const answer = args.slice(1).join(" ").trim().toLowerCase();
      return handleReply(ctx, stateKey, current, answer);
    }

    const url = extractUrl(input);
    if (url) {
      const downloader = plugins?.find(plugin => plugin.name === "r34dl");
      if (!downloader) return reply("❌ The existing Rule34Video downloader plugin is not loaded.");
      return downloader.execute({ ...ctx, args: [url], command: "r34dl" });
    }
    if (!input) return reply("ℹ️ Usage: .r34 <words> [tag:... category:.../cat:... artist:... sort:newest|views|rating|longest|random]");
    if (active.has(key)) return reply("⏳ A Rule34Video search is already running for you.");
    active.add(key);
    try {
      const parsed = parseSearchInput(input);
      const requested = [
        ["tag", "Tags", parsed.filters.tag],
        ["category", "Categories", parsed.filters.category],
        ["artist", "Artists", parsed.filters.artist],
      ].filter(([, , values]) => values.length);
      if (!requested.length) {
        const workDir = await mkdtemp(path.join(config.tempDir, "r34-search-"));
        try {
        const screenshotPath = path.join(workDir, "r34-results.png");
        const status = await reply("🔎 Searching Rule34Video for: " + (parsed.query || "all videos"));
        const data = await runPython(["search", "--query", parsed.query, "--page", "1", "--sort", parsed.sort, "--screenshot", screenshotPath]);
        if (!data.results?.length) {
          const diagnostic = data.diagnostic?.body ? "\n\n" + data.diagnostic.body.slice(0, 300) : "";
          return sock.sendMessage(chat, { text: "❌ No matching Rule34Video videos found." + diagnostic, edit: status?.key });
        }
        const listing = buildResultsMenu(data.results, data.page || 1, data.total_pages || 1);
        const screenshot = await readFile(data.screenshot || screenshotPath);
        await sock.sendMessage(chat, { image: screenshot, caption: "🔎 Rule34Video — results screenshot" });
        const image = await sock.sendMessage(chat, { text: listing });
        const session = { mode: "results", key, query: parsed.query, page: data.page || 1,
          totalPages: data.total_pages || 1, results: data.results,
          promptKey: image?.key, createdAt: Date.now(), selected: { tag: [], category: [], artist: [] }, sort: parsed.sort };
        storeSession(pending, key, image?.key, session);
        await deleteMessage(sock, chat, status?.key);
        return;
        } finally {
          await rm(workDir, { recursive: true, force: true });
        }
      }

      const groups = [];
      for (const [kind, label, values] of requested) {
        for (const query of values) {
          const items = await getSuggestions(kind, query);
          groups.push({ kind, label, query, items });
        }
      }
      const status = await reply("🔎 Finding matching tags, categories and artists…");
      const prompt = buildFilterMenu(parsed.query, groups, parsed.sort);
      const sent = await sock.sendMessage(chat, { text: prompt });
      await deleteMessage(sock, chat, status?.key);
      storeSession(pending, key, sent?.key, {
        mode: "filters", key, query: parsed.query, groups, sort: parsed.sort,
        promptKey: sent?.key, createdAt: Date.now(), page: 1,
      });
    } catch (error) {
      await reply("❌ Rule34Video search failed.\n" + String(error.message || error).slice(0, 500));
    } finally {
      active.delete(key);
    }
  },
};
