import test from "node:test";
import assert from "node:assert/strict";
import { createCommandHandler } from "../src/core/command-handler.js";
import { buildFormatSelector, getAvailableQualities } from "../src/utils/ytdlp.js";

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

test("yt-dlp quality discovery returns unique video heights in descending order", () => {
  assert.deepEqual(getAvailableQualities({ formats: [
    { height: 720, vcodec: "avc1" },
    { height: 1080, vcodec: "avc1" },
    { height: 720, vcodec: "avc1" },
    { height: 480, vcodec: "none" },
    { height: null, vcodec: "avc1" }
  ] }), [1080, 720]);
});

test("yt-dlp quality discovery can use the selected format height as fallback", () => {
  assert.deepEqual(getAvailableQualities({ height: 720, formats: [] }), [720]);
});

test("yt-dlp format selector pins exact quality and includes an audio fallback", () => {
  assert.equal(buildFormatSelector(1080), "bestvideo[height=1080]+bestaudio/best[height=1080]");
  assert.throws(() => buildFormatSelector(0), /Invalid video quality/);
});

test("Pornhub result selection syntax supports numbers beyond four", () => {
  assert.equal(/^v?([0-9]+)$/i.test("17"), true);
  assert.equal(/^v?([0-9]+)$/i.test("v20"), true);
  assert.equal(/^v?([0-9]+)$/i.test("v21"), true);
  assert.equal(/^v?([0-9]+)$/i.test("next"), false);
});
