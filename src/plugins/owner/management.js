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
  description: "Change bot settings (owner only)",
  async execute({ reply, args, command, isOwner, config }) {
    if (!isOwner) return reply("🔒 Sorry! Only the bot owner can use this command.");
    const settings = await readSettings(config.dataDir);
    if (command === "mode") {
      const value = (args[0] || "").toLowerCase();
      if (!["public", "private"].includes(value)) {
        return reply("ℹ️ *How to use:* .mode public OR .mode private\nRight now the bot is: " + (settings.mode || "public"));
      }
      settings.mode = value; await saveSettings(config.dataDir, settings);
      return reply(value === "private"
        ? "🔒 Done! Only the owner can use the bot now."
        : "🌍 Done! Everyone can use the bot now.");
    }
    if (command === "block" || command === "unblock") {
      const number = (args[0] || "").replace(/\D/g, "");
      if (!number) return reply("ℹ️ *How to use:* ." + command + " 947XXXXXXXX\nAdd the person's phone number after the command.");
      settings.blocked = settings.blocked || [];
      if (command === "block" && !settings.blocked.includes(number)) settings.blocked.push(number);
      if (command === "unblock") settings.blocked = settings.blocked.filter(item => item !== number);
      await saveSettings(config.dataDir, settings);
      return reply(command === "block"
        ? "🚫 Done! This number can no longer use the bot: " + number
        : "✅ Done! This number can use the bot again: " + number);
    }
    if (command === "setprefix") {
      const next = args[0] || "";
      if (!next || next.length > 4 || /\s/.test(next)) {
        return reply("ℹ️ *How to use:* .setprefix !\nPick 1 to 4 symbols, with no spaces. Current symbol: " + (settings.prefix || config.prefix));
      }
      settings.prefix = next;
      await saveSettings(config.dataDir, settings);
      return reply("✅ Done! Your new command symbol is *" + next + "*. Use it before every command. It works now and stays saved on hosts with saved storage.");
    }
    if (command === "plugins" || command === "enable" || command === "disable") {
      return reply("🧩 This tool is not ready yet. It cannot turn other tools on or off right now.");
    }
    if (command === "broadcast") {
      const message = args.join(" ").trim();
      if (!message) return reply("ℹ️ *How to use:* .broadcast Your message\nThis tool is not ready yet.");
      return reply("⚠️ This tool is not ready yet. The bot does not have a safe list of people who agreed to get messages.");
    }
    if (command === "restart" || command === "shutdown") {
      await reply(command === "restart"
        ? "♻️ Restarting means this bot will stop. On GitHub, open Actions and press *Re-run jobs* to start it again."
        : "🛑 Turning the bot off now.");
      setTimeout(() => process.exit(0), 500);
    }
  }
};