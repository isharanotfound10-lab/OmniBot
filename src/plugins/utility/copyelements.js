import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(new URL("../../../scripts/copy_elements.py", import.meta.url));
const MAX_DOCUMENT_BYTES = 8 * 1024 * 1024;

function runCapture(url, outputPath) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [scriptPath, url, "--output", outputPath], {
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk.toString(); });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) return reject(new Error((stderr || stdout || `Inspector exited with code ${code}`).trim().slice(-1200)));
      try { resolve(JSON.parse(stdout.trim())); }
      catch { reject(new Error("Website inspector returned invalid output.")); }
    });
  });
}

export default {
  name: "copyelemets",
  aliases: ["copyelements"],
  category: "utility",
  description: "Capture a website's rendered DOM and send its elements as a text document",
  async execute({ args, reply, sock, chat, msg, config }) {
    const website = args.join(" ").trim();
    if (!website) return reply("ℹ️ Usage: .copyelemets <url>\nExample: .copyelemets https://example.com");

    const workDir = await mkdtemp(path.join(config.tempDir, "copy-elements-"));
    const outputPath = path.join(workDir, "page-elements.txt");
    let statusKey;
    try {
      const status = await reply("🔎 Opening the page and collecting its rendered elements…");
      statusKey = status?.key;
      const result = await runCapture(website, outputPath);
      const info = await stat(outputPath);
      if (!info.size || info.size > MAX_DOCUMENT_BYTES) {
        throw new Error("The inspection document is empty or exceeds the 8 MB limit.");
      }
      const document = await readFile(outputPath);
      await sock.sendMessage(chat, {
        document,
        mimetype: "text/plain",
        fileName: "page-elements.txt",
        caption: [
          "✅ Website element inspection",
          result.title ? "Title: " + result.title : "",
          "URL: " + result.final_url,
          "HTTP: " + (result.status ?? "unknown"),
          "Elements: " + result.element_count,
          "Note: form values are redacted."
        ].filter(Boolean).join("\n")
      }, { quoted: msg });
      if (statusKey) await sock.sendMessage(chat, { text: "✅ Element inspection document sent.", edit: statusKey });
    } catch (error) {
      const detail = String(error.message || "Unknown error").trim().slice(-900);
      if (statusKey) await sock.sendMessage(chat, { text: "❌ Website inspection failed.\n" + detail, edit: statusKey });
      else await reply("❌ Website inspection failed.\n" + detail);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }
};
