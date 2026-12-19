import test from "node:test";
import assert from "node:assert/strict";
import { parseCommand, createCommandHandler } from "../src/core/command-handler.js";

test("parses dot commands and arguments", () => {
  assert.deepEqual(parseCommand(".mega https://example.com/a.zip", "."), {
    name: "mega", args: ["https://example.com/a.zip"]
  });
});
test("supports aliases through the command registry", async () => {
  let called = false;
  const handler = createCommandHandler({
    prefix: ".", logger: { error() {} },
    plugins: [{ name: "ping", aliases: ["p"], async execute() { called = true; } }]
  });
  assert.equal(await handler({ text: ".p", reply: async () => {} }), true);
  assert.equal(called, true);
});
test("ignores normal messages and empty commands", () => {
  assert.equal(parseCommand("hello", "."), null);
  assert.equal(parseCommand(".", "."), null);
});
