import test from "node:test";
import assert from "node:assert/strict";
import { encryptBuffer, decryptBuffer } from "../scripts/session-store.js";
import { generateSessionKey } from "../scripts/generate-session-key.js";

const secret = "test-only-session-encryption-key-32-chars";

test("encrypted session payload round-trips", () => {
  const original = Buffer.from("Baileys auth state test payload");
  const encrypted = encryptBuffer(original, secret);
  assert.notDeepEqual(encrypted, original);
  assert.deepEqual(decryptBuffer(encrypted, secret), original);
});

test("encrypted session payload rejects a wrong key", () => {
  const encrypted = encryptBuffer(Buffer.from("private session"), secret);
  assert.throws(() => decryptBuffer(encrypted, "another-test-key-with-at-least-32-characters"));
});

test("encrypted session payload detects tampering", () => {
  const encrypted = encryptBuffer(Buffer.from("private session"), secret);
  encrypted[encrypted.length - 1] ^= 1;
  assert.throws(() => decryptBuffer(encrypted, secret));
});

test("session key generator creates a unique 256-bit hex key", () => {
  const first = generateSessionKey();
  const second = generateSessionKey();
  assert.match(first, /^[a-f0-9]{64}$/);
  assert.notEqual(first, second);
});
