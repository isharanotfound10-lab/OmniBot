import { requestSupervisor } from "../../core/supervisor-client.js";

export default {
  name: "runbranch",
  aliases: [],
  category: "owner",
  description: "Switch the running OmniBot Actions workflow to another Git branch",
  usage: ".runbranch",
  async execute({ reply, args, isOwner }) {
    if (!isOwner) {
      return reply("🔒 *Bot owner only!* This command can switch the GitHub Actions workflow.");
    }
    const target = args.join(" ").trim();
    const result = await requestSupervisor(target ? "runbranch" : "branches", target);
    return reply((result.ok ? "" : "❌ ") + result.message);
  }
};
