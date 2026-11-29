import pino from "pino";
import { config } from "../config.js";

export const logger = pino({
  level: config.logLevel,
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: {
    paths: ["*.password", "*.token", "*.secret", "*.auth", "*.creds"],
    censor: "[REDACTED]"
  }
});
