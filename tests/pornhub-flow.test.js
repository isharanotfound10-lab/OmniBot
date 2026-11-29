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

import { extractSearchResults, parseFlashvars } from "../src/plugins/adult/pornhub.js";

test("Pornhub search keeps only titles relevant to the requested terms", () => {
  const html = `
    <li class="videoblock">
      <a href="/view_video.php?viewkey=abcde1" title="Step Sister Helps With Homework">
        <img src="https://img.phncdn.com/one.jpg">
      </a>
    </li>
    <li class="videoblock">
      <a href="/view_video.php?viewkey=abcde2" title="Unrelated Beach Compilation">
        <img src="https://img.phncdn.com/two.jpg">
      </a>
    </li>`;
  const results = extractSearchResults(html, "step sis");
  assert.equal(results.length, 1);
  assert.match(results[0].title, /Step Sister/i);
  assert.match(results[0].url, /viewkey=abcde1/);
});

test("Pornhub flashvars parser handles nested player metadata", () => {
  const html = `<script>var flashvars_123 = {"video_title":"Example","mediaDefinitions":[{"format":"mp4","quality":"720","videoUrl":"https://cdn.phncdn.com/video.mp4"}],"nested":{"enabled":true}};</script>`;
  const parsed = parseFlashvars(html);
  assert.equal(parsed.video_title, "Example");
  assert.equal(parsed.mediaDefinitions[0].quality, "720");
  assert.equal(parsed.nested.enabled, true);
});
