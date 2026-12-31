import test from "node:test";
import assert from "node:assert/strict";
import { RateLimiter } from "../src/core/rate-limiter.js";

test("enforces cooldown and allows again after expiry", () => {
  const limiter = new RateLimiter(1000);
  assert.equal(limiter.check("chat:user", 10000).allowed, true);
  assert.equal(limiter.check("chat:user", 10500).allowed, false);
  assert.equal(limiter.check("chat:user", 11000).allowed, true);
});
test("tracks users independently", () => {
  const limiter = new RateLimiter(1000);
  assert.equal(limiter.check("a", 10000).allowed, true);
  assert.equal(limiter.check("b", 10000).allowed, true);
});
