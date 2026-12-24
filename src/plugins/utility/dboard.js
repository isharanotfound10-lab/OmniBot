import { jidNormalizedUser } from "@whiskeysockets/baileys";

const retryDelays = [1200, 2500];

function dashboardMessage(url) {
  return [
    "🌐 *OmniBot Remote Dashboard*",
    "",
    "Open your control panel:",
    url,
    "",
    "Sign in using the dashboard credentials configured in GitHub Actions secrets."
  ].join("\n");
}

export default {
  name: "dboard",
  aliases: [],
  category: "utility",
  description: "Send the current remote dashboard link to this bot's Message Yourself chat",
  async execute({ args, reply, sock, isOwner }) {
    if (!isOwner) return reply("❌ Only the bot owner can request the dashboard link.");
    if (args.length) return reply("ℹ️ Usage: .dboard");

    const rawUrl = process.env.OMNIBOT_DASHBOARD_URL;
    if (!rawUrl) {
      return reply("⚠️ The remote dashboard is not available in this run. Make sure the dashboard secrets are configured and the dashboard tunnel has started.");
    }

    let dashboardUrl;
    try {
      const parsed = new URL(rawUrl);
      if (!["https:", "http:"].includes(parsed.protocol) || parsed.username || parsed.password) {
        throw new Error("Unsupported dashboard URL.");
      }
      dashboardUrl = parsed.toString();
    } catch {
      return reply("❌ The dashboard URL configured for this run is invalid.");
    }

    const connectedJid = sock.user?.id;
    if (!connectedJid) return reply("❌ I couldn't identify this bot's own WhatsApp chat.");
    const ownJid = jidNormalizedUser(connectedJid);

    let lastError;
    for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
      try {
        await sock.sendMessage(ownJid, { text: dashboardMessage(dashboardUrl) });
        return reply("✅ Dashboard link sent to this bot's *Message Yourself* chat.");
      } catch (error) {
        lastError = error;
        if (attempt < retryDelays.length) {
          await new Promise(resolve => setTimeout(resolve, retryDelays[attempt]));
        }
      }
    }

    throw new Error("Could not send the dashboard link to Message Yourself after retries: " +
      String(lastError?.message || lastError || "unknown WhatsApp send error"));
  }
};
