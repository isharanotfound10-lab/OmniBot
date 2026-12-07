#!/usr/bin/env node
import { randomBytes } from "node:crypto";

export function generateSessionKey() {
  return randomBytes(32).toString("hex");
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  process.stdout.write(generateSessionKey() + "\n");
}
