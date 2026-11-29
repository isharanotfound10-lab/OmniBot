export default {
  name: "ping", aliases: ["p"], category: "general",
  description: "Check whether OmniBot is responding", usage: ".ping",
  async execute({ reply }) { await reply("🏓 Pong! OmniBot is online."); }
};
