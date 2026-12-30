import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { config } from "./config.js";
import { startWhatsApp } from "./connection/whatsapp.js";
import { loadPlugins } from "./core/plugin-loader.js";
import { createCommandHandler } from "./core/command-handler.js";
import { createMessageHandler } from "./core/message-handler.js";
import { RateLimiter } from "./core/rate-limiter.js";
import { MessageCache } from "./core/message-cache.js";
import { logger } from "./utils/logger.js";

async function main() {
  await Promise.all([
    mkdir(config.dataDir, { recursive: true }),
    mkdir(config.tempDir, { recursive: true })
  ]);

  const pluginDir = fileURLToPath(new URL("./plugins/", import.meta.url));
  const plugins = await loadPlugins(pluginDir, logger);
  const commandHandler = createCommandHandler({ plugins, prefix: config.prefix, logger });
  const rateLimiter = new RateLimiter(config.commandCooldownMs);
  // The cache lives inside the per-account session directory, so the existing
  // encrypted bot-sessions backup preserves it across GitHub Actions restarts.
  const messageCache = new MessageCache(config.sessionDir);
  await messageCache.load();

  logger.info({ count: plugins.length, prefix: config.prefix }, "OmniBot initialized");

  await startWhatsApp({
    config,
    createMessageHandler: sock => createMessageHandler({
      sock,
      commandHandler: context => commandHandler({ ...context, plugins, config }),\n      pendingMessageHandler: context => plugins.find(plugin => typeof plugin.handlePendingMessage === "function")?.handlePendingMessage(context) || false,
      rateLimiter,
      messageCache,
      config,
      logger
    })
  });
}

main().catch(error => {
  logger.fatal({ err: error }, "OmniBot failed to start");
  process.exitCode = 1;
});
