const startedAt = Date.now();
export default {
  name: "runtime", aliases: ["uptime"], category: "general",
  description: "Show bot uptime", usage: ".runtime",
  async execute({ reply }) {
    const seconds = Math.floor((Date.now() - startedAt) / 1000);
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor((seconds % 86400) / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    await reply("⏱️ Uptime: " + days + "d " + hours + "h " + minutes + "m");
  }
};
