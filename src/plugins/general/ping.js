export default {
  name: "ping", aliases: ["p"], category: "general",
  description: "Check if the bot is working", usage: ".ping",
  async execute({ reply, react, msg }) {
    const startedAt = Date.now();
    await react?.("🏓");
    await reply("🏓 *Pong!*\n⚡ Response: " + (Date.now() - startedAt) + " ms");
  }
};
