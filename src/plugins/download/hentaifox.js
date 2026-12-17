import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sessionKey, storeSession } from "../../core/reply-session.js";

const scriptPath = fileURLToPath(new URL("../../../scripts/hentaifox_search.py", import.meta.url));
const pending = new Map(), active = new Set(), TTL = 20 * 60 * 1000;
function runSearch(query, page, screenshotPath) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [scriptPath, query, "--page", String(page), "--screenshot", screenshotPath], { stdio:["ignore","pipe","pipe"] });
    let stdout="", stderr=""; child.stdout.on("data", x => stdout += x.toString()); child.stderr.on("data", x => stderr += x.toString());
    child.on("error", reject); child.on("close", code => { if (code !== 0) return reject(new Error((stderr || "HentaiFox search failed").trim())); try { resolve(JSON.parse(stdout)); } catch { reject(new Error("HentaiFox search returned invalid JSON.")); } });
  });
}
function keyFor(chat, senderJid, sender) { return chat + ":" + (senderJid || sender); }
async function deleteMessage(sock, chat, key) { if (key) try { await sock.sendMessage(chat, { delete:key }); } catch {} }
function listing(results, page) {
  const lines = results.map((item, i) => (i + 1) + ". " + item.title);
  return "🦊 HentaiFox — search results (Page " + page + ")\n\n" + lines.join("\n") + "\n\nReply to this image with just the number (1, 2, 3, etc.).\nSelection expires in 20 minutes.";
}
export default {
  name: "hentaifox", aliases: ["hfox"], category: "download",
  description: "Search HentaiFox, view the result-grid screenshot, and download a selected gallery",
  async execute(context) {
    const { args, reply, sock, chat, senderJid, sender, plugins, config } = context;
    const fallback = keyFor(chat, senderJid, sender), key = sessionKey(context, fallback), current = pending.get(key);
    const input = args.join(" ").trim();
    if (args[0]?.toLowerCase() === "reply" || /^\d+$/.test(args[0] || "")) {
      if (!current || Date.now() - current.createdAt > TTL) {
        pending.delete(key);
        return reply("⌛ I couldn't find that selection. Reply directly to the HentaiFox results image with just the number (1, 2, 3, etc.).");
      }
      const answer = (args[0]?.toLowerCase() === "reply" ? args.slice(1) : args).join(" ").trim().toLowerCase();
      if (answer === "next" || answer === "next page") {
        if (active.has(fallback)) return reply("⏳ Your next HentaiFox page is already loading.");
        active.add(fallback);
        const workDir = await mkdtemp(path.join(config.tempDir, "hentaifox-search-"));
        try {
          const nextPage = current.page + 1;
          const screenshotPath = path.join(workDir, "hentaifox-results.png");
          const data = await runSearch(current.query, nextPage, screenshotPath);
          if (!data.results?.length) return reply("ℹ️ There are no more HentaiFox results.");
          const screenshot = await readFile(data.screenshot || screenshotPath);
          await sock.sendMessage(chat, { image: screenshot, caption: "🦊 HentaiFox — results screenshot (page " + nextPage + ")" });
          const prompt = await sock.sendMessage(chat, { text: listing(data.results, nextPage) });
          await deleteMessage(sock, chat, current.promptKey);
          storeSession(pending, fallback, prompt?.key, { query: current.query, page: nextPage, results: data.results, promptKey: prompt?.key, createdAt: Date.now() });
        } catch (error) {
          await reply("❌ Could not load the next HentaiFox page. " + String(error.message || error).slice(0, 600));
        } finally { await rm(workDir, { recursive: true, force: true }); active.delete(fallback); }
        return;
      }
      if (!/^\d+$/.test(answer)) return reply("❌ Reply with a gallery number or NEXT PAGE.");
      const selected = current.results[Number(answer) - 1];
      if (!selected) return reply("❌ Choose a number from 1 to " + current.results.length + ".");
      if (context.msg?.key) await deleteMessage(sock, chat, context.msg.key);
      const downloader = plugins?.find(plugin => plugin.name === "hentaifoxdl");
      if (!downloader) return reply("❌ HentaiFox downloader plugin is not loaded.");
      pending.delete(key);
      return downloader.execute({ ...context, args:[selected.url], galleryTitle:selected.title, command:"hentaifoxdl" });
    }
    if (!input) return reply("ℹ️ Usage: .hentaifox <search words> or reply to a result with its number.");
    if (/https?:\/\//i.test(input)) {
      const downloader = plugins?.find(plugin => plugin.name === "hentaifoxdl");
      if (!downloader) return reply("❌ HentaiFox downloader plugin is not loaded.");
      return downloader.execute({ ...context, args:[input], command:"hentaifoxdl" });
    }
    if (active.has(fallback)) return reply("⏳ A HentaiFox search is already running for you.");
    active.add(fallback); const workDir = await mkdtemp(path.join(config.tempDir, "hentaifox-search-"));
    try {
      const status = await reply("🔎 Searching HentaiFox for: " + input);
      const screenshotPath = path.join(workDir, "hentaifox-results.png"), data = await runSearch(input, 1, screenshotPath);
      if (!data.results?.length) { const msg = "❌ No matching HentaiFox galleries found." + (data.diagnostic?.message ? "\n" + data.diagnostic.message : ""); if (status?.key) await sock.sendMessage(chat, { text:msg, edit:status.key }); else await reply(msg); return; }
      const screenshot = await readFile(data.screenshot || screenshotPath);
      await sock.sendMessage(chat, { image:screenshot, caption:"🦊 HentaiFox — results screenshot (page 1)" });
      const prompt = await sock.sendMessage(chat, { text:listing(data.results, 1) });
      await deleteMessage(sock, chat, status?.key);
      storeSession(pending, fallback, prompt?.key, { query:input, page:1, results:data.results, promptKey:prompt?.key, createdAt:Date.now() });
    } catch (error) { await reply("❌ HentaiFox search failed.\n" + String(error.message || "Unknown error").slice(0, 700)); }
    finally { await rm(workDir, { recursive:true, force:true }); active.delete(fallback); }
  }
};
