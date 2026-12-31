export default {
  name: "plugins", aliases: ["pluginlist"], category: "owner",
  description: "See the bot's tools (bot owner only)", usage: ".plugins",
  async execute({ reply, plugins, isOwner }) {
    if (!isOwner) return reply("🔒 *Bot owner only!* This list is only for the person who owns OmniBot.");
    await reply("🧩 *OMNIBOT TOOLS (" + plugins.length + ")*\n\n" + plugins.map(p => "🔹 " + p.name).join("\n"));
  }
};