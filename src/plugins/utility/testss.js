import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(new URL("../../../scripts/website_screenshot.py", import.meta.url));

function runCapture(website, screenshotPath) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [scriptPath, website, "--screenshot", screenshotPath], {
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk.toString(); });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) return reject(new Error((stderr || stdout || "Website screenshot failed").trim().slice(-1000)));
      try { resolve(JSON.parse(stdout.trim())); }
      catch { reject(new Error("Website screenshot tool returned invalid JSON.")); }
    });
  });
}

export default {
  name: "testss",
  aliases: [],
  category: "utility",
  description: "Visit a website, wait 3 seconds, and send a screenshot",
  async execute({ args, reply, sock, chat, config }) {
    const website = args.join(" ").trim();
    if (!website) return reply("ℹ️ Usage: .testss <website>\nExample: .testss example.com");
    const workDir = await mkdtemp(path.join(config.tempDir, "website-screenshot-"));
    const screenshotPath = path.join(workDir, "website.png");
    let status;
    try {
      status = await reply("🌐 Opening website and capturing the page in 3 seconds…");
      const result = await runCapture(website, screenshotPath);
      const screenshot = await readFile(result.screenshot || screenshotPath);
      const caption = [
        "📸 Website screenshot",
        result.title ? "Title: " + result.title : "",
        "URL: " + result.final_url,
        result.status ? "HTTP: " + result.status : ""
      ].filter(Boolean).join("\n");
      await sock.sendMessage(chat, { image: screenshot, caption });
      if (status?.key) await sock.sendMessage(chat, { delete: status.key });
    } catch (error) {
      const message = "❌ Website screenshot failed.\n" + String(error.message || "Unknown error").slice(0, 700);
      if (status?.key) await sock.sendMessage(chat, { text: message, edit: status.key });
      else await reply(message);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }
};
