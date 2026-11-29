export default {
  name: "help", aliases: ["menu", "commands"], category: "general",
  description: "Show available commands", usage: ".help",
  async execute({ reply, plugins, config }) {
    const groups = new Map();
    for (const plugin of plugins) {
      const category = plugin.category || "other";
      if (!groups.has(category)) groups.set(category, []);
      groups.get(category).push(plugin);
    }
    const lines = ["🤖 *" + config.botName + " COMMAND MENU*", "Prefix: " + config.prefix, ""];
    for (const [category, items] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
      lines.push("*" + category.toUpperCase() + "*");
      for (const plugin of items.sort((a, b) => a.name.localeCompare(b.name))) {
        const names = [plugin.name, ...(plugin.aliases || [])];
        lines.push("• " + names.map(name => config.prefix + name).join(" / ") + " — " + plugin.description);
      }
      lines.push("");
    }
    lines.push("Owner and group commands require the appropriate permissions.");
    await reply(lines.join("\n"));
  }
};