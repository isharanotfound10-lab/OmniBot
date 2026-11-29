async function getJson(url) {
 const response=await fetch(url,{headers:{"User-Agent":"OmniBot/1.0 (WhatsApp bot)"},signal:AbortSignal.timeout(15000)});
 const raw=await response.text();
 let data;try{data=JSON.parse(raw);}catch{throw new Error("HTTP "+response.status+" returned an unreadable response");}
 if(!response.ok)throw new Error("HTTP "+response.status+(data.reason?": "+data.reason:""));
 return data;
}
export default {
 name:"weather",aliases:["time","define","wiki"],category:"utility",description:"Check weather, local time, word meanings and Wikipedia",
 async execute({reply,args,command,logger}) {
  const input=args.join(" ").trim();
  if(command==="time") {
   const zone=input||"Asia/Colombo";
   try{return reply("🕒 *Local time*\n"+new Intl.DateTimeFormat("en",{dateStyle:"full",timeStyle:"long",timeZone:zone}).format(new Date())+"\n🌍 "+zone);}
   catch{return reply("❌ Unknown time zone. Example: .time Asia/Colombo");}
  }
  if(!input)return reply(command==="weather"?"🌦️ Use: .weather Colombo":command==="define"?"📖 Use: .define serendipity":"📚 Use: .wiki Sri Lanka");
  try {
   if(command==="weather") {
    const geo=await getJson("https://geocoding-api.open-meteo.com/v1/search?name="+encodeURIComponent(input)+"&count=1&language=en&format=json");
    const place=geo.results?.[0];if(!place)return reply("❌ I couldn't find that place. Try a nearby city name.");
    const data=await getJson("https://api.open-meteo.com/v1/forecast?latitude="+place.latitude+"&longitude="+place.longitude+"&current=temperature_2m,relative_humidity_2m,apparent_temperature,wind_speed_10m,weather_code");
    const w=data.current;if(!w)throw new Error("Weather data was missing from the response");
    const descriptions={0:"Clear sky",1:"Mainly clear",2:"Partly cloudy",3:"Overcast",45:"Fog",48:"Rime fog",51:"Light drizzle",53:"Drizzle",55:"Heavy drizzle",61:"Light rain",63:"Rain",65:"Heavy rain",71:"Light snow",73:"Snow",75:"Heavy snow",80:"Rain showers",81:"Rain showers",82:"Heavy rain showers",95:"Thunderstorm",96:"Thunderstorm with hail",99:"Heavy thunderstorm"};
    return reply("🌦️ *Weather — "+place.name+", "+(place.country||"")+"*\n☁️ "+(descriptions[w.weather_code]||"Current conditions")+
     "\n🌡️ Temperature: "+w.temperature_2m+"°C\n🤗 Feels like: "+w.apparent_temperature+"°C\n💧 Humidity: "+w.relative_humidity_2m+"%\n💨 Wind: "+w.wind_speed_10m+" km/h\n🕒 Updated: "+w.time);
   }
   if(command==="define") {
    let entries=[];
    try{entries=await getJson("https://api.dictionaryapi.dev/api/v2/entries/en/"+encodeURIComponent(input));}catch(error){logger?.warn?.({err:error},"Primary dictionary lookup failed");}
    const entry=Array.isArray(entries)?entries[0]:null;
    let definitions=entry?.meanings?.flatMap(m=>m.definitions?.slice(0,2).map(d=>({part:m.partOfSpeech,text:d.definition})))||[];
    let word=entry?.word||input;
    if(!definitions.length) {
     const fallback=await getJson("https://api.datamuse.com/words?sp="+encodeURIComponent(input)+"&md=d&max=1");
     const item=fallback[0];definitions=(item?.defs||[]).slice(0,4).map(d=>{const split=d.indexOf("\t");return {part:split>0?d.slice(0,split):"Meaning",text:split>0?d.slice(split+1):d};});
     word=item?.word||input;
    }
    if(!definitions.length)return reply("📖 I couldn't find a definition for *"+input+"*. Try another spelling.");
    return reply("📖 *"+word+"*\n"+definitions.slice(0,4).map((d,i)=>(i+1)+". *"+d.part+"* — "+d.text).join("\n"));
   }
   const data=await getJson("https://en.wikipedia.org/api/rest_v1/page/summary/"+encodeURIComponent(input.replace(/ /g,"_")));
   if(!data.extract)return reply("📚 I couldn't find a Wikipedia summary.");
   return reply("📚 *"+data.title+"*\n"+data.extract.slice(0,3000)+(data.content_urls?.desktop?.page?"\n\n🔗 "+data.content_urls.desktop.page:""));
  } catch(error) {
   logger?.error?.({err:error,command,input},"Lookup command failed");
   return reply("❌ *"+command+" couldn't reach its information service.*\nReason: "+String(error?.message||"Unknown error").slice(0,180)+"\nPlease try again in a moment.");
  }
 }
};