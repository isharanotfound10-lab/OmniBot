import test from "node:test";
import assert from "node:assert/strict";
import * as baileys from "@whiskeysockets/baileys";

test("Baileys v7 exposes the socket and auth APIs OmniBot requires", () => {
  assert.equal(typeof baileys.makeWASocket, "function");
  assert.equal(typeof baileys.default, "function");
  assert.equal(typeof baileys.useMultiFileAuthState, "function");
  assert.equal(typeof baileys.fetchLatestWaWebVersion, "function");
  assert.ok(baileys.DisconnectReason);
});
