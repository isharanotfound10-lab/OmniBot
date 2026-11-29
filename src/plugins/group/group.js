export default {
  name: "groupinfo",
  aliases: ["admins", "tagall", "hidetag", "kick", "add", "promote", "demote", "welcome", "goodbye"],
  category: "group",
  description: "Group information, tagging and moderation tools",
  async execute({ sock, chat, args, reply, isGroup, isOwner, senderJid, command }) {
    if (!isGroup) return reply("This command can only be used inside a WhatsApp group.");
    const metadata = await sock.groupMetadata(chat);
    const participants = metadata.participants || [];
    const sender = participants.find(p => p.id === senderJid);
    const senderIsAdmin = Boolean(sender?.admin) || isOwner;
    if (command === "groupinfo") {
      return reply("👥 *" + metadata.subject + "*\nID: " + chat + "\nMembers: " + participants.length +
        "\nOwner: " + (metadata.owner || "Unknown") + "\nAdmins: " + participants.filter(p => p.admin).length);
    }
    if (command === "admins") {
      const admins = participants.filter(p => p.admin);
      return reply("🛡️ *Group admins*\n" + admins.map(p => "• @" + p.id.split("@")[0]).join("\n"), { mentions: admins.map(p => p.id) });
    }
    if (command === "tagall" || command === "hidetag") {
      if (!senderIsAdmin) return reply("⛔ Only group admins can use this command.");
      const mentions = participants.map(p => p.id);
      const message = args.join(" ") || (command === "tagall" ? "Attention everyone!" : " ");
      return sock.sendMessage(chat, { text: (command === "tagall" ? "📢 " : "") + message + "\n" + (command === "tagall" ? mentions.map(j => "@" + j.split("@")[0]).join(" ") : ""), mentions });
    }
    if (!senderIsAdmin) return reply("⛔ Only group admins can use moderation commands.");
    if (["kick", "add", "promote", "demote"].includes(command)) {
      const number = (args[0] || "").replace(/\D/g, "");
      if (!number) return reply("Usage: ." + command + " 947XXXXXXXX");
      const jid = number + "@s.whatsapp.net";
      const action = ({ kick: "remove", add: "add", promote: "promote", demote: "demote" })[command];
      const result = await sock.groupParticipantsUpdate(chat, [jid], action);
      const status = result?.[0]?.status;
      return reply(status === "200" || status === 200 ? "✅ " + command + " completed." : "ℹ️ WhatsApp returned: " + (status || "request sent; check group members"));
    }
    if (command === "welcome" || command === "goodbye") {
      return reply("👋 ." + command + " settings will be added with persistent group-event handlers in the next step. Use .help to see available commands.");
    }
  }
};