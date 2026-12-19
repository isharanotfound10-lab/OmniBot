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
  description: "Change bot settings (bot owner only)",
  async execute({ reply, args, command, isOwner, config }) {
    if (!isOwner) return reply("🔒 *Bot owner only!*\nThis command is for the person who owns OmniBot. Being a WhatsApp group admin or group owner is not enough.");
    const settings = await readSettings(config.dataDir);
    if (command === "mode") {
      const value = (args[0] || "").toLowerCase();
      if (!["public", "private"].includes(value)) {
        return reply("⚙️ *Choose who can use the bot*\nTry: *.mode public* or *.mode private*\nCurrent setting: *" + (settings.mode || "public") + "*");
      }
      settings.mode = value; await saveSettings(config.dataDir, settings);
      return reply(value === "private"
        ? "🔒 *Private mode is ON!* Only the bot owner can use me now."
        : "🌍 *Public mode is ON!* Everyone can use me now.");
    }
    if (command === "block" || command === "unblock") {
      const number = (args[0] || "").replace(/\D/g, "");
      if (!number) return reply("📱 *How to use:* ." + command + " 947XXXXXXXX\nAdd the person's phone number after the command.");
      settings.blocked = settings.blocked || [];
      if (command === "block" && !settings.blocked.includes(number)) settings.blocked.push(number);
      if (command === "unblock") settings.blocked = settings.blocked.filter(item => item !== number);
      await saveSettings(config.dataDir, settings);
      return reply(command === "block"
        ? "🚫 *Number blocked!* This person can no longer use the bot."
        : "✅ *Number unblocked!* This person can use the bot again.");
    }
    if (command === "setprefix") {
      const next = args[0] || "";
      if (!next || next.length > 4 || /\s/.test(next)) {
        return reply("⌨️ *How to use:* .setprefix !\nChoose 1 to 4 symbols with no spaces. Current symbol: *" + (settings.prefix || config.prefix) + "*");
      }
      settings.prefix = next;
      await saveSettings(config.dataDir, settings);
      return reply("✅ *Command symbol changed!*\nYour new symbol is: *" + next + "*\nExample: *" + next + "ping*");
    }
    if (command === "plugins" || command === "enable" || command === "disable") {
      return reply("🧩 This tool is still being built. It cannot turn other tools on or off yet.");
    }
    if (command === "broadcast") {
      const message = args.join(" ").trim();
      if (!message) return reply("📣 *How to use:* .broadcast Your message\nThis feature is not ready yet.");
      return reply("⚠️ This feature is not ready yet. The bot needs a safe list of people who agreed to receive messages.");
    }
    if (command === "restart" || command === "shutdown") {
      await reply(command === "restart"
        ? "♻️ *Stopping OmniBot now.* On GitHub, open Actions and press *Re-run jobs* to start it again."
        : "🛑 *OmniBot is turning off now.*");
      setTimeout(() => process.exit(0), 500);
    }
  }
};