export default {
 name:"weather",aliases:["time","define","wiki"],category:"utility",description:"Check weather, local time, word meanings and Wikipedia",
 async execute({reply,args,command}) {
  const input=args.join(" ").trim();
  if(command==="time") {
   const zone=input||"Asia/Colombo";
   try{return reply("🕒 *Local time*\n"+new Intl.DateTimeFormat("en",{dateStyle:"full",timeStyle:"long",timeZone:zone}).format(new Date())+"\n🌍 "+zone);}
   catch{return reply("❌ Unknown time zone. Example: .time Asia/Colombo");}
  }
  if(!input) return reply(command==="weather"?"🌦️ Use: .weather Colombo":command==="define"?"📖 Use: .define serendipity":"📚 Use: .wiki Sri Lanka");
  try {
   if(command==="weather") {
    const geo=await fetch("https://geocoding-api.open-meteo.com/v1/search?name="+encodeURIComponent(input)+"&count=1&language=en&format=json",{signal:AbortSignal.timeout(12000)});
    const place=(await geo.json()).results?.[0]; if(!place) return reply("❌ I couldn't find that place.");
    const res=await fetch("https://api.open-meteo.com/v1/forecast?latitude="+place.latitude+"&longitude="+place.longitude+"&current=temperature_2m,relative_humidity_2m,apparent_temperature,wind_speed_10m,weather_code",{signal:AbortSignal.timeout(12000)});
    const w=(await res.json()).current; if(!w) throw new Error("No weather data");
    return reply("🌦️ *Weather — "+place.name+", "+(place.country||"")+"*\n🌡️ Temperature: "+w.temperature_2m+"°C\n🤗 Feels like: "+w.apparent_temperature+"°C\n💧 Humidity: "+w.relative_humidity_2m+"%\n💨 Wind: "+w.wind_speed_10m+" km/h\n🕒 Updated: "+w.time);
   }
   if(command==="define") {
    const r=await fetch("https://api.dictionaryapi.dev/api/v2/entries/en/"+encodeURIComponent(input),{signal:AbortSignal.timeout(12000)});
    const d=await r.json(); if(!r.ok||!d[0]) return reply("📖 I couldn't find a definition for that word.");
    const defs=d[0].meanings?.flatMap(m=>m.definitions?.slice(0,2).map(x=>m.partOfSpeech+": "+x.definition))||[];
    return reply("📖 *"+d[0].word+"*\n"+defs.slice(0,4).map((x,i)=>(i+1)+". "+x).join("\n"));
   }
   const r=await fetch("https://en.wikipedia.org/api/rest_v1/page/summary/"+encodeURIComponent(input.replace(/ /g,"_")),{signal:AbortSignal.timeout(12000)});
   const d=await r.json(); if(!r.ok||!d.extract) return reply("📚 I couldn't find a Wikipedia summary.");
   return reply("📚 *"+d.title+"*\n"+d.extract.slice(0,3000)+(d.content_urls?.desktop?.page?"\n\n🔗 "+d.content_urls.desktop.page:""));
  } catch {return reply("❌ That service is unavailable right now. Please try again.");}
 }
};