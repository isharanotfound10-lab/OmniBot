import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { config } from "./config.js";
import { startWhatsApp } from "./connection/whatsapp.js";
import { loadPlugins } from "./core/plugin-loader.js";
import { createCommandHandler } from "./core/command-handler.js";
import { createMessageHandler } from "./core/message-handler.js";
import { RateLimiter } from "./core/rate-limiter.js";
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
  logger.info({ count: plugins.length, prefix: config.prefix }, "OmniBot initialized");
  const onMessages = createMessageHandler({
    sock: null,
    commandHandler: context => commandHandler({ ...context, plugins, config }),
    rateLimiter, config, logger
  });
  await startWhatsApp({ config, onMessages });
}
main().catch(error => {
  logger.fatal({ err: error }, "OmniBot failed to start");
  process.exitCode = 1;
});
