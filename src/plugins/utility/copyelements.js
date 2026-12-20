import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(new URL("../../../scripts/copy_elements.py", import.meta.url));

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
  description: "Export the complete rendered DOM tree like the browser DevTools Elements tab",
  async execute({ args, reply, sock, chat, msg, config }) {
    const website = args.join(" ").trim();
    if (!website) return reply("ℹ️ Usage: .copyelemets <url>\\nExample: .copyelemets https://example.com");

    const workDir = await mkdtemp(path.join(config.tempDir, "copy-elements-"));
    const outputPath = path.join(workDir, "page-elements.html");
    let statusKey;
    try {
      const status = await reply("🔎 Opening the page and exporting its complete Elements DOM tree…");
      statusKey = status?.key;
      const result = await runCapture(website, outputPath);
      const document = await readFile(outputPath);
      if (!document.length) throw new Error("The Elements DOM export is empty.");
      await sock.sendMessage(chat, {
        document,
        mimetype: "text/html",
        fileName: "page-elements.html",
        caption: [
          "✅ Complete DevTools-style Elements export",
          result.title ? "Title: " + result.title : "",
          "URL: " + result.final_url,
          "HTTP: " + (result.status ?? "unknown"),
          "DOM elements: " + result.element_count,
          "Frames: " + result.frame_count,
          "Includes the full rendered HTML tree and captured open shadow roots.",
          "Form values and editable field contents are redacted."
        ].filter(Boolean).join("\\n")
      }, { quoted: msg });
      if (statusKey) await sock.sendMessage(chat, { text: "✅ Full Elements DOM document sent.", edit: statusKey });
    } catch (error) {
      const detail = String(error.message || "Unknown error").trim().slice(-900);
      if (statusKey) await sock.sendMessage(chat, { text: "❌ Website inspection failed.\\n" + detail, edit: statusKey });
      else await reply("❌ Website inspection failed.\\n" + detail);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }
};
