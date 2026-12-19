export class RateLimiter {
  constructor(cooldownMs = 1500) { this.cooldownMs = cooldownMs; this.lastUse = new Map(); }
  check(key, now = Date.now()) {
    const previous = this.lastUse.get(key) ?? 0;
    const remaining = this.cooldownMs - (now - previous);
    if (remaining > 0) return { allowed: false, retryAfterMs: remaining };
    this.lastUse.set(key, now);
    return { allowed: true, retryAfterMs: 0 };
  }
  prune(maxAgeMs = 60 * 60 * 1000, now = Date.now()) {
    for (const [key, timestamp] of this.lastUse) if (now - timestamp > maxAgeMs) this.lastUse.delete(key);
  }
}
