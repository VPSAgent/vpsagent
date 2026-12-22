export class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();
  private lastSweepMs = 0;

  isExceeded(
    key: string,
    maxHits: number,
    windowMs: number,
    nowMs: number,
  ): boolean {
    const cutoff = nowMs - windowMs;
    const prev = this.hits.get(key);
    if (!prev) return false;
    const active = prev.filter((t) => t > cutoff);
    if (active.length > 0) {
      this.hits.set(key, active);
    } else {
      this.hits.delete(key);
    }
    return active.length >= maxHits;
  }

  record(key: string, windowMs: number, nowMs: number): void {
    const cutoff = nowMs - windowMs;
    const prev = this.hits.get(key);
    const active = prev ? prev.filter((t) => t > cutoff) : [];
    active.push(nowMs);
    // Refresh insertion order for O(1) LRU eviction when bounded map fills
    this.hits.delete(key);
    this.hits.set(key, active);

    if (this.hits.size > 2000) {
      if (nowMs - this.lastSweepMs >= 10_000) {
        this.lastSweepMs = nowMs;
        for (const [k, list] of this.hits.entries()) {
          if (list.every((t) => t <= cutoff)) this.hits.delete(k);
        }
      }
      while (this.hits.size > 2000) {
        const oldestKey = this.hits.keys().next().value;
        if (oldestKey === undefined) break;
        this.hits.delete(oldestKey);
      }
    }
  }

  check(key: string, maxHits: number, windowMs: number, nowMs: number): boolean {
    if (this.isExceeded(key, maxHits, windowMs, nowMs)) {
      return false;
    }
    this.record(key, windowMs, nowMs);
    return true;
  }
}
