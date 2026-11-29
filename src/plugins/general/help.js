const descriptions = {
  help: "Show this easy command list",
  menu: "Show this easy command list",
  commands: "Show this easy command list",
  ping: "Check if the bot is working",
  p: "Check if the bot is working",
  runtime: "See how long the bot has been running",
  uptime: "See how long the bot has been running",
  alive: "See if the bot is online",
  status: "See if the bot is online",
  about: "Learn a little about the bot",
  owner: "See who owns the bot",
  plugins: "See the bot's loaded tools (owner only)",
  pluginlist: "See the bot's loaded tools (owner only)",
  mode: "Let everyone use the bot, or owner only",
  restart: "Stop the bot so it can be started again",
  shutdown: "Turn the bot off",
  setprefix: "Change the symbol used before commands",
  block: "Stop a person from using the bot",
  unblock: "Let a blocked person use the bot again",
  broadcast: "Send a message to saved, opted-in users (not ready yet)",
  enable: "Turn a bot tool on (not ready yet)",
  disable: "Turn a bot tool off (not ready yet)",
  groupinfo: "See this group's name and member count",
  admins: "See who the group admins are",
  tagall: "Mention everyone in the group",
  hidetag: "Send a message without showing every name",
  kick: "Remove a person from the group",
  add: "Invite a phone number to the group",
  promote: "Make a group member an admin",
  demote: "Remove a member's admin badge",
  welcome: "Welcome new group members (not ready yet)",
  goodbye: "Say goodbye when someone leaves (not ready yet)",
  shortlink: "Make a long web link shorter",
  qr: "Make a QR picture from text or a link",
  calc: "Do a maths sum",
  translate: "Change words into another language",
  sticker: "Turn a picture or video into a sticker (not ready yet)",
  toimg: "Turn a sticker into a picture (not ready yet)",
  tomp3: "Take the sound out of a video (not ready yet)",
  toaudio: "Take the sound out of a video (not ready yet)"
};
const categoryNames = {
  basic: "BASIC",
  general: "EVERYDAY TOOLS",
  owner: "OWNER ONLY",
  group: "GROUP TOOLS",
  utility: "FUN & USEFUL TOOLS"
};
export default {
  name: "help", aliases: ["menu", "commands"], category: "general",
  description: "Show a simple list of commands and what they do", usage: ".menu",
  async execute({ reply, plugins, config, prefix }) {
    const activePrefix = prefix || config.prefix || ".";
    const groups = new Map();
    for (const plugin of plugins) {
      const category = plugin.category || "other";
      if (!groups.has(category)) groups.set(category, []);
      groups.get(category).push(plugin);
    }
    const lines = [
      "🤖 *" + config.botName + " — EASY MENU*",
      "Type a command to make the bot do it.",
      "Your command symbol is: *" + activePrefix + "*",
      ""
    ];
    for (const [category, items] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
      lines.push("*" + (categoryNames[category] || category.toUpperCase()) + "*");
      for (const plugin of items.sort((a, b) => a.name.localeCompare(b.name))) {
        const names = [plugin.name, ...(plugin.aliases || [])];
        for (const name of names) {
          const description = descriptions[name] || plugin.description || "Use this bot tool";
          lines.push("• *" + activePrefix + name + "* — " + description);
        }
      }
      lines.push("");
    }
    lines.push("💡 *How to use:* Type the command, then add what it needs.");
    lines.push("Example: " + activePrefix + "calc 5 + 5");
    lines.push("🔒 OWNER ONLY = only the bot owner can use it.");
    lines.push("👥 Group tools work inside a group. Some need the bot to be an admin.");
    lines.push("🛠️ “Not ready yet” means that tool is not working yet.");
    await reply(lines.join("\n"));
  }
};