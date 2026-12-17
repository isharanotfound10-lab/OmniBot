import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm, stat, unlink } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sessionKey, storeSession } from "../../core/reply-session.js";

const enginePath = fileURLToPath(new URL("../../../scripts/hentaigasm_engine.py", import.meta.url));
const downloaderPath = fileURLToPath(new URL("../../../scripts/direct_file_downloader.py", import.meta.url));
const pending = new Map();
const active = new Set();
const TTL = 20 * 60 * 1000;
const SPLIT_THRESHOLD = Math.floor(1.8 * 1024 * 1024 * 1024);
const PART_BYTES = 1024 * 1024 * 1024;

function runPython(script, args, onProgress) {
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
        const byteProgress = line.match(/^PROGRESS:(\d+):(\d+):(\d+)$/);
        const textProgress = line.match(/Downloaded\s+([\d.]+)\s*\/\s*([\d.]+)\s*MB\s*\(([\d.]+)%\)/i);
        if (byteProgress) Promise.resolve(onProgress?.({
          percent: Number(byteProgress[1]),
          downloaded: Number(byteProgress[2]),
          total: Number(byteProgress[3])
        })).catch(() => {});
        else if (textProgress) Promise.resolve(onProgress?.({
          downloaded: Number(textProgress[1]), total: Number(textProgress[2]), percent: Number(textProgress[3])
        })).catch(() => {});
      }
    });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) return reject(new Error((stderr || stdout || "Python task failed").trim().slice(-1200)));
      resolve({ stdout, stderr });
    });
  });
}

function parseJson(stdout, label) {
  try { return JSON.parse(stdout.trim()); }
  catch { throw new Error(label + " returned invalid JSON."); }
}

function keyFor(chat, senderJid, sender) {
  return chat + ":" + (senderJid || sender);
}

async function deleteMessage(sock, chat, key) {
  if (key) try { await sock.sendMessage(chat, { delete: key }); } catch {}
}

async function editStatus(sock, chat, key, text) {
  if (key) return sock.sendMessage(chat, { text, edit: key });
}

function menu(title, items, instruction) {
  return [
    title,
    "",
    ...items.map((item, index) => (index + 1) + ". " + item.title),
    "",
    instruction,
    "Selection expires in 20 minutes."
  ].join("\n");
}

function parseEpisodeSelection(answer, episodes) {
  const value = answer.trim().toLowerCase();
  if (/^(?:all|all episodes|all eps)$/i.test(value)) return episodes;
  if (!/^\d+(?:[\s,+]+\d+)*$/.test(value)) return null;
  const indexes = [...new Set(value.split(/[\s,+]+/).filter(Boolean).map(Number))];
  if (!indexes.length || indexes.some(number => number < 1 || number > episodes.length)) return null;
  return indexes.map(number => episodes[number - 1]);
}

function partFilename(filename, index) {
  const extension = path.extname(filename);
  const stem = extension ? filename.slice(0, -extension.length) : filename;
  return stem + ".part" + String(index).padStart(2, "0") + extension;
}

async function splitIntoParts(filePath, workDir, filename, size) {
  const parts = [];
  const count = Math.ceil(size / PART_BYTES);
  for (let index = 0; index < count; index += 1) {
    const start = index * PART_BYTES;
    const end = Math.min(size - 1, start + PART_BYTES - 1);
    const partPath = path.join(workDir, partFilename(filename, index + 1));
    await pipeline(
      createReadStream(filePath, { start, end }),
      createWriteStream(partPath)
    );
    parts.push({ path: partPath, filename: path.basename(partPath) });
  }
  return parts;
}

function extractUrl(input) {
  const match = input.match(/https?:\/\/[^\s<>\]]+/i);
  return (match?.[0] || "").replace(/[),.]+$/, "");
}

export default {
  name: "hentaigasm",
  aliases: ["hgasm"],
  category: "download",
  description: "Search HentaiGasm, select episodes, and download them to WhatsApp",

  async execute(context) {
    const { args, reply, sock, chat, senderJid, sender, config, msg } = context;
    const fallback = keyFor(chat, senderJid, sender);
    const replyKey = sessionKey(context, fallback);
    const current = pending.get(replyKey);
    const input = args.join(" ").trim();

    if (args[0]?.toLowerCase() === "reply") {
      if (!current || Date.now() - current.createdAt > TTL) {
        pending.delete(replyKey);
        return reply("⌛ That HentaiGasm selection expired. Start a new search with .hentaigasm <query>.");
      }
      const answer = args.slice(1).join(" ").trim();
      if (current.stage === "results") {
        if (["next", "next page"].includes(answer.toLowerCase())) {
          if (active.has(fallback)) return reply("⏳ Your next HentaiGasm page is already loading.");
          active.add(fallback);
          const workDir = await mkdtemp(path.join(config.tempDir, "hentaigasm-search-"));
          try {
            const nextPage = (current.page || 1) + 1;
            const screenshotPath = path.join(workDir, "hentaigasm-results.png");
            const result = await runPython(enginePath, ["search", current.query, "--screenshot", screenshotPath, "--page", String(nextPage)]);
            const data = parseJson(result.stdout, "HentaiGasm search");
            if (!data.results?.length) return reply("ℹ️ There are no more HentaiGasm search results.");
            const screenshot = await readFile(data.screenshot || screenshotPath);
            await sock.sendMessage(chat, { image: screenshot, caption: "🔎 HentaiGasm — results screenshot (page " + nextPage + ")" });
            const listing = menu("🔎 HentaiGasm — search results (page " + nextPage + "; " + data.count + " found)", data.results,
              "Reply with a result number to open its episode list, or NEXT PAGE.");
            if (listing.length > 64000) throw new Error("This page has too many results to fit in one WhatsApp message.");
            const prompt = await reply(listing);
            await deleteMessage(sock, chat, current.promptKey);
            storeSession(pending, fallback, prompt?.key, {
              stage: "results", query: current.query, results: data.results,
              page: nextPage, promptKey: prompt?.key, createdAt: Date.now()
            });
          } catch (error) {
            await reply("❌ Could not load the next HentaiGasm page. " + String(error.message || error).slice(0, 600));
          } finally {
            await rm(workDir, { recursive: true, force: true });
            active.delete(fallback);
          }
          return;
        }
        if (!/^\\d+$/.test(answer)) return reply("❌ Reply with a result number or NEXT PAGE.");
        const selected = current.results[Number(answer) - 1];
        if (!selected) return reply("❌ Choose a result from 1 to " + current.results.length + ".");
        if (active.has(fallback)) return reply("⏳ A HentaiGasm request is already running for you.");
        active.add(fallback);
        try {
          const status = await reply("📚 HentaiGasm — loading the episode list…");
          const result = await runPython(enginePath, ["episodes", selected.url]);
          const data = parseJson(result.stdout, "HentaiGasm episode inspector");
          if (!data.episodes?.length) throw new Error("No episodes were found for this series.");
          await deleteMessage(sock, chat, current.promptKey);
          const prompt = await reply(menu(
            "🎬 HentaiGasm — choose episodes",
            data.episodes,
            "Reply with one number, multiple numbers separated by commas, or ALL."
          ));
          await deleteMessage(sock, chat, status?.key);
          pending.delete(replyKey);
          storeSession(pending, fallback, prompt?.key, {
            stage: "episodes", episodes: data.episodes, seriesUrl: data.series_url,
            selectedResult: selected, promptKey: prompt?.key, createdAt: Date.now()
          });
        } catch (error) {
          await reply("❌ Could not load the HentaiGasm episode list.\n" +
            String(error.message || "Unknown error").slice(0, 700));
        } finally {
          active.delete(fallback);
        }
        return;
      }

      if (current.stage === "episodes") {
        const selectedEpisodes = parseEpisodeSelection(answer, current.episodes);
        if (!selectedEpisodes) {
          return reply("❌ Choose episode numbers from 1 to " + current.episodes.length +
            ", separated by commas, or reply ALL.");
        }
        await deleteMessage(sock, chat, current.promptKey);
        pending.delete(replyKey);
        const names = selectedEpisodes.length === current.episodes.length
          ? "all " + selectedEpisodes.length + " episodes"
          : selectedEpisodes.map(item => item.title).join(", ");
        const prompt = await reply(
          "⬇️ HentaiGasm — confirm download\n\n" + names +
          "\n\nReply YES to download sequentially, or NO to cancel."
        );
        storeSession(pending, fallback, prompt?.key, {
          ...current, stage: "confirm", selectedEpisodes,
          promptKey: prompt?.key, createdAt: Date.now()
        });
        return;
      }

      if (current.stage === "confirm") {
        const choice = answer.toLowerCase();
        if (["no", "n", "cancel"].includes(choice)) {
          pending.delete(replyKey);
          return editStatus(sock, chat, current.promptKey, "✖️ HentaiGasm download cancelled.");
        }
        if (!["yes", "y"].includes(choice)) return reply("Reply YES to start or NO to cancel.");
        pending.delete(replyKey);
        return this.downloadAll({
          episodes: current.selectedEpisodes, promptKey: current.promptKey,
          reply, sock, chat, msg, config, key: fallback
        });
      }
      return reply("❌ That HentaiGasm selection is no longer valid. Start a new search.");
    }

    if (!input) return reply("ℹ️ Usage: .hentaigasm <search query>");
    if (active.has(fallback)) return reply("⏳ A HentaiGasm search or download is already running for you.");

    const url = extractUrl(input);
    if (url) return reply("ℹ️ Search with .hentaigasm <query>, then reply to a result number.");

    active.add(fallback);
    const workDir = await mkdtemp(path.join(config.tempDir, "hentaigasm-search-"));
    let status;
    try {
      status = await reply("🔎 Searching HentaiGasm for: " + input);
      const screenshotPath = path.join(workDir, "hentaigasm-results.png");
      const result = await runPython(enginePath, ["search", input, "--screenshot", screenshotPath, "--page", "1"]);
      const data = parseJson(result.stdout, "HentaiGasm search");
      if (!data.results?.length) {
        const d = data.diagnostics || {};
        const details = [
          "Container: " + (d.container_found ? "found" : "missing"),
          "Cards: " + (d.card_count ?? "n/a"),
          "Clip links: " + (d.cards_with_clip_link ?? "n/a"),
          "Any links: " + (d.cards_with_any_link ?? "n/a"),
          "Titles: " + (d.cards_with_title ?? "n/a"),
          "HTTPS: " + (d.https_site_links ?? "n/a"),
          "HTTP: " + (d.http_site_links ?? "n/a"),
          "Relative: " + (d.relative_links ?? "n/a"),
          "Rejected: " + (d.offsite_or_invalid_links ?? "n/a"),
          "Parser cards: " + (d.parser_cards ?? "n/a"),
          "Parser clip links: " + (d.parser_clip_links ?? "n/a"),
          "Selected links: " + (d.parser_links_selected ?? "n/a"),
          "Allowed URLs: " + (d.parser_allowed_site_urls ?? "n/a"),
          "Titles extracted: " + (d.parser_titles_found ?? "n/a"),
          "Duplicates: " + (d.parser_duplicates ?? "n/a"),
          "Parser results: " + (d.parser_results ?? "n/a")
        ].join(" · ");
        await editStatus(sock, chat, status?.key,
          "❌ HentaiGasm returned no parsed results.\n" +
          "🔧 Page structure: " + details + "\n" +
          "This diagnostic contains structure counts only; no page text or media.");
        return;
      }
      const screenshot = await readFile(data.screenshot || screenshotPath);
      await sock.sendMessage(chat, {
        image: screenshot,
        caption: "🔎 HentaiGasm — search results screenshot"
      });
      const results = data.results;
      const listing = menu("🔎 HentaiGasm — search results (page 1; " + results.length + " found)", results,
        "Reply with a result number to open its episode list, or NEXT PAGE.");
      if (listing.length > 64000) throw new Error("This page has too many results to fit in one WhatsApp message (" + listing.length + " characters).");
      const prompt = await reply(listing);
      await deleteMessage(sock, chat, status?.key);
      storeSession(pending, fallback, prompt?.key, {
        stage: "results", query: input, results, page: 1, promptKey: prompt?.key, createdAt: Date.now()
      });
    } catch (error) {
      await editStatus(sock, chat, status?.key,
        "❌ HentaiGasm search failed.\n" + String(error.message || "Unknown error").slice(0, 700));
    } finally {
      await rm(workDir, { recursive: true, force: true });
      active.delete(fallback);
    }
  },

  async downloadAll({ episodes, promptKey, reply, sock, chat, msg, config, key }) {
    if (active.has(key)) return reply("⏳ A HentaiGasm download is already running for you.");
    active.add(key);
    const workDir = await mkdtemp(path.join(config.tempDir, "hentaigasm-download-"));
    let completed = 0;
    let currentPercent = -1;
    let lastEditAt = 0;
    try {
      const failures = [];
      for (let episodeIndex = 0; episodeIndex < episodes.length; episodeIndex += 1) {
        const episode = episodes[episodeIndex];
        let downloadedPath = null;
        let generatedParts = [];
        try {
          await editStatus(sock, chat, promptKey,
            "📥 HentaiGasm — preparing " + episode.title + "…\nEpisode " +
            (episodeIndex + 1) + "/" + episodes.length);
          const mediaResult = await runPython(enginePath, ["media", episode.url]);
          const media = parseJson(mediaResult.stdout, "HentaiGasm media resolver");
          const downloadResult = await runPython(downloaderPath, [
            media.download_url, "--output", workDir, "--connections", "32", "--referer", episode.url
          ], async progress => {
            const now = Date.now();
            if (progress.percent < currentPercent + 3 && now - lastEditAt < 3500) return;
            currentPercent = progress.percent;
            lastEditAt = now;
            await editStatus(sock, chat, promptKey,
              "📥 HentaiGasm — downloading " + episode.title + "…\n" +
              "Episode " + (episodeIndex + 1) + "/" + episodes.length + " · " +
              progress.percent.toFixed(1) + "%");
          });
          const resultLine = downloadResult.stdout.split(/\r?\n/).find(line => line.startsWith("RESULT:"));
          if (!resultLine) throw new Error("Downloader did not return a file result.");
          const downloaded = JSON.parse(resultLine.slice("RESULT:".length));
          const filePath = path.resolve(downloaded.path);
          if (!filePath.startsWith(path.resolve(workDir) + path.sep)) {
            throw new Error("Downloader returned a path outside its temporary folder.");
          }
          downloadedPath = filePath;
          const info = await stat(filePath);
          if (!info.size) throw new Error("The downloaded video is empty.");
          if (!/\.mp4$/i.test(filePath) && !String(downloaded.mimetype || "").toLowerCase().startsWith("video/")) {
            throw new Error("The DOWNLOAD button did not return an MP4 video.");
          }

          if (info.size > SPLIT_THRESHOLD) {
            generatedParts = await splitIntoParts(filePath, workDir, path.basename(filePath), info.size);
          } else {
            generatedParts = [{ path: filePath, filename: path.basename(filePath) }];
          }

          for (let partIndex = 0; partIndex < generatedParts.length; partIndex += 1) {
            const part = generatedParts[partIndex];
            await editStatus(sock, chat, promptKey,
              "📤 HentaiGasm — uploading " + episode.title + "…" +
              (generatedParts.length > 1 ? "\nPart " + (partIndex + 1) + "/" + generatedParts.length : "") +
              "\nEpisode " + (episodeIndex + 1) + "/" + episodes.length);
            const sent = await sock.sendMessage(chat, {
              document: { url: part.path },
              mimetype: "video/mp4",
              fileName: part.filename,
              caption: generatedParts.length > 1
                ? "📦 HentaiGasm · " + episode.title + " · Part " + (partIndex + 1) + "/" + generatedParts.length
                : "✅ HentaiGasm · " + episode.title
            }, { quoted: msg });
            if (!sent?.key?.id) throw new Error("WhatsApp did not confirm upload of part " + (partIndex + 1) + ".");
            await unlink(part.path).catch(() => {});
          }
          await unlink(filePath).catch(() => {});
          downloadedPath = null;
          generatedParts = [];
          completed += 1;
        } catch (error) {
          if (downloadedPath) await unlink(downloadedPath).catch(() => {});
          for (const part of generatedParts) await unlink(part.path).catch(() => {});
          failures.push({ title: episode.title, message: String(error.message || error).slice(0, 220) });
        }
        currentPercent = -1;
      }
      const summary = failures.length
        ? "⚠️ HentaiGasm finished with some failures.\nEpisodes sent: " + completed + "/" + episodes.length +
          "\nFailed: " + failures.map(item => item.title + " (" + item.message + ")").join("; ").slice(0, 900)
        : "✅ HentaiGasm download complete!\nEpisodes sent: " + completed + "/" + episodes.length;
      await editStatus(sock, chat, promptKey, summary);
    } catch (error) {
      await editStatus(sock, chat, promptKey,
        "❌ HentaiGasm stopped after " + completed + "/" + episodes.length + " episode(s).\n" +
        String(error.message || "Unknown error").slice(0, 750));
    } finally {
      await rm(workDir, { recursive: true, force: true });
      active.delete(key);
    }
  }
};
