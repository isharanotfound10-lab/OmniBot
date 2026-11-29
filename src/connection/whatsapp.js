import makeWASocket, { DisconnectReason, fetchLatestBaileysVersion, useMultiFileAuthState } from "@whiskeysockets/baileys";
import qrcode from "qrcode-terminal";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { mkdir } from "node:fs/promises";
import { logger } from "../utils/logger.js";

async function chooseAuthMethod(config, registered) {
  if (registered) return "saved";
  if (config.authMethod !== "both") return config.authMethod;
  if (!process.stdin.isTTY) {
    logger.warn("Non-interactive terminal: defaulting to QR. Set AUTH_METHOD=pairing to use pairing on a server.");
    return "qr";
  }
  const rl = readline.createInterface({ input, output });
  try {
    const answer = (await rl.question("Connect using [1] QR code or [2] pairing code? ")).trim();
    return answer === "2" ? "pairing" : "qr";
  } finally { rl.close(); }
}

export async function startWhatsApp({ config, onMessages }) {
  await mkdir(config.sessionDir, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(config.sessionDir);
  const method = await chooseAuthMethod(config, state.creds.registered);
  const { version } = await fetchLatestBaileysVersion();
  logger.info({ version, method }, "Starting WhatsApp connection");

  const sock = makeWASocket({
    version, auth: state, printQRInTerminal: false, logger,
    browser: ["OmniBot", "Chrome", "1.0.0"],
    markOnlineOnConnect: false, syncFullHistory: false,
    generateHighQualityLinkPreview: false
  });

  sock.ev.on("creds.update", saveCreds);
  sock.ev.on("messages.upsert", onMessages);
  let pairingRequested = false;

  sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
    if (qr && method === "qr") {
      logger.info("Scan this QR with WhatsApp → Linked devices:");
      qrcode.generate(qr, { small: true });
    }
    if (method === "pairing" && !state.creds.registered && !pairingRequested && (connection === "connecting" || qr)) {
      if (!config.pairingPhoneNumber) {
        logger.error("PAIRING_PHONE_NUMBER is required for pairing-code authentication.");
        return;
      }
      pairingRequested = true;
      try {
        const code = await sock.requestPairingCode(config.pairingPhoneNumber);
        logger.info("WhatsApp pairing code: " + code);
        logger.info("Enter it in WhatsApp → Linked devices → Link with phone number.");
      } catch (error) {
        pairingRequested = false;
        logger.error({ err: error }, "Could not generate pairing code");
      }
    }
    if (connection === "open") logger.info("WhatsApp connected successfully");
    if (connection === "close") {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = statusCode === DisconnectReason.loggedOut;
      logger.warn({ statusCode, loggedOut }, "WhatsApp connection closed");
      if (!loggedOut) {
        setTimeout(() => startWhatsApp({ config, onMessages }).catch(err =>
          logger.error({ err }, "Reconnect failed")), 3000);
      } else logger.error("Session logged out. Clear auth_info only if you intend to pair again.");
    }
  });
  return sock;
}
