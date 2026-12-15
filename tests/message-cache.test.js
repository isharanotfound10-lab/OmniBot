import test from "node:test";
import assert from "node:assert/strict";
import { parseClipboard } from "../src/core/message-cache.js";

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
