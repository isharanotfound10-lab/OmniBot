#!/usr/bin/env node
import {
  createCipheriv, createDecipheriv, randomBytes, scryptSync
} from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  mkdtemp, mkdir, readFile, rm, writeFile
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const MAGIC = Buffer.from("OMNIBOT1");
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

function getSecret(value = process.env.SESSION_ENCRYPTION_KEY) {
  if (typeof value !== "string" || value.length < 32) {
    throw new Error("SESSION_ENCRYPTION_KEY must be set to a random secret of at least 32 characters.");
  }
  return value;
}

export function encryptBuffer(plainText, secret = process.env.SESSION_ENCRYPTION_KEY) {
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const key = scryptSync(getSecret(secret), salt, KEY_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plainText), cipher.final()]);
  return Buffer.concat([MAGIC, salt, iv, cipher.getAuthTag(), encrypted]);
}

export function decryptBuffer(payload, secret = process.env.SESSION_ENCRYPTION_KEY) {
  const minimumLength = MAGIC.length + SALT_BYTES + IV_BYTES + TAG_BYTES;
  if (!Buffer.isBuffer(payload) || payload.length <= minimumLength ||
      !payload.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error("Encrypted session archive has an invalid format.");
  }
  let offset = MAGIC.length;
  const salt = payload.subarray(offset, offset += SALT_BYTES);
  const iv = payload.subarray(offset, offset += IV_BYTES);
  const tag = payload.subarray(offset, offset += TAG_BYTES);
  const encrypted = payload.subarray(offset);
  const key = scryptSync(getSecret(secret), salt, KEY_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]);
}

async function encryptDirectory(sourceDir, outputFile) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "omnibot-session-"));
  try {
    const archivePath = path.join(tempDir, "session.tar.gz");
    execFileSync("tar", ["-czf", archivePath, "-C", path.resolve(sourceDir), "."], {
      stdio: "pipe",
      maxBuffer: 16 * 1024 * 1024
    });
    const archive = await readFile(archivePath);
    await mkdir(path.dirname(path.resolve(outputFile)), { recursive: true });
    await writeFile(outputFile, encryptBuffer(archive), { mode: 0o600 });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function decryptDirectory(inputFile, destinationDir) {
  const encrypted = await readFile(inputFile);
  const archive = decryptBuffer(encrypted);
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "omnibot-session-"));
  try {
    const archivePath = path.join(tempDir, "session.tar.gz");
    await writeFile(archivePath, archive, { mode: 0o600 });
    await rm(destinationDir, { recursive: true, force: true });
    await mkdir(destinationDir, { recursive: true });
    execFileSync("tar", [
      "-xzf", archivePath, "-C", path.resolve(destinationDir), "--no-same-owner"
    ], { stdio: "pipe", maxBuffer: 16 * 1024 * 1024 });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function main() {
  const [operation, source, destination] = process.argv.slice(2);
  if (operation === "encrypt" && source && destination) {
    await encryptDirectory(source, destination);
    process.stdout.write("WhatsApp session encrypted.\n");
    return;
  }
  if (operation === "decrypt" && source && destination) {
    await decryptDirectory(source, destination);
    process.stdout.write("WhatsApp session restored.\n");
    return;
  }
  throw new Error("Usage: node scripts/session-store.js <encrypt|decrypt> <source> <destination>");
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  main().catch(error => {
    process.stderr.write((error.message || String(error)) + "\n");
    process.exitCode = 1;
  });
}
