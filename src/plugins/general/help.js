const section=(title,rows)=>"\n┏━━━━━━━━━━━━━━━━━━━━┓\n┃ "+title+" ┃\n┗━━━━━━━━━━━━━━━━━━━━┛\n"+rows.join("\n")+"\n";
export default {
 name:"help",aliases:["menu","commands"],category:"general",description:"Show all OmniBot commands",
 async execute({reply,config,prefix}) {
  const p=prefix||config.prefix||".";
  const basic=[
   "✅ *"+p+"alive* — Bot online?",
   "✅ *"+p+"status* — Bot online?",
   "ℹ️ *"+p+"about* — About the bot",
   "👑 *"+p+"owner* — Who owns the bot?"
  ];
  const everyday=[
   "📋 *"+p+"help* — Show menu",
   "📋 *"+p+"menu* — Show menu",
   "📋 *"+p+"commands* — Show menu",
   "📶 *"+p+"ping* — Bot working?",
   "📶 *"+p+"p* — Bot working?",
   "⏱️ *"+p+"runtime* — Bot uptime",
   "⏱️ *"+p+"uptime* — Bot uptime"
  ];
  const group=[
   "📊 *"+p+"groupinfo* — Name & members",
   "🛡️ *"+p+"admins* — See admins",
   "📣 *"+p+"tagall* — Mention all",
   "👻 *"+p+"hidetag* — Hidden tag",
   "🚪 *"+p+"kick* — Remove member",
   "➕ *"+p+"add* — Add number",
   "⬆️ *"+p+"promote* — Make admin",
   "⬇️ *"+p+"demote* — Remove admin",
   "⚠️ *"+p+"warn* — Warn member",
   "📋 *"+p+"warnings* — View warnings",
   "🔇 *"+p+"mute* — Mute bot commands here",
   "🔔 *"+p+"unmute* — Unmute bot commands",
   "🔒 *"+p+"lock* — Admins send messages",
   "🔓 *"+p+"unlock* — Everyone can send",
   "🗑️ *"+p+"delete* — Delete bot's replied message",
   "✏️ *"+p+"groupname* — Change group name",
   "📝 *"+p+"groupdesc* — Change group description",
   "👋 *"+p+"welcome* — Welcome message info",
   "👋 *"+p+"goodbye* — Goodbye message info",
   "⚙️ *"+p+"setwelcome* — Set welcome message",
   "⚙️ *"+p+"setgoodbye* — Set goodbye message"
  ];
  const owner=[
   "🔀 *"+p+"mode* — Public / Private",
   "🔄 *"+p+"restart* — Restart bot",
   "⏻ *"+p+"shutdown* — Turn off bot",
   "✏️ *"+p+"setprefix* — Change prefix",
   "🚫 *"+p+"block* — Block user",
   "✅ *"+p+"unblock* — Unblock user",
   "📢 *"+p+"broadcast* — Broadcast (not ready)",
   "🟢 *"+p+"enable* — Enable plugin (not ready)",
   "🔴 *"+p+"disable* — Disable plugin (not ready)",
   "🧩 *"+p+"plugins* — Loaded tools",
   "🧩 *"+p+"pluginlist* — Loaded tools",
   "🏷️ *"+p+"setname* — Change bot profile name",
   "📝 *"+p+"setbio* — Change bot profile bio",
   "🖼️ *"+p+"setpp* — Change bot profile picture",
   "🛠️ *"+p+"maintenance* — Maintenance on/off",
   "🛡️ *"+p+"antidelete* — Anti-delete on/off",
   "📖 *"+p+"autoread* — Auto-read on/off"
  ];
  const useful=[
   "🔗 *"+p+"shortlink* — Shorten link",
   "📷 *"+p+"qr* — Make QR code",
   "🧮 *"+p+"calc* — Maths sum",
   "🌍 *"+p+"translate* — Translate text",
   "🆔 *"+p+"jid* — Show chat/member JID",
   "📨 *"+p+"forward* — Forward replied message",
   "📥 *"+p+"download* — Download a direct link to this chat (owner only)",
   "🌦️ *"+p+"weather* — Current weather",
   "🕒 *"+p+"time* — Time in a time zone",
   "📖 *"+p+"define* — Word definition",
   "📚 *"+p+"wiki* — Wikipedia summary",
   "🖼️ *"+p+"sticker* — Make sticker (not ready)",
   "🖼️ *"+p+"toimg* — Sticker to picture (not ready)",
   "🎵 *"+p+"tomp3* — Video to audio (not ready)",
   "🎵 *"+p+"toaudio* — Video to audio (not ready)"
  ];
  const fun=[
   "😂 *"+p+"joke* — Random joke",
   "💭 *"+p+"quote* — Random quote",
   "🧠 *"+p+"fact* — Random fact",
   "💘 *"+p+"ship* — Compatibility game",
   "🎱 *"+p+"8ball* — Ask the magic 8-ball",
   "🪙 *"+p+"coinflip* — Flip a coin"
  ];
  const text="╔════════════════════╗\n║ 🤖  *OMNIBOT*  🤖 ║\n╚════════════════════╝\n⚡ Type a command • Prefix: *"+p+"*\n"+
   section("💚 BASIC 💚",basic)+
   section("🛠️ EVERYDAY TOOLS 🛠️",everyday)+
   section("👥 GROUP TOOLS 👥",group)+
   section("🔒 OWNER ONLY 🔒",owner)+
   section("🎉 FUN & USEFUL 🎉",useful.concat(fun))+
   "\n━━━━━━━━━━━━━━━━━━━━\n💡 Replace the dot with your current prefix.\n🔒 Owner commands work only for the configured bot owner.\n⭐ *Items marked “not ready” are still being developed.*";
  return reply(text);
 }
};