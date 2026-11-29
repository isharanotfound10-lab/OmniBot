const sections = {
  basic: ["🌟 BASIC", "The essentials"],
  general: ["💬 EVERYDAY", "Helpful everyday commands"],
  group: ["👥 GROUP TOOLS", "Manage your WhatsApp group"],
  utility: ["🧰 UTILITIES", "Handy tools and information"],
  owner: ["👑 OWNER", "Private controls for the bot owner"],
  fun: ["🎉 FUN", "Little games and random things"]
};
const aliases = {
  help:"menu", ping:"p", runtime:"uptime", alive:"status", shortlink:"qr / calc / translate",
  groupinfo:"admins / tagall / hidetag / kick / add / promote / demote",
  jid:"forward", joke:"quote / fact / ship / 8ball / coinflip"
};
const descriptions = {
  basic:"Check the bot and its status", general:"Everyday bot commands", group:"Group administration and moderation",
  utility:"Useful tools", owner:"Bot-owner settings", fun:"Games and entertainment"
};
export default {
  name:"help", aliases:["menu","commands"], category:"general",
  description:"Show the command menu",
  async execute({reply,plugins,config,prefix,args}) {
    const p=prefix||config.prefix||".";
    const requested=(args[0]||"").toLowerCase();
    const categories=Object.keys(sections);
    if(requested==="all") {
      const rows=plugins.map(x=>p+x.name+(x.aliases?.length?" ("+x.aliases.join(", ")+")":""));
      return reply("📚 *ALL COMMANDS*\n\n"+rows.join("\n")+"\n\nUse *"+p+"menu group* or another category to see details.");
    }
    if(requested && !categories.includes(requested)) {
      return reply("ℹ️ *Menu categories*\n"+categories.map(c=>"• "+p+"menu "+c).join("\n")+"\n\nUse *"+p+"menu* to return to the main menu.");
    }
    if(!requested) {
      const counts=Object.fromEntries(categories.map(c=>[c,plugins.filter(x=>x.category===c).length]));
      return reply("╭━━━━━━━━━━━━━━━━━━━━╮\n     🤖 *"+config.botName+"*\n       ✨ *COMMAND CENTER*\n╰━━━━━━━━━━━━━━━━━━━━╯\n\n👋 Welcome! Choose a section:\n\n🌟 *BASIC*  · "+(counts.basic||0)+" commands\n"+p+"menu basic\n\n💬 *EVERYDAY*  · "+(counts.general||0)+" commands\n"+p+"menu general\n\n👥 *GROUP TOOLS*  · "+(counts.group||0)+" commands\n"+p+"menu group\n\n🧰 *UTILITIES*  · "+(counts.utility||0)+" commands\n"+p+"menu utility\n\n🎉 *FUN*  · "+(counts.fun||0)+" commands\n"+p+"menu fun\n\n👑 *OWNER*  · "+(counts.owner||0)+" commands\n"+p+"menu owner\n\n━━━━━━━━━━━━━━━━━━━━\n⌨️ Prefix: *"+p+"*\n💡 Example: *"+p+"calc 10 + 5*\n🔒 Owner commands need the configured bot owner.\n💜 Keep it simple. Have fun!");
    }
    const [title,intro]=sections[requested];
    const items=plugins.filter(x=>x.category===requested).sort((a,b)=>a.name.localeCompare(b.name));
    const lines=["╭━━━━━━━━━━━━━━━━━━━━╮","     *"+title+"*","╰━━━━━━━━━━━━━━━━━━━━╯","",intro,""];
    for(const item of items) {
      lines.push("• *"+p+item.name+"*"+(item.aliases?.length?"  _( "+item.aliases.join(" / ")+" )_":""),item.description||descriptions[requested]||"Use this command","");
    }
    lines.push("━━━━━━━━━━━━━━━━━━━━","↩️ Main menu: *"+p+"menu*");
    return reply(lines.join("\n"));
  }
};