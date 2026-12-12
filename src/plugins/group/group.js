export default {
  name: "groupinfo",
  aliases: ["admins", "tagall", "hidetag", "kick", "add", "promote", "demote", "welcome", "goodbye"],
  category: "group",
  description: "Easy tools for WhatsApp groups",
  async execute({ sock, chat, args, reply, isGroup, isOwner, senderJid, command, msg }) {
    if (!isGroup) return reply("👥 This command only works inside a WhatsApp group. Try it in your group chat.");
    const metadata = await sock.groupMetadata(chat);
    const participants = metadata.participants || [];
    const digits = (value) => String(value || "").split("@")[0].split(":")[0].replace(/\D/g, "");
    const senderParticipant = participants.find((p) =>
      p.id === senderJid || p.phoneNumber === senderJid ||
      (digits(p.id) && digits(p.id) === digits(senderJid))
    );
    const senderIsAdmin = Boolean(senderParticipant?.admin) || isOwner;

    if (command === "groupinfo") {
      return reply("👥 *Group info*\nName: " + metadata.subject + "\nMembers: " + participants.length +
        "\nGroup owner: " + (metadata.owner || "Not shown") + "\nAdmins: " + participants.filter(p => p.admin).length);
    }
    if (command === "admins") {
      const admins = participants.filter(p => p.admin);
      return reply("🛡️ *Group admins*\n" + (admins.length
        ? admins.map(p => "• @" + (p.id || "").split("@")[0]).join("\n")
        : "No admins found."), { mentions: admins.map(p => p.id) });
    }
    if (command === "tagall" || command === "hidetag") {
      if (!senderIsAdmin) return reply("🔒 Only a group admin can use this. Ask an admin for help.");
      const mentions = participants.map(p => p.id).filter(Boolean);
      const message = args.join(" ") || (command === "tagall" ? "Hello everyone!" : " ");
      return sock.sendMessage(chat, { text: (command === "tagall" ? "📢 " : "") + message + "\n" +
        (command === "tagall" ? mentions.map(j => "@" + j.split("@")[0]).join(" ") : ""), mentions });
    }

    if (!senderIsAdmin) return reply("🔒 Only a group admin can use this. Ask an admin for help.");
    if (["kick", "add", "promote", "demote"].includes(command)) {
      const mentioned = msg?.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
      const targetMention = mentioned[0];
      const raw = (args[0] || "").replace(/\D/g, "");
      let target;
      if (targetMention) {
        target = participants.find(p => p.id === targetMention || p.phoneNumber === targetMention) ||
          { id: targetMention };
      } else if (raw) {
        target = participants.find(p => digits(p.id) === raw || digits(p.phoneNumber) === raw);
        if (!target && command === "add") target = { id: raw + "@s.whatsapp.net" };
      }
      if (!target?.id) {
        return reply("ℹ️ *How to use:* ." + command + " @mention\nOr use a phone number, like: ." + command + " 947XXXXXXXX");
      }
      const targetJid = target.id;
      if (command !== "add" && !participants.some(p => p.id === targetJid || p.phoneNumber === targetJid)) {
        return reply("❌ I can't find that person in this group. Tag a group member and try again.");
      }
      try {
        const action = ({ kick: "remove", add: "add", promote: "promote", demote: "demote" })[command];
        const result = await sock.groupParticipantsUpdate(chat, [targetJid], action);
        const status = result?.[0]?.status;
        if (status === "200" || status === 200) {
          const success = {
            kick: "👋 Done! That person was removed from the group.",
            add: "✅ Done! I tried to add that phone number to the group.",
            promote: "👑 Done! That person is now a group admin.",
            demote: "✅ Done! That person is no longer a group admin."
          };
          return reply(success[command]);
        }
        return reply("⚠️ WhatsApp did not confirm that action. Check the group to see what happened. Code: " + (status || "unknown"));
      } catch (error) {
        const detail = String(error?.message || error || "Unknown error").slice(0, 180);
        return reply("❌ I couldn't do that. Check that the bot is a group admin and try again. Details: " + detail);
      }
    }
    if (command === "welcome" || command === "goodbye") {
      return reply("👋 This tool is not ready yet. It cannot send welcome or goodbye messages yet.");
    }
  }
};