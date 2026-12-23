import {
  type RegistryStore,
  type RuntimeBridge,
  type RuntimeLogsSinceResult,
  scrubAppLogLines,
  validateLogCursor,
} from "@vpsagent/shared";
import { SlidingWindowRateLimiter } from "./rate-limiter.js";

/** One page that follows logs asks at most 30 times a minute. */
const MAX_FOLLOW_REQUESTS_PER_MIN = 120;
const MAX_FOLLOW_REQUESTS_AT_ONCE = 3;

const FOLLOW_PATH = /^\/api\/apps\/[^/?]+\/logs\?(?:[^#]*&)?since=/;

/** Whether this is a page asking again and again what is new in an app's log. */
export function isLogFollowPath(path: string): boolean {
  return FOLLOW_PATH.test(path);
}

export const TOO_MANY_LOG_READERS = {
  code: "logs_busy",
  error: "Live logs are open in many places, so new messages arrive more slowly.",
} as const;

/**
 * Lets live logs use only a small part of one server, so that many open pages never get in the
 * way of other actions. On the main server this also protects its connection to a managed one,
 * which carries 600 requests a minute, 8 at a time.
 */
export class LogFollowGate {
  private readonly limiter = new SlidingWindowRateLimiter();
  private readonly running = new Map<string, number>();

  /** Resolves to null when there are too many requests already. */
  async run<T>(server: string, task: () => Promise<T>): Promise<T | null> {
    const running = this.running.get(server) ?? 0;
    if (
      running >= MAX_FOLLOW_REQUESTS_AT_ONCE ||
      !this.limiter.check(server, MAX_FOLLOW_REQUESTS_PER_MIN, 60_000, Date.now())
    ) {
      return null;
    }
    this.running.set(server, running + 1);
    try {
      return await task();
    } finally {
      const left = (this.running.get(server) ?? 1) - 1;
      if (left > 0) this.running.set(server, left);
      else this.running.delete(server);
    }
  }
}

/** New log lines of an app since `since`, without its secret values. */
export async function readAppLogsSince(
  store: RegistryStore,
  bridge: RuntimeBridge,
  slug: string,
  tail: number,
  since: string,
): Promise<RuntimeLogsSinceResult> {
  const cursor = validateLogCursor(since);
  const result = bridge.getLogsSince
    ? await bridge.getLogsSince(slug, tail, cursor)
    : { slug, lines: await bridge.getLogs(slug, tail) };
  return {
    ...result,
    lines: scrubAppLogLines(result.lines, store.getAppSecretValuesForScrubbing(slug)),
  };
}
