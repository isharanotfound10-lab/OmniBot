function calculate(expression) {
  const tokens = expression.match(/\d+(?:\.\d+)?|(?:\.\d+)|[()+\-*/%^]/g);
  if (!tokens || tokens.join("") !== expression.replace(/\s+/g, "")) throw new Error("I could not read that sum");
  let index = 0;
  const peek = () => tokens[index];
  const take = () => tokens[index++];
  function primary() {
    const token = take();
    if (token === "+") return primary();
    if (token === "-") return -primary();
    if (token === "(") {
      const value = addSub();
      if (take() !== ")") throw new Error("Add a ) to close the brackets");
      return value;
    }
    if (!token || !/^\d*\.?\d+$/.test(token)) throw new Error("I need a number here");
    return Number(token);
  }
  function power() {
    const left = primary();
    if (peek() === "^") { take(); return left ** unary(); }
    return left;
  }
  function unary() {
    if (peek() === "+") { take(); return unary(); }
    if (peek() === "-") { take(); return -unary(); }
    return power();
  }
  function mulDiv() {
    let value = unary();
    while (["*", "/", "%"].includes(peek())) {
      const op = take(), right = unary();
      if ((op === "/" || op === "%") && right === 0) throw new Error("You cannot divide by zero");
      value = op === "*" ? value * right : op === "/" ? value / right : value % right;
    }
    return value;
  }
  function addSub() {
    let value = mulDiv();
    while (peek() === "+" || peek() === "-") {
      const op = take(), right = mulDiv();
      value = op === "+" ? value + right : value - right;
    }
    return value;
  }
  const result = addSub();
  if (index !== tokens.length || !Number.isFinite(result)) throw new Error("Please check the sum and try again");
  return Number(result.toPrecision(12)).toString();
}

export default {
  name: "shortlink", aliases: ["qr", "calc", "translate", "sticker", "toimg", "tomp3", "toaudio"],
  category: "utility",
  description: "Small tools that make everyday jobs easier",
  async execute({ reply, args, command, sock, chat, msg }) {
    const input = args.join(" ").trim();
    if (command === "shortlink") {
      if (!/^https?:\/\//i.test(input)) return reply("ℹ️ *How to use:* .shortlink https://example.com\nPaste the long web link after the command.");
      try {
        const response = await fetch("https://is.gd/create.php?format=simple&url=" + encodeURIComponent(input), { signal: AbortSignal.timeout(12000) });
        const result = (await response.text()).trim();
        if (!response.ok || !/^https?:\/\//i.test(result)) throw new Error("The link service could not make a short link");
        return reply("🔗 *Here is your short link:*\n" + result);
      } catch { return reply("❌ I couldn't make that link shorter. Please try again later."); }
    }
    if (command === "qr") {
      if (!input) return reply("ℹ️ *How to use:* .qr Hello or .qr https://example.com\nI will turn your words or link into a QR picture.");
      try {
        const response = await fetch("https://api.qrserver.com/v1/create-qr-code/?size=600x600&data=" + encodeURIComponent(input), { signal: AbortSignal.timeout(12000) });
        if (!response.ok) throw new Error("QR service unavailable");
        const buffer = Buffer.from(await response.arrayBuffer());
        return sock.sendMessage(chat, { image: buffer, caption: "📱 Here is your QR picture!" }, { quoted: msg });
      } catch { return reply("❌ I couldn't make the QR picture. Please try again later."); }
    }
    if (command === "calc") {
      if (!input) return reply("🧮 *How to use:* .calc 12 * (5 + 2)\nI can add (+), take away (-), multiply (*), divide (/), and use brackets.");
      if (input.length > 160) return reply("❌ That sum is too long. Please make it shorter.");
      try { return reply("🧮 *Your answer:* " + input + " = *" + calculate(input) + "*"); }
      catch (error) { return reply("❌ I couldn't do that sum. " + error.message + "."); }
    }
    if (command === "translate") {
      const match = input.match(/^([a-z]{2,5})\s+([a-z]{2,5})\s+([\s\S]+)$/i);
      if (!match) return reply("🌐 *How to use:* .translate en si Hello\nThis changes English words into Sinhala. First type the starting language, then the new language, then your words. Example: .translate en si Hello\nLanguage codes: en = English, si = Sinhala, ta = Tamil, hi = Hindi, ja = Japanese, fr = French, de = German, es = Spanish. Use auto to guess the first language.");
      const [, source, target, text] = match;
      if (text.length > 450) return reply("❌ That message is too long. Please use fewer than 450 letters.");
      try {
        const url = "https://api.mymemory.translated.net/get?q=" + encodeURIComponent(text) +
          "&langpair=" + encodeURIComponent(source.toLowerCase() + "|" + target.toLowerCase());
        const response = await fetch(url, { signal: AbortSignal.timeout(12000) });
        if (!response.ok) throw new Error("The translation service is not answering");
        const data = await response.json();
        const translated = data?.responseData?.translatedText;
        if (!translated || data?.responseStatus >= 400) throw new Error(data?.responseDetails || "No translation came back");
        return reply("🌐 *" + source.toLowerCase() + " → " + target.toLowerCase() + "*\n" + translated);
      } catch (error) {
        return reply("❌ I couldn't translate that. " + String(error.message || "Please try again later.").slice(0, 140));
      }
    }
    if (["sticker", "toimg", "tomp3", "toaudio"].includes(command)) {
      const names = {
        sticker: "make a sticker from a picture or video",
        toimg: "turn a sticker into a picture",
        tomp3: "take the sound out of a video",
        toaudio: "take the sound out of a video"
      };
      return reply("🛠️ Sorry! I can't " + names[command] + " yet. This tool is not ready.");
    }
  }
};