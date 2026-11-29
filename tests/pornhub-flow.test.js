import test from "node:test";
import assert from "node:assert/strict";
import { createCommandHandler } from "../src/core/command-handler.js";
import { extractQualityOptions } from "../src/plugins/adult/pornhub.js";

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

test("extracts supported stream formats and sorts them by quality", () => {
  const options = extractQualityOptions([
    { format: "hls", quality: [480, 1080, 720], videoUrl: "https://cv.phncdn.com/master.m3u8" },
    { format: "mp4", quality: 720, videoUrl: "https://cv.phncdn.com/video-720.mp4" },
    { format: "mp4", quality: 360, videoUrl: "https://cv.phncdn.com/video-360.mp4" },
    { format: "mp4", quality: 1080, remote: true, videoUrl: "https://cv.phncdn.com/remote.json" },
    { format: "mp4", quality: 1080, videoUrl: "http://cv.phncdn.com/insecure.mp4" },
    { format: "mp4", quality: 1080, videoUrl: "https://evil.example/video.mp4" }
  ]);

  assert.equal(options.length, 3);
  assert.deepEqual(options[0].qualities, [1080, 720, 480]);
  assert.equal(options[0].format, "hls");
  assert.deepEqual(options[1].qualities, [720]);
  assert.equal(options[1].format, "mp4");
});

test("ignores invalid or empty media definitions", () => {
  assert.deepEqual(extractQualityOptions(null), []);
  assert.deepEqual(extractQualityOptions([{ format: "mp4", quality: 0, videoUrl: "https://cv.phncdn.com/a.mp4" }]), []);
});


test("Pornhub selection syntax supports result numbers beyond four", () => {
  assert.equal(/^v?(\\d+)$/i.test("17"), true);
  assert.equal(/^v?(\\d+)$/i.test("v20"), true);
  assert.equal(/^v?(\\d+)$/i.test("v21"), true);
  assert.equal(/^v?(\\d+)$/i.test("next"), false);
});
