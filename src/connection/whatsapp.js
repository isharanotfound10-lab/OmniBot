import * as baileys from "@whiskeysockets/baileys";
import qrcode from "qrcode-terminal";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { mkdir } from "node:fs/promises";
import { logger } from "../utils/logger.js";

// Baileys v6 may be exposed through a nested default export depending on
// how Node resolves the package's CommonJS/ESM interop.
const makeWASocket =
  baileys.default?.default ??
  baileys.default ??
  baileys.makeWASocket;

const DisconnectReason =
  baileys.DisconnectReason ??
  baileys.default?.DisconnectReason ??
  baileys.default?.default?.DisconnectReason;

const fetchLatestWaWebVersion =
  baileys.fetchLatestWaWebVersion ??
  baileys.default?.fetchLatestWaWebVersion ??
  baileys.default?.default?.fetchLatestWaWebVersion;

const useMultiFileAuthState =
  baileys.useMultiFileAuthState ??
  baileys.default?.useMultiFileAuthState ??
  baileys.default?.default?.useMultiFileAuthState;

let activeSocket = null;
let shutdownRequested = false;
let shutdownHandlersRegistered = false;

function registerShutdownHandlers() {
  if (shutdownHandlersRegistered) return;
  shutdownHandlersRegistered = true;
  const shutdown = signal => {
    shutdownRequested = true;
    logger.info({ signal }, "Stopping OmniBot cleanly before the runner session ends");
    try {
      activeSocket?.end(new Error("Process received " + signal));
    } catch (error) {
      logger.warn({ err: error }, "Error while closing the WhatsApp socket");
    }
    const forceExit = setTimeout(() => process.exit(0), 1500);
    forceExit.unref();
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

if (typeof makeWASocket !== "function") {
  throw new TypeError("Could not resolve Baileys makeWASocket export.");
}
if (typeof fetchLatestWaWebVersion !== "function" ||
    typeof useMultiFileAuthState !== "function") {
  throw new TypeError("Could not resolve required Baileys v6 exports.");
}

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
  } finally {
    rl.close();
  }
}

export async function startWhatsApp({ config, createMessageHandler }) {
  await mkdir(config.sessionDir, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(config.sessionDir);
  const method = await chooseAuthMethod(config, state.creds.registered);
  const versionResult = await fetchLatestWaWebVersion();
  if (!versionResult.isLatest) {
    const detail = versionResult.error?.message || String(versionResult.error || "unknown fetch error");
    throw new Error(`Could not retrieve the current WhatsApp Web version; refusing to connect with a potentially outdated version. ${detail}`);
  }
  const { version } = versionResult;
  logger.info({ version, method, versionSource: "live WhatsApp Web" }, "Starting WhatsApp connection");

  const sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false,
    logger,
    browser: ["Ubuntu", "Chrome", "20.0.04"],
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false
  });
  activeSocket = sock;
  registerShutdownHandlers();

  sock.ev.on("creds.update", saveCreds);
  // Build the message listener with this socket instance, including after reconnects.
  sock.ev.on("messages.upsert", createMessageHandler(sock));

  let pairingRequested = false;
  sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
    if (qr && method === "qr") {
      logger.info("Scan this QR code with WhatsApp → Linked devices:");
      qrcode.generate(qr, { small: true });
    }

    // Baileys emits a QR update when the socket is ready to request a pairing code.
    if (qr && method === "pairing" && !state.creds.registered && !pairingRequested) {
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
      logger.warn({ statusCode, loggedOut, shuttingDown: shutdownRequested }, "WhatsApp connection closed");
      if (shutdownRequested) return;
      if (!loggedOut) {
        setTimeout(() => startWhatsApp({ config, createMessageHandler }).catch(error =>
          logger.error({ err: error }, "Reconnect failed")
        ), 3000);
      } else {
        logger.error("Session logged out. Clear auth_info only if you intend to pair again.");
      }
    }
  });

  return sock;
}
