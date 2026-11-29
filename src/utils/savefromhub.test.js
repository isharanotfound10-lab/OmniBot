import test from "node:test";
import assert from "node:assert/strict";
import { extractDownloadOptions } from "./savefromhub.js";

test("extracts and sorts the available MP4 qualities", () => {
  const options = extractDownloadOptions({
    url: [
      { quality: "240p", url: "https://ph.sf-converter.com/get?payload=a" },
      { quality: "720p", url: "https://ph.sf-converter.com/get?payload=b" },
      { quality: "480p", url: "https://ph.sf-converter.com/get?payload=c" }
    ]
  });
  assert.deepEqual(options.map(option => option.height), [720, 480, 240]);
});

test("supports numeric and string height fields", () => {
  const options = extractDownloadOptions({
    url: [
      { height: 480, url: "https://ph.sf-converter.com/get?payload=a" },
      { height: "720p", url: "https://ph.sf-converter.com/get?payload=b" }
    ]
  });
  assert.deepEqual(options.map(option => option.height), [720, 480]);
});

test("ignores non-HTTPS or unexpected download hosts", () => {
  const options = extractDownloadOptions({
    url: [
      { quality: "720p", url: "http://ph.sf-converter.com/get?payload=a" },
      { quality: "480p", url: "https://example.com/video.mp4" },
      { quality: "240p", url: "https://ph.sf-converter.com/get?payload=c" }
    ]
  });
  assert.deepEqual(options.map(option => option.height), [240]);
});

test("returns an empty list for malformed conversion payloads", () => {
  assert.deepEqual(extractDownloadOptions({ url: "not-an-array" }), []);
  assert.deepEqual(extractDownloadOptions(null), []);
});
