import * as baileys from "@whiskeysockets/baileys";
import qrcode from "qrcode-terminal";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { logger } from "../utils/logger.js";
import { isBrokenSignalSessionRetryError } from "./session-recovery.js";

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
let activeSaveCreds = null;
let shutdownRequested = false;
let shutdownHandlersRegistered = false;
let fatalHandlersRegistered = false;
let fatalRecoveryRequested = false;

function registerShutdownHandlers() {
  if (shutdownHandlersRegistered) return;
  shutdownHandlersRegistered = true;

  const shutdown = async signal => {
    if (shutdownRequested) return;
    shutdownRequested = true;
    logger.info({ signal }, "Stopping OmniBot cleanly; flushing WhatsApp credentials before exit");

    try {
      // Baileys normally persists every creds.update. Flush once more so a
      // cancellation immediately after an update does not lose the latest state.
      if (activeSaveCreds) await activeSaveCreds();
      logger.info("WhatsApp credentials flushed to disk");
    } catch (error) {
      logger.error({ err: error }, "Could not flush WhatsApp credentials during shutdown");
      if (process.env.OMNIBOT_SESSION_VALID_MARKER) {
        await rm(process.env.OMNIBOT_SESSION_VALID_MARKER, { force: true }).catch(() => {});
      }
      process.exitCode = 1;
    }

    try {
      activeSocket?.end(new Error("Process received " + signal));
    } catch (error) {
      logger.warn({ err: error }, "Error while closing the WhatsApp socket");
    }

    // Leave time for the runner to collect the completed child process and run
    // the always() artifact-upload steps.
    const forceExit = setTimeout(() => process.exit(process.exitCode ?? 0), 4000);
    forceExit.unref();
  };

  process.once("SIGINT", () => { void shutdown("SIGINT"); });
  process.once("SIGTERM", () => { void shutdown("SIGTERM"); });
}


function registerFatalErrorHandlers(sessionDir) {
  if (fatalHandlersRegistered) return;
  fatalHandlersRegistered = true;

  const handleFatal = async (error, origin) => {
    if (fatalRecoveryRequested) return;
    fatalRecoveryRequested = true;

    if (isBrokenSignalSessionRetryError(error)) {
      logger.error(
        { err: error, origin },
        "Baileys failed its Signal retry request with bad-request/500. Treating the restored session as unusable and requesting fresh pairing."
      );
      try {
        if (process.env.OMNIBOT_SESSION_VALID_MARKER) {
          await rm(process.env.OMNIBOT_SESSION_VALID_MARKER, { force: true });
        }
        if (process.env.OMNIBOT_SESSION_INVALID_MARKER) {
          await writeFile(process.env.OMNIBOT_SESSION_INVALID_MARKER, new Date().toISOString(), { mode: 0o600 });
        }
        await rm(sessionDir, { recursive: true, force: true });
        process.exit(42);
      } catch (cleanupError) {
        logger.fatal({ err: cleanupError, originalError: error }, "Could not invalidate the broken WhatsApp session");
        process.exit(1);
      }
      return;
    }

    logger.fatal({ err: error, origin }, "Unhandled fatal error in WhatsApp connection");
    process.exit(1);
  };

  process.once("uncaughtException", error => { void handleFatal(error, "uncaughtException"); });
  process.once("unhandledRejection", reason => { void handleFatal(reason, "unhandledRejection"); });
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
  activeSaveCreds = saveCreds;
  registerShutdownHandlers();
  registerFatalErrorHandlers(config.sessionDir);

  sock.ev.on("creds.update", saveCreds);
  sock.ev.on("messages.upsert", createMessageHandler(sock));

  let readyNotified = false;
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

    if (connection === "open") {
      logger.info("WhatsApp connected successfully");
      if (!readyNotified) {
        readyNotified = true;
        const ownerNumber = config.ownerNumbers.at(-1);
        if (ownerNumber) {
          try {
            await sock.sendMessage(ownerNumber + "@s.whatsapp.net", {
              text: "🤖 *OmniBot is ready!\\n\\n✅ WhatsApp connected successfully.\\n🟢 I'm online and ready to use.\\n\\nType *.help* to see my commands."
            });
            logger.info("Sent the ready notification to the bot owner.");
          } catch (error) {
            logger.warn({ err: error }, "Could not send the ready notification to the bot owner");
          }
        } else {
          logger.warn("No owner number is configured; skipping the ready notification.");
        }
      }
      if (process.env.OMNIBOT_SESSION_VALID_MARKER) {
        try {
          await writeFile(process.env.OMNIBOT_SESSION_VALID_MARKER, new Date().toISOString(), { mode: 0o600 });
          if (process.env.OMNIBOT_SESSION_INVALID_MARKER) await rm(process.env.OMNIBOT_SESSION_INVALID_MARKER, { force: true });
          logger.info("Session marked valid for encrypted backup.");
        } catch (error) {
          logger.error({ err: error }, "Could not mark the connected session as valid");
        }
      }
    }

    if (connection === "close") {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = statusCode === DisconnectReason.loggedOut;
      logger.warn({ statusCode, loggedOut, shuttingDown: shutdownRequested }, "WhatsApp connection closed");
      if (shutdownRequested) return;

      if (loggedOut) {
        // Exit with a distinct code so GitHub Actions can discard this rejected
        // auth directory and immediately restart in fresh-pairing mode.
        logger.error("WhatsApp rejected this saved session (401/logged out). Clearing the invalid local session and requesting a new pairing code.");
        try {
          if (process.env.OMNIBOT_SESSION_VALID_MARKER) {
            await rm(process.env.OMNIBOT_SESSION_VALID_MARKER, { force: true });
          }
          if (process.env.OMNIBOT_SESSION_INVALID_MARKER) {
            await writeFile(process.env.OMNIBOT_SESSION_INVALID_MARKER, new Date().toISOString(), { mode: 0o600 });
          }
          await rm(config.sessionDir, { recursive: true, force: true });
        } catch (error) {
          logger.error({ err: error }, "Could not clear the rejected WhatsApp session");
          process.exit(1);
          return;
        }
        process.exit(42);
        return;
      }

      setTimeout(() => startWhatsApp({ config, createMessageHandler }).catch(error =>
        logger.error({ err: error }, "Reconnect failed")
      ), 3000);
    }
  });

  return sock;
}
