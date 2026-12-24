/** Everything the poller needs from the browser, so it can be tested without one. */
export interface PollerEnv {
  now: () => number;
  setTimer: (task: () => void, delayMs: number) => unknown;
  clearTimer: (handle: unknown) => void;
  isHidden: () => boolean;
  /** Calls back when the tab is shown again. Returns a function that stops listening. */
  onVisible: (callback: () => void) => () => void;
}

export const browserEnv: PollerEnv = {
  now: () => Date.now(),
  setTimer: (task, delayMs) => window.setTimeout(task, delayMs),
  clearTimer: (handle) => window.clearTimeout(handle as number),
  isHidden: () => document.hidden,
  onVisible: (callback) => {
    const listener = () => {
      if (!document.hidden) callback();
    };
    document.addEventListener("visibilitychange", listener);
    return () => document.removeEventListener("visibilitychange", listener);
  },
};

const MAX_DELAY_MS = 120_000;

/** Waits twice as long after every failure in a row. */
export function pollDelay(
  intervalMs: number,
  failures: number,
  maxDelayMs = MAX_DELAY_MS,
): number {
  return Math.min(intervalMs * 2 ** Math.min(failures, 10), Math.max(maxDelayMs, intervalMs));
}

/** Uses the old objects wherever nothing changed, so lists do not redraw. */
export function reuseUnchanged<T>(previous: unknown, next: T): T {
  if (Object.is(previous, next)) return next;
  if (typeof previous !== "object" || typeof next !== "object" || !previous || !next) {
    return next;
  }
  if (Array.isArray(previous) !== Array.isArray(next)) return next;
  const old = previous as Record<string, unknown>;
  const source = next as Record<string, unknown>;
  const keys = Object.keys(source);
  let same = keys.length === Object.keys(old).length;
  const merged: Record<string, unknown> | unknown[] = Array.isArray(next) ? [] : {};
  for (const key of keys) {
    const value = reuseUnchanged(old[key], source[key]);
    (merged as Record<string, unknown>)[key] = value;
    if (!Object.is(value, old[key]) || !(key in old)) same = false;
  }
  return (same ? previous : merged) as T;
}

export interface PollState<T> {
  data: T | null;
  /** Set while the last attempt failed. The older data stays. */
  error: string | null;
  /**
   * Set during the first load, and while somebody asked for a newer answer. Not set while the
   * timer looks for news, so a page is only drawn again when there is some.
   */
  loading: boolean;
}

interface PollerOptions<T> {
  load: () => Promise<T>;
  /** Null loads once and then only when asked. */
  intervalMs: number | null | ((data: T | null) => number | null);
  describeError: (err: unknown) => string;
  /** Longest wait after failures. */
  maxDelayMs?: number;
  env?: PollerEnv;
}

/**
 * One shared loader for one resource. Any number of pages can use it at once: there is
 * one timer, one running request, no polling in a hidden tab, and longer waits while
 * the answer keeps failing.
 */
export class Poller<T> {
  private state: PollState<T> = { data: null, error: null, loading: false };
  private readonly listeners = new Set<() => void>();
  private readonly env: PollerEnv;
  private users = 0;
  private timer: unknown = null;
  private stopListening: (() => void) | null = null;
  private failures = 0;
  private finishedAt: number | null = null;
  private attempt = 0;
  private running: Promise<void> | null = null;

  private readonly options: PollerOptions<T>;

  constructor(options: PollerOptions<T>) {
    this.options = options;
    this.env = options.env ?? browserEnv;
  }

  readonly getState = (): PollState<T> => this.state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Keeps the data up to date until the returned function is called. */
  activate(): () => void {
    this.users += 1;
    if (this.users === 1) {
      this.stopListening = this.env.onVisible(() => this.continue());
      this.continue();
    }
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.users -= 1;
      if (this.users > 0) return;
      this.clearTimer();
      this.stopListening?.();
      this.stopListening = null;
    };
  }

  /** Loads now. A slower, older answer can no longer replace this one. */
  readonly refresh = (): Promise<void> => this.run(true);

  private run(showLoading: boolean): Promise<void> {
    const attempt = ++this.attempt;
    this.clearTimer();
    if (showLoading || this.state.data === null) this.set({ loading: true });
    // Everything an answer changes is shown in one step.
    const finish = (change: Partial<PollState<T>>) => {
      this.running = null;
      this.finishedAt = this.env.now();
      this.set({ ...change, loading: false });
      this.schedule();
    };
    const run = this.options.load().then(
      (data) => {
        if (attempt !== this.attempt) return;
        this.failures = 0;
        finish({ data: reuseUnchanged(this.state.data, data), error: null });
      },
      (err: unknown) => {
        if (attempt !== this.attempt) return;
        this.failures += 1;
        finish({ error: this.options.describeError(err) });
      },
    );
    this.running = run;
    return run;
  }

  /** Loads unless an answer is on its way or still new. */
  readonly refreshIfOlderThan = (ageMs: number): Promise<void> => {
    if (this.running) return this.running;
    if (this.finishedAt !== null && this.env.now() - this.finishedAt < ageMs) {
      return Promise.resolve();
    }
    return this.refresh();
  };

  /** Shows a change at once. An answer that is still on its way is ignored. */
  readonly update = (change: (data: T) => T): void => {
    if (!this.state.data) return;
    this.set({ data: change(this.state.data) });
    if (this.running) void this.refresh();
  };

  private interval(): number | null {
    const { intervalMs } = this.options;
    return typeof intervalMs === "function" ? intervalMs(this.state.data) : intervalMs;
  }

  private continue(): void {
    if (this.running) return;
    if (this.finishedAt === null) {
      void this.run(false);
      return;
    }
    this.schedule();
  }

  private schedule(): void {
    this.clearTimer();
    const interval = this.interval();
    if (this.users === 0 || this.running || interval === null) return;
    const age = this.env.now() - (this.finishedAt ?? 0);
    const wait = Math.max(0, pollDelay(interval, this.failures, this.options.maxDelayMs) - age);
    this.timer = this.env.setTimer(() => {
      this.timer = null;
      // Hidden: wait until the tab is shown, then `continue` loads right away.
      if (!this.env.isHidden()) void this.run(false);
    }, wait);
  }

  private clearTimer(): void {
    if (this.timer !== null) this.env.clearTimer(this.timer);
    this.timer = null;
  }

  private set(change: Partial<PollState<T>>): void {
    const next = { ...this.state, ...change };
    if (
      Object.is(next.data, this.state.data) &&
      next.error === this.state.error &&
      next.loading === this.state.loading
    ) {
      return;
    }
    this.state = next;
    for (const listener of [...this.listeners]) listener();
  }
}
