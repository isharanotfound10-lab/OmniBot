const startedAt = Date.now();
export default {
  name: "alive", aliases: ["status", "about", "owner"], category: "basic",
  description: "Show bot status and information",
  async execute({ reply, command, config, sock, isOwner }) {
    if (command === "owner") {
      return reply(config.ownerNumber ? "👑 Bot owner: " + config.ownerNumber : "👑 Owner number is not configured.");
    }
    if (command === "about") {
      return reply("🤖 *" + config.botName + "*\nA modular WhatsApp assistant powered by Baileys.\nPrefix: " + config.prefix);
    }
    const uptime = Math.floor((Date.now() - startedAt) / 1000);
    const connected = Boolean(sock?.user);
    return reply("🤖 *" + config.botName + "*\nStatus: " + (connected ? "Connected" : "Starting") +
      "\nUptime: " + uptime + " seconds\nAccess: " + (isOwner ? "Owner" : "User"));
  }
};