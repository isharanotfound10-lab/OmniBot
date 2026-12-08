import test from "node:test";
import assert from "node:assert/strict";
import { quotedMessageId, sessionKey, storeSession } from "../src/core/reply-session.js";

test("reply sessions use the exact quoted WhatsApp menu id", () => {
  const context = { msg: { message: { extendedTextMessage: { contextInfo: { stanzaId: "menu-123" } } } } };
  assert.equal(quotedMessageId(context.msg), "menu-123");
  assert.equal(sessionKey(context, "chat:sender"), "chat:sender:menu-123");
});

test("different menus from the same sender keep independent sessions", () => {
  const sessions = new Map();
  storeSession(sessions, "chat:sender", { id: "stepsis-menu" }, { query: "stepsis" });
  storeSession(sessions, "chat:sender", { id: "stepmom-menu" }, { query: "stepmom" });
  assert.equal(sessionKey({ msg: { message: { extendedTextMessage: { contextInfo: { stanzaId: "stepsis-menu" } } } } }, "chat:sender"), "chat:sender:stepsis-menu");
  assert.equal(sessions.get("chat:sender:stepsis-menu").query, "stepsis");
  assert.equal(sessions.get("chat:sender:stepmom-menu").query, "stepmom");
});
