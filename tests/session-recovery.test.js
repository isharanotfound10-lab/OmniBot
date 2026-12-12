import test from "node:test";
import assert from "node:assert/strict";
import { isBrokenSignalSessionRetryError } from "../src/connection/session-recovery.js";

test("detects Baileys bad-request while sending a Signal retry request", () => {
  const error = new Error("bad-request");
  error.output = { statusCode: 500 };
  error.stack += "\n at assertSessions (messages-send.js:176)\n at sendRetryRequest (messages-recv.js:100)";
  assert.equal(isBrokenSignalSessionRetryError(error), true);
});

test("does not discard a session for an unrelated HTTP 500", () => {
  const error = new Error("Internal Server Error");
  error.output = { statusCode: 500 };
  error.stack += "\n at fetchRemoteConfig";
  assert.equal(isBrokenSignalSessionRetryError(error), false);
});

test("does not discard a session for a bad request outside Signal retry handling", () => {
  const error = new Error("bad-request");
  error.output = { statusCode: 500 };
  error.stack += "\n at sendMessage";
  assert.equal(isBrokenSignalSessionRetryError(error), false);
});
