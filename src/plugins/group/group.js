export default {
  name: "groupinfo",
  aliases: ["admins", "tagall", "hidetag", "kick", "add", "promote", "demote", "welcome", "goodbye"],
  category: "group",
  description: "Group information, tagging and moderation tools",
  async execute({ sock, chat, args, reply, isGroup, isOwner, senderJid, command, msg }) {
    if (!isGroup) return reply("This command can only be used inside a WhatsApp group.");
    const metadata = await sock.groupMetadata(chat);
    const participants = metadata.participants || [];
    const digits = (value) => String(value || "").split("@")[0].split(":")[0].replace(/\\D/g, "");
    const senderParticipant = participants.find((p) =>
      p.id === senderJid || p.phoneNumber === senderJid ||
      (digits(p.id) && digits(p.id) === digits(senderJid))
    );
    const senderIsAdmin = Boolean(senderParticipant?.admin) || isOwner;

    if (command === "groupinfo") {
      return reply("👥 *" + metadata.subject + "*\\nID: " + chat + "\\nMembers: " + participants.length +
        "\\nOwner: " + (metadata.owner || "Unknown") + "\\nAdmins: " + participants.filter(p => p.admin).length);
    }
    if (command === "admins") {
      const admins = participants.filter(p => p.admin);
      return reply("🛡️ *Group admins*\\n" + admins.map(p => "• @" + (p.id || "").split("@")[0]).join("\\n"), { mentions: admins.map(p => p.id) });
    }
    if (command === "tagall" || command === "hidetag") {
      if (!senderIsAdmin) return reply("⛔ Only group admins can use this command.");
      const mentions = participants.map(p => p.id).filter(Boolean);
      const message = args.join(" ") || (command === "tagall" ? "Attention everyone!" : " ");
      return sock.sendMessage(chat, { text: (command === "tagall" ? "📢 " : "") + message + "\\n" + (command === "tagall" ? mentions.map(j => "@" + j.split("@")[0]).join(" ") : ""), mentions });
    }

    if (!senderIsAdmin) return reply("⛔ Only group admins can use moderation commands.");
    if (["kick", "add", "promote", "demote"].includes(command)) {
      const mentioned = msg?.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
      const targetMention = mentioned[0];
      const raw = (args[0] || "").replace(/\\D/g, "");
      let target;
      if (targetMention) {
        target = participants.find(p => p.id === targetMention || p.phoneNumber === targetMention) ||
          { id: targetMention };
      } else if (raw) {
        target = participants.find(p => digits(p.id) === raw || digits(p.phoneNumber) === raw);
        if (!target && command === "add") target = { id: raw + "@s.whatsapp.net" };
      }
      if (!target?.id) return reply("Usage: ." + command + " @mention (or ." + command + " 947XXXXXXXX)");
      const targetJid = target.id;
      if (command !== "add" && !participants.some(p => p.id === targetJid || p.phoneNumber === targetJid)) {
        return reply("❌ That user is not a member of this group. Mention a current group member.");
      }
      try {
        const action = ({ kick: "remove", add: "add", promote: "promote", demote: "demote" })[command];
        const result = await sock.groupParticipantsUpdate(chat, [targetJid], action);
        const status = result?.[0]?.status;
        if (status === "200" || status === 200) return reply("✅ " + command + " completed.");
        return reply("ℹ️ WhatsApp returned status: " + (status || "unknown") + ". Check the group to confirm whether the action completed.");
      } catch (error) {
        const detail = String(error?.message || error || "Unknown error").slice(0, 220);
        return reply("❌ WhatsApp could not complete ." + command + ": " + detail);
      }
    }
    if (command === "welcome" || command === "goodbye") {
      return reply("👋 ." + command + " settings will be added with persistent group-event handlers in the next step. Use .help to see available commands.");
    }
  }
};