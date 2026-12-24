import { randomUUID } from "node:crypto";

export function parseCommand(text, prefix = ".") {
  if (typeof text !== "string" || !text.startsWith(prefix)) return null;
  const body = text.slice(prefix.length).trim();
  if (!body) return null;
  const [rawName, ...args] = body.split(/\s+/);
  return { name: rawName.toLowerCase(), args };
}

export function createCommandHandler({ plugins, prefix, logger }) {
  const lookup = new Map();
  for (const plugin of plugins) {
    lookup.set(plugin.name.toLowerCase(), plugin);
    for (const alias of plugin.aliases || []) lookup.set(alias.toLowerCase(), plugin);
  }

  return async function handleCommand(context) {
    const parsed = parseCommand(context.text, context.prefix || prefix);
    if (!parsed) return false;
    const plugin = lookup.get(parsed.name);
    if (!plugin) return false;
    const isSearch = plugin.category === "download" && parsed.args.length > 0 &&
      !parsed.args.some(value => /^https?:\\/\\//i.test(value));
    const searchId = isSearch ? randomUUID() : null;
    const sendActivity = async (type, detail) => {
      const endpoint = process.env.OMNIBOT_CONTROL_URL?.replace(/\\/command$/, "/event");
      const token = process.env.OMNIBOT_CONTROL_TOKEN;
      if (!searchId || !endpoint || !token) return;
      try {
        await fetch(endpoint, { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
          body: JSON.stringify({ type, id: searchId, label: parsed.name, account: process.env.OMNIBOT_ACCOUNT_INDEX || "", detail: String(detail || "").slice(0, 180) }),
          signal: AbortSignal.timeout(1200) });
      } catch {}
    };
    if (searchId) void sendActivity("search-start", parsed.args.join(" "));
    try {
      await plugin.execute({ ...context, plugins, args: parsed.args, command: parsed.name });
      if (searchId) void sendActivity("search-complete", "Search finished");
    } catch (error) {
      if (searchId) void sendActivity("search-failed", error.message || "Search failed");
      logger.error({ err: error, command: parsed.name }, "Command failed");
      await context.reply("❌ That command failed. Please try again later.");
    }
    return true;
  };
};