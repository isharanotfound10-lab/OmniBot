const startedAt = Date.now();
export default {
  name: "alive", aliases: ["status", "about", "owner"], category: "basic",
  description: "See if the bot is online",
  async execute({ reply, command, config, sock, isOwner }) {
    if (command === "owner") {
      return reply(config.ownerNumber
        ? "👑 *Bot owner*\nThe owner's number is: " + config.ownerNumber
        : "👑 The bot owner number has not been set yet.");
    }
    if (command === "about") {
      return reply("🤖 *" + config.botName + "*\nI'm a WhatsApp helper bot.\nMy command symbol is: " + config.prefix);
    }
    const uptime = Math.floor((Date.now() - startedAt) / 1000);
    const connected = Boolean(sock?.user);
    return reply("🤖 *" + config.botName + "*\n" +
      (connected ? "🟢 I'm online and ready!" : "🟡 I'm still starting up.") +
      "\n⏱️ I've been running for " + uptime + " seconds." +
      "\n👤 You are using me as: " + (isOwner ? "Bot owner" : "User"));
  }
};