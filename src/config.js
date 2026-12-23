import "dotenv/config";
import dotenv from "dotenv";
import path from "node:path";

// Load the committed settings file; real environment variables take precedence.
dotenv.config({ path: "settings.txt", override: false });

const number = (value, fallback) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};

const botNumber = (process.env.BOT_NUMBER || "").replace(/\D/g, "");

export const config = Object.freeze({
  botName: process.env.BOT_NAME || "OmniBot",
  prefix: process.env.PREFIX || ".",
  authMethod: (process.env.AUTH_METHOD || "both").toLowerCase(),
  pairingPhoneNumber: (process.env.PAIRING_PHONE_NUMBER || botNumber).replace(/\D/g, ""),
  ownerNumbers: [...new Set([botNumber, ...(process.env.OWNER_NUMBER || "").split(",").map(value => value.replace(/\D/g, "")).filter(Boolean)])],
  sessionDir: path.resolve(process.env.SESSION_DIR || "auth_info"),
  dataDir: path.resolve(process.env.DATA_DIR || "data"),
  tempDir: path.resolve(process.env.TEMP_DIR || "temp"),
  logLevel: process.env.LOG_LEVEL || "info",
  commandCooldownMs: number(process.env.COMMAND_COOLDOWN_MS, 1500),
  telegramBridgeEnabled: process.env.TELEGRAM_BRIDGE_ENABLED === "true"
});

if (!["qr", "pairing", "both"].includes(config.authMethod)) {
  throw new Error("AUTH_METHOD must be qr, pairing, or both");
}

if (config.authMethod === "pairing" && !config.pairingPhoneNumber) {
  throw new Error("BOT_NUMBER (or PAIRING_PHONE_NUMBER) is required for pairing-code authentication.");
}
if (!config.ownerNumbers.length) {
  throw new Error("BOT_NUMBER is required to configure the bot owner.");
}
