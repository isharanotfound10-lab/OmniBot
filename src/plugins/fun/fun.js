const pick=a=>a[Math.floor(Math.random()*a.length)];
export default {
 name:"joke",aliases:["quote","fact","ship","8ball","coinflip"],category:"fun",description:"Jokes, quotes, facts and mini-games",
 async execute({reply,args,command,msg}) {
  if(command==="joke") return reply("😂 "+pick(["Why did the computer go to the doctor? It had a virus.","I told my Wi-Fi we needed space. Now it won't connect.","Why do programmers prefer dark mode? Because light attracts bugs."]));
  if(command==="quote") return reply("💭 "+pick(["“Great things are done by a series of small things brought together.” — Van Gogh","“It always seems impossible until it's done.” — Nelson Mandela","“The secret of getting ahead is getting started.” — Mark Twain"]));
  if(command==="fact") return reply("🧠 Did you know? "+pick(["Octopuses have three hearts.","A day on Venus is longer than its year.","Honey can remain edible for an extremely long time when properly sealed.","Bananas are berries, botanically speaking."]));
  if(command==="coinflip") return reply("🪙 The coin says: *"+pick(["HEADS","TAILS"])+"!*");
  if(command==="8ball") return reply("🎱 "+pick(["It is certain.","Ask again later.","Without a doubt.","My reply is no.","Signs point to yes.","Very doubtful.","Absolutely!","The outlook is good."]));
  if(command==="ship") {
   const ctx=msg?.message?.extendedTextMessage?.contextInfo||{};
   const mentioned=ctx.mentionedJid||[];
   const names=args.filter(x=>!/^@/.test(x)).join(" ");
   const score=Math.floor(Math.random()*101);
   return reply("💘 *Compatibility meter*\n"+(mentioned.length?mentioned.join(" + "):names||"You + your crush")+"\n\n"+score+"% "+(score>80?"💕 Perfect match!":score>50?"✨ Looking promising!": "😅 Maybe just friends!"));
  }
 }
};