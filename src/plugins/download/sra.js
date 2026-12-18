import { spawn } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(new URL("../../../scripts/sra_downloader.py", import.meta.url));
const extractUrl = input => (input.trim().split(" ").find(part => part.startsWith("https://")) || "").replace(/[),.]+$/, "");
const active = new Set();

export default {
  name: "sra",
  aliases: [],
  category: "download",
  description: "Download a SaradaHentai video from its page URL",
  async execute({ args, reply, sock, chat, msg, config }) {
    const url = extractUrl(args.join(" ").trim());
    if (!url) return reply("ℹ️ Usage: .sra https://saradahentai.com/…");

    let parsed;
    try { parsed = new URL(url); } catch { return reply("❌ Please provide a valid SaradaHentai URL."); }
    if (parsed.protocol !== "https:" || !["saradahentai.com", "www.saradahentai.com"].includes(parsed.hostname)) {
      return reply("❌ Only HTTPS SaradaHentai page links are supported.");
    }

    if (active.has(chat)) return reply("⏳ A SaradaHentai download is already running in this chat.");
    active.add(chat);
    const workDir = await mkdtemp(path.join(config.tempDir, "sra-"));
    const status = await reply("⏳ Opening SaradaHentai and locating the MP4…");
    const update = async text => {
      if (!status?.key) return;
      try { await sock.sendMessage(chat, { text, edit: status.key }); } catch {}
    };

    try {
      await new Promise((resolve, reject) => {
        const child = spawn("python3", [scriptPath, url, workDir], { stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "", stderr = "", pending = "";
        child.stdout.on("data", chunk => {
          stdout += chunk;
          pending += chunk.toString();
          const lines = pending.split("\n");
          pending = lines.pop() || "";
          for (const line of lines) if (line.startsWith("STATUS:")) update("⏳ " + line.slice(7));
        });
        child.stderr.on("data", chunk => { stderr += chunk.toString(); });
        child.on("error", reject);
        child.on("close", code => code === 0 ? resolve(stdout) : reject(new Error((stderr || stdout || "SaradaHentai downloader failed").trim().slice(-1000))));
      }).then(async output => {
        const resultPath = output.split("\n").find(line => line.startsWith("RESULT:"))?.slice(7).trim();
        if (!resultPath) throw new Error("Downloader completed without returning a file.");
        const resolved = path.resolve(resultPath);
        if (!resolved.startsWith(path.resolve(workDir) + path.sep)) throw new Error("Invalid downloader output path.");
        const info = await stat(resolved);
        if (!info.size || info.size > 2_000_000_000) throw new Error("The MP4 is empty or exceeds WhatsApp's 2 GB document limit.");
        await update("📤 Uploading " + path.basename(resolved) + "…");
        const sent = await sock.sendMessage(chat, {
          document: { url: resolved },
          mimetype: "video/mp4",
          fileName: path.basename(resolved),
          caption: "✅ SaradaHentai video"
        }, { quoted: msg });
        if (!sent?.key?.id) throw new Error("WhatsApp did not confirm the upload.");
        await update("✅ Video sent: " + path.basename(resolved));
      });
    } catch (error) {
      await update("❌ SaradaHentai download failed.\n" + String(error.message || error).slice(0, 850));
    } finally {
      await rm(workDir, { recursive: true, force: true });
      active.delete(chat);
    }
  }
};
