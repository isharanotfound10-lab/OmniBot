import test from "node:test";
import assert from "node:assert/strict";
import { createCommandHandler } from "../src/core/command-handler.js";

test("routes plain-text replies to stateful plugins", async () => {
  let received = "";
  const handler = createCommandHandler({
    prefix: ".", logger: { error() {} },
    plugins: [{ name: "ph", async execute() {}, async handleMessage({ text }) { received = text; return text === "2"; } }]
  });
  assert.equal(await handler({ text: "2", reply: async () => {} }), true);
  assert.equal(received, "2");
});

test("does not consume plain text when no stateful plugin handles it", async () => {
  const handler = createCommandHandler({ prefix: ".", logger: { error() {} }, plugins: [] });
  assert.equal(await handler({ text: "hello", reply: async () => {} }), false);
});
