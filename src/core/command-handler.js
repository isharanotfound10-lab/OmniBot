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
    if (!parsed) {
      for (const plugin of plugins) {
        if (typeof plugin.handleMessage !== "function") continue;
        try {
          if (await plugin.handleMessage({ ...context, plugins })) return true;
        } catch (error) {
          logger.error({ err: error, plugin: plugin.name }, "Plugin message handler failed");
          await context.reply("❌ That selection could not be processed. Please try again.");
          return true;
        }
      }
      return false;
    }
    const plugin = lookup.get(parsed.name);
    if (!plugin) {
      await context.react?.("❓");
      return false;
    }
    try {
      await context.react?.("👀");
      await plugin.execute({ ...context, plugins, args: parsed.args, command: parsed.name });
      if (parsed.name !== "ping" && parsed.name !== "p") await context.react?.("✅");
    } catch (error) {
      logger.error({ err: error, command: parsed.name }, "Command failed");
      await context.react?.("❌");
      await context.reply("❌ That command failed. Please try again later.");
    }
    return true;
  };
};
