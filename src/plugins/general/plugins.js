export default {
  name: "plugins", aliases: ["pluginlist"], category: "owner",
  description: "See the bot's loaded tools (owner only)", usage: ".plugins",
  async execute({ reply, plugins, isOwner }) {
    if (!isOwner) return reply("🔒 Sorry! Only the bot owner can see this list.");
    await reply("🧩 *Bot tools (" + plugins.length + ")*\n" + plugins.map(p => "• " + p.name).join("\n"));
  }
};