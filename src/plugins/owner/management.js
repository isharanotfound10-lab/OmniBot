import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";

async function readSettings(dataDir) {
  const file = path.join(dataDir, "settings.json");
  try { return JSON.parse(await readFile(file, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return { mode: "public", blocked: [] }; throw error; }
}
async function saveSettings(dataDir, settings) {
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(dataDir, "settings.json"), JSON.stringify(settings, null, 2), { mode: 0o600 });
}
export default {
  name: "mode",
  aliases: ["restart", "shutdown", "setprefix", "block", "unblock", "broadcast", "enable", "disable"],
  category: "owner",
  description: "Owner controls: mode, restart, shutdown, prefix and access management",
  async execute({ reply, args, command, isOwner, config }) {
    if (!isOwner) return reply("⛔ This command is restricted to the bot owner.");
    const settings = await readSettings(config.dataDir);
    if (command === "mode") {
      const value = (args[0] || "").toLowerCase();
      if (!["public", "private"].includes(value)) return reply("Usage: .mode public OR .mode private\nCurrent mode: " + settings.mode);
      settings.mode = value; await saveSettings(config.dataDir, settings);
      return reply("✅ Bot mode set to *" + value + "*. " + (value === "private" ? "Only the owner can use commands." : "Public command access enabled."));
    }
    if (command === "block" || command === "unblock") {
      const number = (args[0] || "").replace(/\D/g, "");
      if (!number) return reply("Usage: ." + command + " 947XXXXXXXX");
      settings.blocked = settings.blocked || [];
      if (command === "block" && !settings.blocked.includes(number)) settings.blocked.push(number);
      if (command === "unblock") settings.blocked = settings.blocked.filter(item => item !== number);
      await saveSettings(config.dataDir, settings);
      return reply((command === "block" ? "🚫 Blocked " : "✅ Unblocked ") + number + ".");
    }
    if (command === "setprefix") {
      const next = args[0] || "";
      if (!next || next.length > 4 || /\s/.test(next)) {
        return reply("Usage: .setprefix !\nChoose 1–4 non-space characters. Current prefix: " + (settings.prefix || config.prefix));
      }
      settings.prefix = next;
      await saveSettings(config.dataDir, settings);
      return reply("✅ Prefix changed to *" + next + "* and saved. You can use it immediately; it will persist across restarts on hosts with persistent storage.");
    }
    if (command === "plugins" || command === "enable" || command === "disable") {
      return reply("🧩 Plugin controls are being wired into the plugin registry in the next implementation step.");
    }
    if (command === "broadcast") {
      const message = args.join(" ").trim();
      if (!message) return reply("Usage: .broadcast Your message");
      return reply("⚠️ Broadcast is not enabled yet. OmniBot does not keep a recipient list, so it won't send unsolicited messages.");
    }
    if (command === "restart" || command === "shutdown") {
      await reply(command === "restart" ? "♻️ Restart requested. The current host will stop this process; use the workflow's Re-run option to start it again." : "🛑 Shutting down OmniBot.");
      setTimeout(() => process.exit(0), 500);
    }
  }
};