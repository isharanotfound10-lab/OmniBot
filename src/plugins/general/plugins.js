export default {
  name: "plugins", aliases: ["pluginlist"], category: "owner",
  description: "List loaded plugins", usage: ".plugins",
  async execute({ reply, plugins, isOwner }) {
    if (!isOwner) return reply("⛔ Owner only.");
    await reply("🧩 Loaded plugins (" + plugins.length + "):\n" + plugins.map(p => "• " + p.name).join("\n"));
  }
};
