import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(new URL("../../../scripts/rule34video_search.py", import.meta.url));
const pending = new Map();
const active = new Set();
const TTL = 20 * 60 * 1000;
const SORTS = {
  newest: "post_date",
  views: "video_viewed",
  rating: "rating",
  longest: "duration",
  random: "pseudo_rand",
};

function quotedStateKey(baseKey, msg) {
  const context = Object.values(msg?.message || {}).find(part => part?.contextInfo?.stanzaId)?.contextInfo;
  return context?.stanzaId ? `${baseKey}:${context.stanzaId}` : null;
}

function storePending(baseKey, promptKey, state) {
  const stateKey = promptKey?.id ? `${baseKey}:${promptKey.id}` : baseKey;
  pending.set(stateKey, state);
  pending.set(baseKey, state);
  return stateKey;
}

function clearPending(baseKey, stateKey, state) {
  pending.delete(stateKey);
  const latest = pending.get(baseKey);
  if (latest === state || latest?.promptKey?.id === state?.promptKey?.id) pending.delete(baseKey);
}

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
  lines.push("This selection expires in 20 minutes.");
  return lines.join("\n").slice(0, 4000);
}

function buildResultsMenu(results, page, totalPages, chunkIndex = 0) {
  const heading = "🔎 Rule34Video — search results (Page " + page +
    (totalPages > page ? "/" + totalPages : "") + ")\n\n";
  const footer = "\n\nReply with a video number to download it.\nThis selection expires in 20 minutes.";
  const chunks = [];
  let current = [], length = heading.length;
  for (const item of results) {
    const line = (current.length + 1) + ". " + item.title +
      (item.duration ? " · " + item.duration : "") + "\n";
    if (current.length && length + line.length + footer.length + 24 > 950) {
      chunks.push(current);
      current = [];
      length = heading.length;
    }
    current.push(item);
    length += line.length;
  }
  if (current.length) chunks.push(current);
  const offset = chunks.slice(0, chunkIndex).reduce((sum, chunk) => sum + chunk.length, 0);
  const part = chunks[chunkIndex] || [];
  const nextNumber = offset + part.length + 1;
  const action = chunkIndex < chunks.length - 1 ? "More results" : "Next page";
  const body = heading + part.map((item, index) =>
    (offset + index + 1) + ". " + item.title + (item.duration ? " · " + item.duration : "")
  ).join("\n") + footer;
  return {
    caption: (body + (chunkIndex < chunks.length - 1 || page < totalPages ? "\n" + nextNumber + ". " + action : "")).slice(0, 1024),
    chunks,
  };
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
      clearPending(state.key, sourceStateKey, state);
      return;
    }
    const menu = buildResultsMenu(data.results, data.page, data.total_pages);
    const screenshot = await readFile(data.screenshot || screenshotPath);
    const image = await sock.sendMessage(chat, { image: screenshot, caption: menu.caption });
    await deleteMessage(sock, chat, promptKey);
    clearPending(state.key, sourceStateKey, state);
    storePending(state.key, image?.key, {
      mode: "results", key: state.key, query: state.query, page: data.page,
      totalPages: data.total_pages, results: data.results, chunks: menu.chunks,
      chunkIndex: 0, promptKey: image?.key, screenshot, createdAt: Date.now(), selected: state.selected, sort: state.sort,
    });
  } catch (error) {
    await sock.sendMessage(chat, { text: "❌ Rule34Video search failed.\n" + String(error.message || error).slice(0, 500), edit: promptKey });
    clearPending(state.key, sourceStateKey, state);
  }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

async function handleReply(ctx, stateKey, current, answer) {
  const { sock, chat, reply, msg, plugins } = ctx;
  if (current.mode === "filters") {
    const selected = parseSelections(answer, current.groups);
    if (!selected) return reply("❌ Please reply with one selection per section, like 2,2,1. Use 0 to skip a section or + for multiple choices.");
    return executeSearch(ctx, { ...current, selected }, current.promptKey, stateKey);
  }

  const chunkIndex = current.chunkIndex || 0;
  const part = current.chunks?.[chunkIndex] || current.results;
  const offset = (current.chunks || []).slice(0, chunkIndex).reduce((sum, chunk) => sum + chunk.length, 0);
  const nextNumber = offset + part.length + 1;
  if (answer === String(nextNumber) && chunkIndex < (current.chunks?.length || 1) - 1) {
    const menu = buildResultsMenu(current.results, current.page, current.totalPages, chunkIndex + 1);
    await deleteMessage(sock, chat, msg?.key);
    const image = await sock.sendMessage(chat, { image: current.screenshot, caption: menu.caption });
    await deleteMessage(sock, chat, current.promptKey);
    clearPending(current.key, stateKey, current);
    storePending(current.key, image?.key, { ...current, promptKey: image?.key, chunkIndex: chunkIndex + 1, createdAt: Date.now() });
    return;
  }
  if ((answer === "next" || answer === String(nextNumber)) &&
      chunkIndex === (current.chunks?.length || 1) - 1 && current.page < current.totalPages) {
    if (active.has(current.key)) return reply("⏳ Your next Rule34Video page is already loading.");
    active.add(current.key);
    const workDir = await mkdtemp(path.join(ctx.config.tempDir, "r34-search-"));
    try {
      const screenshotPath = path.join(workDir, "r34-results.png");
      const args = [
        "search", "--query", current.query, "--page", String(current.page + 1),
        "--tag-ids", current.selected.tag.join(","),
        "--category-ids", current.selected.category.join(","),
        "--model-ids", current.selected.artist.join(","),
        "--sort", current.sort, "--screenshot", screenshotPath,
      ];
      const data = await runPython(args);
      if (!data.results?.length) return reply("❌ No more Rule34Video results were found.");
      const menu = buildResultsMenu(data.results, data.page, data.total_pages);
      const screenshot = await readFile(data.screenshot || screenshotPath);
      await deleteMessage(sock, chat, msg?.key);
      const image = await sock.sendMessage(chat, { image: screenshot, caption: menu.caption });
      await deleteMessage(sock, chat, current.promptKey);
      clearPending(current.key, stateKey, current);
      storePending(current.key, image?.key, { ...current, page: data.page, totalPages: data.total_pages, results: data.results, chunks: menu.chunks, chunkIndex: 0, screenshot, promptKey: image?.key, createdAt: Date.now() });
    } catch (error) {
      await reply("❌ Could not load the next Rule34Video page.\n" + String(error.message || error).slice(0, 400));
    } finally {
      await rm(workDir, { recursive: true, force: true });
      active.delete(current.key);
    }
    return;
  }
  if (!/^\d+$/.test(answer)) return reply("❌ Reply with a video number or choose Next.");
  const index = Number(answer) - 1;
  if (index < 0 || index >= current.results.length) return reply("❌ Choose a video from 1 to " + current.results.length + ".");
  clearPending(current.key, stateKey, current);
  await deleteMessage(sock, chat, msg?.key);
  const downloader = plugins?.find(plugin => plugin.name === "r34dl");
  if (!downloader) return reply("❌ The existing Rule34Video downloader plugin is not loaded.");
  return downloader.execute({ ...ctx, args: [current.results[index].url], command: "r34dl" });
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
    const quotedKey = quotedStateKey(key, ctx.msg);
    const stateKey = quotedKey || key;
    const current = pending.get(stateKey);

    if (args[0]?.toLowerCase() === "reply") {
      if (!current || Date.now() - current.createdAt > TTL) {
        if (current) clearPending(key, stateKey, current);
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
        const menu = buildResultsMenu(data.results, 1, data.total_pages);
        const screenshot = await readFile(data.screenshot || screenshotPath);
        const image = await sock.sendMessage(chat, { image: screenshot, caption: menu.caption });
        await deleteMessage(sock, chat, status?.key);
        storePending(key, image?.key, { mode: "results", key, query: parsed.query, page: 1, totalPages: data.total_pages, results: data.results, chunks: menu.chunks, chunkIndex: 0, promptKey: image?.key, screenshot, createdAt: Date.now(), selected: { tag: [], category: [], artist: [] }, sort: parsed.sort });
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
      storePending(key, sent?.key, {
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
