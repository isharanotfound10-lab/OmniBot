import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sessionKey, storeSession } from "../../core/reply-session.js";

const scriptPath = fileURLToPath(new URL("../../../scripts/rule34video_artist_gallery.py", import.meta.url));
const pending = new Map();
const active = new Set();
const TTL = 20 * 60 * 1000;
const MAX_PART_BYTES = 2_000_000_000;

function runPython(args, onProgress) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [scriptPath, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", buffer = "";
    child.stdout.on("data", chunk => {
      const value = chunk.toString();
      stdout += value;
      buffer += value;
      const lines = buffer.split(/[\r\n]+/);
      buffer = lines.pop() || "";
      for (const line of lines) {
        try {
          const item = JSON.parse(line);
          if (item.type === "progress") onProgress?.(item);
        } catch {}
      }
    });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) return reject(new Error((stderr || stdout || "Rule34Video artist gallery failed").trim()));
      const lines = stdout.trim().split(/\r?\n/);
      try { resolve(JSON.parse(lines[lines.length - 1])); }
      catch { reject(new Error("Rule34Video artist gallery returned invalid data.")); }
    });
  });
}

async function editStatus(sock, chat, key, text) {
  if (key) await sock.sendMessage(chat, { text, edit: key });
}
async function deleteMessage(sock, chat, key) {
  if (key) try { await sock.sendMessage(chat, { delete: key }); } catch {}
}
function artistMenu(items) {
  return ["🎨 Rule34Video Artist Gallery — choose an artist", "",
    ...items.map((x, i) => (i + 1) + ". " + x.title),
    "", "Reply with the artist number.", "This selection expires in 20 minutes."].join("\n").slice(0, 4000);
}
function qualityMenu(options) {
  return ["🎞️ Rule34Video Artist Gallery — choose a quality", "",
    ...options.map((x, i) => (i + 1) + ". " + x.quality + " — " + x.size),
    "", "This quality will be used for every video where it is available.",
    "Videos without that quality will be skipped and listed in the final status."].join("\n");
}
function pageMenu(total) {
  return ["📚 Rule34Video Artist Gallery — choose pages", "",
    "0. Download all pages (" + total + " pages)",
    ...Array.from({ length: total }, (_, i) => (i + 1) + ". Page " + (i + 1)),
    "", "Reply with 0 for all pages or a page number.", "This selection expires in 20 minutes."].join("\n").slice(0, 4000);
}
function ownerKey(ctx) {
  return ctx.chat + ":" + (ctx.senderJid || ctx.sender);
}

export default {
  name: "r34gdl",
  aliases: [],
  category: "download",
  description: "Download a Rule34Video artist gallery as a lossless ZIP",
  async execute(ctx) {
    const { args, reply, sock, chat, config, msg } = ctx;
    const key = ownerKey(ctx);
    const replyKey = sessionKey({ msg }, key);
    const current = pending.get(replyKey);
    const input = args.join(" ").trim();

    if (args[0]?.toLowerCase() === "reply") {
      if (!current || Date.now() - current.createdAt > TTL) {
        pending.delete(replyKey);
        return reply("⌛ That artist gallery selection expired. Run .r34gdl again.");
      }
      const answer = args.slice(1).join(" ").trim();
      if (!/^\d+$/.test(answer)) return reply("❌ Reply with one of the numbers shown in the menu.");
      const choice = Number(answer);
      if (current.stage === "artist") {
        if (choice < 1 || choice > current.artists.length) return reply("❌ Choose an artist from 1 to " + current.artists.length + ".");
        const artist = current.artists[choice - 1];
        if (active.has(key)) return reply("⏳ Your artist gallery is already being inspected.");
        active.add(key);
        try {
          await deleteMessage(sock, chat, current.promptKey);
          const status = await reply("🔎 Loading pages and quality options for " + artist.title + "…");
          const gallery = await runPython(["gallery", "--slug", artist.slug]);
          if (!gallery.videos?.length) throw new Error("No videos were found on the artist's first page.");
          const qualityData = await runPython(["qualities", "--url", gallery.videos[0].url]);
          if (!qualityData.options?.length) throw new Error("No downloadable video qualities were found.");
          await deleteMessage(sock, chat, status?.key);
          const prompt = await reply(qualityMenu(qualityData.options));
          pending.delete(replyKey);
          storeSession(pending, key, prompt?.key, {
            stage: "quality", artist, totalPages: gallery.total_pages || 1,
            options: qualityData.options, promptKey: prompt?.key, createdAt: Date.now()
          });
        } catch (error) {
          await reply("❌ Could not inspect that artist gallery.\n" + String(error.message || error).slice(0, 650));
          pending.delete(replyKey);
        } finally { active.delete(key); }
        return;
      }
      if (current.stage === "quality") {
        if (choice < 1 || choice > current.options.length) return reply("❌ Choose a quality from 1 to " + current.options.length + ".");
        const selected = current.options[choice - 1];
        const prompt = await reply(pageMenu(current.totalPages));
        pending.delete(replyKey);
        storeSession(pending, key, prompt?.key, {
          ...current, stage: "pages", quality: selected.quality,
          promptKey: prompt?.key, createdAt: Date.now()
        });
        return;
      }
      if (current.stage === "pages") {
        if (choice < 0 || choice > current.totalPages) return reply("❌ Choose 0 or a page from 1 to " + current.totalPages + ".");
        const pages = choice === 0 ? Array.from({ length: current.totalPages }, (_, i) => i + 1) : [choice];
        pending.delete(replyKey);
        return this.download({ ctx, key, current, pages });
      }
      return reply("❌ This artist gallery selection is no longer valid.");
    }

    if (!input) return reply("ℹ️ Usage: .r34gdl <artist name>");
    if (active.has(key)) return reply("⏳ An artist gallery operation is already running for you.");
    active.add(key);
    try {
      const status = await reply("🔎 Searching Rule34Video artists for: " + input + "…");
      const data = await runPython(["artists", "--query", input]);
      if (!data.items?.length) {
        await editStatus(sock, chat, status?.key, "❌ No matching Rule34Video artists found.");
        return;
      }
      const prompt = await sock.sendMessage(chat, { text: artistMenu(data.items) });
      await deleteMessage(sock, chat, status?.key);
      storeSession(pending, key, prompt?.key, {
        stage: "artist", artists: data.items, promptKey: prompt?.key, createdAt: Date.now()
      });
    } catch (error) {
      await reply("❌ Rule34Video artist search failed.\n" + String(error.message || error).slice(0, 650));
    } finally { active.delete(key); }
  },

  async download({ ctx, key, current, pages }) {
    const { sock, chat, reply, config, msg } = ctx;
    if (active.has(key)) return reply("⏳ This artist gallery is already downloading.");
    active.add(key);
    const workDir = await mkdtemp(path.join(config.tempDir, "r34-gallery-"));
    let statusKey = current.promptKey;
    try {
      await editStatus(sock, chat, statusKey, "📥 Rule34Video Artist Gallery — preparing videos…\nQuality: " + current.quality);
      const result = await runPython([
        "download", "--slug", current.artist.slug, "--artist", current.artist.title,
        "--pages", pages.join(","), "--quality", current.quality, "--output", workDir
      ], async progress => {
        try {
          await editStatus(sock, chat, statusKey,
            "📥 Rule34Video Artist Gallery — downloading…\n" +
            "Video " + progress.done + "/" + progress.total +
            " · Completed: " + progress.completed + " · Skipped/failed: " + progress.failed);
        } catch {}
      });
      if (!result.files?.length) throw new Error("The downloader did not produce an archive.");
      for (let i = 0; i < result.files.length; i++) {
        const filePath = path.resolve(result.files[i]);
        if (!filePath.startsWith(path.resolve(workDir) + path.sep)) throw new Error("Archive path escaped the temporary directory.");
        const info = await stat(filePath);
        if (!info.size || info.size > MAX_PART_BYTES) throw new Error("An archive part exceeds WhatsApp's document upload limit.");
        await editStatus(sock, chat, statusKey,
          "📤 Rule34Video Artist Gallery — uploading part " + (i + 1) + "/" + result.files.length + "…");
        const sent = await sock.sendMessage(chat, {
          document: { url: filePath }, mimetype: "application/zip",
          fileName: path.basename(filePath),
          caption: "Rule34Video · " + current.artist.title + " · " + current.quality +
            (result.files.length > 1 ? " · Part " + (i + 1) + "/" + result.files.length : "")
        }, { quoted: msg });
        if (!sent?.key?.id) throw new Error("WhatsApp did not confirm archive part " + (i + 1) + ".");
      }
      const skipped = result.failed?.length ? "\nSkipped/failed: " + result.failed.length : "";
      await editStatus(sock, chat, statusKey,
        "✅ Rule34Video artist gallery sent!\nArtist: " + current.artist.title +
        "\nQuality: " + current.quality + "\nVideos archived: " + result.video_count +
        "\nPages: " + pages.join(", ") + skipped + (result.files.length > 1 ? "\nJoin .zip.part files in order before extracting." : ""));
    } catch (error) {
      await editStatus(sock, chat, statusKey,
        "❌ Rule34Video artist gallery failed.\n" + String(error.message || error).slice(0, 700));
    } finally {
      await rm(workDir, { recursive: true, force: true });
      active.delete(key);
    }
  }
};
