interface RateLimitBucket {
  hits: number[];
  windowMs: number;
}

export class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, RateLimitBucket>();
  private lastSweepMs = 0;

  private pruneBucket(key: string, windowMs: number, nowMs: number): number[] {
    const cutoff = nowMs - windowMs;
    const bucket = this.buckets.get(key);
    if (!bucket) return [];
    const active = bucket.hits.filter((t) => t > cutoff);
    if (active.length > 0) {
      bucket.hits = active;
      bucket.windowMs = Math.max(bucket.windowMs, windowMs);
    } else {
      this.buckets.delete(key);
    }
    return active;
  }

  private trimMap(nowMs: number): void {
    if (this.buckets.size <= 2000) return;
    if (nowMs - this.lastSweepMs >= 10_000) {
      this.lastSweepMs = nowMs;
      for (const [k, bucket] of this.buckets.entries()) {
        const keyCutoff = nowMs - bucket.windowMs;
        if (bucket.hits.every((t) => t <= keyCutoff)) {
          this.buckets.delete(k);
        }
      }
    }
    while (this.buckets.size > 2000) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey === undefined) break;
      this.buckets.delete(oldestKey);
    }
  }

  isExceeded(
    key: string,
    maxHits: number,
    windowMs: number,
    nowMs: number,
  ): boolean {
    return this.pruneBucket(key, windowMs, nowMs).length >= maxHits;
  }

  record(key: string, windowMs: number, nowMs: number): void {
    const active = this.pruneBucket(key, windowMs, nowMs);
    active.push(nowMs);
    // Refresh insertion order for O(1) LRU eviction when bounded map fills
    this.buckets.delete(key);
    this.buckets.set(key, { hits: active, windowMs });
    this.trimMap(nowMs);
  }

  check(key: string, maxHits: number, windowMs: number, nowMs: number): boolean {
    const active = this.pruneBucket(key, windowMs, nowMs);
    if (active.length >= maxHits) {
      return false;
    }
    active.push(nowMs);
    this.buckets.delete(key);
    this.buckets.set(key, { hits: active, windowMs });
    this.trimMap(nowMs);
    return true;
  }
}
