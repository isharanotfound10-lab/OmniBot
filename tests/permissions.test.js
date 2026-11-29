import test from "node:test";
import assert from "node:assert/strict";
import { isOwner } from "../src/core/permissions.js";

test("matches owner number independent of punctuation", () => {
  assert.equal(isOwner("94771234567@s.whatsapp.net", "94771234567"), true);
  assert.equal(isOwner("94770000000", "94771234567"), false);
  assert.equal(isOwner("94771234567", ""), false);
});
