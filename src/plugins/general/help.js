const descriptions = {
  help: "Open this command guide", menu: "Open this command guide", commands: "Open this command guide",
  ping: "Check if the bot is working", p: "Check if the bot is working",
  runtime: "See how long the bot has been running", uptime: "See how long the bot has been running",
  alive: "See if the bot is online", status: "See if the bot is online",
  about: "Learn what this bot can do", owner: "See who owns this bot",
  plugins: "See the bot's tools (bot owner only)", pluginlist: "See the bot's tools (bot owner only)",
  mode: "Let everyone use the bot, or only the owner",
  restart: "Stop the bot so you can start it again", shutdown: "Turn the bot off",
  rerun: "Restart a bot account inside the current Actions run", status: "Show the status of all bot accounts",
  setprefix: "Change the symbol used before commands",
  block: "Stop someone from using the bot", unblock: "Let someone use the bot again",
  broadcast: "Send a message to people who agreed to receive it (not ready yet)",
  enable: "Turn a bot tool on (not ready yet)", disable: "Turn a bot tool off (not ready yet)",
  groupinfo: "See this group's name and member count", admins: "See who the group admins are",
  tagall: "Mention everyone in the group", hidetag: "Send a message without listing names",
  kick: "Remove someone from the group", add: "Invite a phone number to the group",
  promote: "Make a group member an admin", demote: "Remove someone's admin role",
  welcome: "Send a hello to new members (not ready yet)", goodbye: "Say goodbye when someone leaves (not ready yet)",
  shortlink: "Make a long web link shorter", qr: "Make a QR picture from words or a link",
  calc: "Work out a maths sum", translate: "Change words into another language",
  sticker: "Turn a picture or video into a sticker (not ready yet)",
  toimg: "Turn a sticker into a picture (not ready yet)",
  tomp3: "Save the sound from a video (not ready yet)",
  toaudio: "Save the sound from a video (not ready yet)"
};
const sections = {
  basic: { title: "🌟 BASIC", intro: "Little things you can ask me to do" },
  general: { title: "💬 EVERYDAY", intro: "Helpful commands for everyone" },
  owner: { title: "👑 BOT OWNER", intro: "Only the person who owns OmniBot can use these" },
  group: { title: "👥 GROUP FUN", intro: "Use these inside a WhatsApp group" },
  utility: { title: "🧰 USEFUL TOOLS", intro: "Handy tools for everyday jobs" }
};
export default {
  name: "help", aliases: ["menu", "commands"], category: "general",
  description: "Show a friendly guide to all commands", usage: ".menu",
  async execute({ reply, plugins, config, prefix }) {
    const activePrefix = prefix || config.prefix || ".";
    const groups = new Map();
    for (const plugin of plugins) {
      const category = plugin.category || "other";
      if (!groups.has(category)) groups.set(category, []);
      groups.get(category).push(plugin);
    }
    const lines = [
      "╭━━━━━━━━━━━━━━━━━━╮",
      "      🤖 *" + config.botName.toUpperCase() + "*",
      "       ✨ *COMMAND MENU*",
      "╰━━━━━━━━━━━━━━━━━━╯",
      "👋 Hello! Pick a command and send it to me.",
      "⌨️ Command symbol: *" + activePrefix + "*",
      "━━━━━━━━━━━━━━━━━━"
    ];
    for (const [category, items] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
      const section = sections[category] || { title: "📌 " + category.toUpperCase(), intro: "Commands you can use" };
      lines.push("", "*" + section.title + "*", "_" + section.intro + "_", "");
      for (const plugin of items.sort((a, b) => a.name.localeCompare(b.name))) {
        const names = [plugin.name, ...(plugin.aliases || [])];
        const commandNames = names.map(name => activePrefix + name).join(" / ");
        const description = descriptions[plugin.name] || descriptions[names[1]] || plugin.description || "Use this bot tool";
        lines.push("🔹 *" + commandNames + "*", "   ↳ " + description);
      }
    }
    lines.push(
      "",
      "━━━━━━━━━━━━━━━━━━",
      "💡 *HOW TO USE*",
      "Just type the command and add what it asks for.",
      "🧮 Example: *" + activePrefix + "calc 5 + 5*",
      "",
      "🔒 *Bot owner* means the person whose number is set in the bot settings. Being a WhatsApp group owner alone does not unlock these commands.",
      "👥 Group commands must be used inside a group. Some need the bot to be a group admin.",
      "🛠️ Commands marked *(not ready yet)* are still being built.",
      "",
      "💜 Have fun using " + config.botName + "!"
    );
    await reply(lines.join("\n"));
  }
};