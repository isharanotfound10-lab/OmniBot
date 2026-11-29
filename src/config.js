import "dotenv/config";
import path from "node:path";

const number = (value, fallback) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};

export const config = Object.freeze({
  botName: process.env.BOT_NAME || "OmniBot",
  prefix: process.env.PREFIX || ".",
  authMethod: (process.env.AUTH_METHOD || "both").toLowerCase(),
  pairingPhoneNumber: (process.env.PAIRING_PHONE_NUMBER || "").replace(/\D/g, ""),
  ownerNumber: (process.env.OWNER_NUMBER || "").replace(/\D/g, ""),
  sessionDir: path.resolve(process.env.SESSION_DIR || "auth_info"),
  dataDir: path.resolve(process.env.DATA_DIR || "data"),
  tempDir: path.resolve(process.env.TEMP_DIR || "temp"),
  logLevel: process.env.LOG_LEVEL || "info",
  maxDownloadMb: number(process.env.MAX_DOWNLOAD_MB, 4096),
  commandCooldownMs: number(process.env.COMMAND_COOLDOWN_MS, 1500)
});

if (!["qr", "pairing", "both"].includes(config.authMethod)) {
  throw new Error("AUTH_METHOD must be qr, pairing, or both");
}
