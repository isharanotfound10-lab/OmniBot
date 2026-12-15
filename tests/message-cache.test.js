import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MessageCache, parseClipboard } from "../src/core/message-cache.js";

test("parses multiple WhatsApp copied message lines", () => {
  const result = parseClipboard(
    "[12/15, 20:04] ProGooner: Rule34Video · Amelialtie · 480p · Part 1/6\n" +
    "[12/15, 20:05] ProGooner: Rule34Video · Amelialtie · 480p · Part 2/6"
  );
  assert.equal(result.messages.length, 2);
  assert.equal(result.messages[0].sender, "ProGooner");
  assert.equal(result.messages[0].body, "Rule34Video · Amelialtie · 480p · Part 1/6");
  assert.equal(result.messages[1].minute, 5);
});

test("accepts timestamps with year and AM/PM", () => {
  const result = parseClipboard("[12/15/2026, 8:04 PM] Alex: hello");
  assert.equal(result.messages[0].year, 2026);
  assert.equal(result.messages[0].hour, 20);
});

test("rejects a mixed or unrecognized clipboard instead of guessing", () => {
  const result = parseClipboard("[12/15, 20:04] Alex: hello\nthis line has no sender or timestamp");
  assert.match(result.error, /couldn't read every line/i);
});

test("rejects empty clipboard text", () => {
  const result = parseClipboard("");
  assert.match(result.error, /paste the copied message lines/i);
});

test("matches and restores original messages from the persistent cache", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "omnibot-message-cache-"));
  try {
    const cache = new MessageCache(directory);
    const timestamp = Math.floor(Date.parse("2026-12-15T14:34:00Z") / 1000);
    await cache.add([{
      key: { remoteJid: "12345-678@g.us", participant: "94770000000@s.whatsapp.net", id: "message-1", fromMe: false },
      pushName: "ProGooner",
      messageTimestamp: timestamp,
      message: { conversation: "hello from the group" }
    }]);

    const restoredCache = new MessageCache(directory);
    const result = await restoredCache.find(
      "12345-678@g.us",
      "[12/15, 20:04] ProGooner: hello from the group"
    );
    assert.equal(result.messages.length, 1);
    assert.equal(result.messages[0].key.id, "message-1");
    assert.equal(result.messages[0].message.conversation, "hello from the group");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test("matches a single plain copied message without timestamp or sender", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "omnibot-message-cache-"));
  try {
    const cache = new MessageCache(directory);
    await cache.add([{
      key: { remoteJid: "12345-678@g.us", participant: "94770000000@s.whatsapp.net", id: "plain-1", fromMe: false },
      pushName: "Alex",
      messageTimestamp: Math.floor(Date.now() / 1000),
      message: { conversation: "copied plain text" }
    }]);
    const result = await cache.find("12345-678@g.us", "copied plain text");
    assert.equal(result.messages.length, 1);
    assert.equal(result.messages[0].key.id, "plain-1");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("matches multiple plain copied messages in clipboard order", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "omnibot-message-cache-"));
  try {
    const cache = new MessageCache(directory);
    const timestamp = Math.floor(Date.now() / 1000);
    await cache.add(["first", "second"].map((body, index) => ({
      key: { remoteJid: "12345-678@g.us", participant: "94770000000@s.whatsapp.net", id: `plain-${index}`, fromMe: false },
      pushName: "Alex",
      messageTimestamp: timestamp + index,
      message: { conversation: body }
    })));
    const result = await cache.find("12345-678@g.us", "first\\nsecond");
    assert.deepEqual(result.messages.map(message => message.key.id), ["plain-0", "plain-1"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
\ntest("refuses ambiguous duplicate matches before forwarding", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "omnibot-message-cache-"));
  try {
    const cache = new MessageCache(directory);
    const timestamp = Math.floor(Date.parse("2026-12-15T14:34:00Z") / 1000);
    await cache.add(["one", "two"].map(id => ({
      key: { remoteJid: "12345-678@g.us", participant: "94770000000@s.whatsapp.net", id, fromMe: false },
      pushName: "ProGooner",
      messageTimestamp: timestamp,
      message: { conversation: "same text" }
    })));
    const result = await cache.find("12345-678@g.us", "[12/15, 20:04] ProGooner: same text");
    assert.match(result.error, /matches 2 messages/i);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
