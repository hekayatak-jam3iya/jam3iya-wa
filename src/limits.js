export class RateLimiter {
  constructor({ perHour = 30, perDay = 120, minGapMs = 8000 } = {}) {
    this.perHour = perHour;
    this.perDay = perDay;
    this.minGapMs = minGapMs;
    this.hits = [];
  }

  prune(now = Date.now()) {
    const cutoff = now - 24 * 3600_000;
    this.hits = this.hits.filter((t) => t > cutoff);
  }

  check(now = Date.now()) {
    this.prune(now);
    const hourAgo = now - 3600_000;
    const last = this.hits[this.hits.length - 1];
    if (last && now - last < this.minGapMs) {
      return {
        ok: false,
        reason: 'too_soon',
        retryAfterSeconds: Math.ceil((this.minGapMs - (now - last)) / 1000),
      };
    }
    const hourCount = this.hits.filter((t) => t > hourAgo).length;
    if (hourCount >= this.perHour) {
      const oldestInWindow = this.hits.filter((t) => t > hourAgo)[0];
      return {
        ok: false,
        reason: 'hour_limit',
        retryAfterSeconds: Math.max(1, Math.ceil((oldestInWindow + 3600_000 - now) / 1000)),
      };
    }
    if (this.hits.length >= this.perDay) {
      return {
        ok: false,
        reason: 'day_limit',
        retryAfterSeconds: Math.max(1, Math.ceil((this.hits[0] + 24 * 3600_000 - now) / 1000)),
      };
    }
    return { ok: true };
  }

  take(now = Date.now()) {
    const verdict = this.check(now);
    if (!verdict.ok) return verdict;
    this.hits.push(now);
    return { ok: true, stamp: now };
  }

  refund(stamp) {
    const i = this.hits.indexOf(stamp);
    if (i >= 0) this.hits.splice(i, 1);
  }
}
