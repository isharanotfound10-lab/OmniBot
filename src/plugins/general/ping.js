export default {
  name: "ping", aliases: ["p"], category: "general",
  description: "Check if the bot is working", usage: ".ping",
  async execute({ reply }) { await reply("🏓 *Pong!* I'm here and working."); }
};