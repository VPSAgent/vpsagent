import {
  type AppRecord,
  isAsleep,
  type RegistryStore,
  type RuntimeAppVisits,
  type RuntimeBridge,
  RuntimeBridgeError,
  SLEEP_AFTER_HOURS,
  whyAppCannotSleep,
} from "@vpsagent/shared";
import { routeApp } from "./app-access.js";
import type { NotificationService } from "./notifications.js";

/** The shortest nap is an hour away, so looking now and then is enough. */
const CHECK_MS = 5 * 60_000;
const MIN_CHECK_MS = 1_000;
/** Node's setInterval overflows values above 2^31 - 1 to 1 ms. */
const MAX_CHECK_MS = 2_147_483_647;
const HOUR_MS = 60 * 60_000;
/** No nap when a scheduled task would end it this soon. */
const TASK_SOON_MS = 15 * 60_000;
const READY_TIMEOUT_SECONDS = 60;
const LOCK_WAIT_MS = 60_000;
const LOCK_RETRY_MS = 250;
/** After a failed try, visitors do not start another one right away. */
const RETRY_AFTER_FAILURE_MS = 60_000;
const ALERT_AGAIN_MS = HOUR_MS;
/** A visit can arrive here just after the app woke. Then it only has to be sent on. */
const JUST_AWAKE_MS = 15_000;
/** Kept free on top of what the app used before its nap. */
const MEMORY_MARGIN_MB = 64;
const GUESSED_MEMORY_MB = 256;

export type WakeResult =
  | { state: "awake" }
  /** Running, broken, unknown or stopped by somebody: a visit must not change that. */
  | { state: "not_asleep" }
  | { state: "no_memory" | "failed"; reason: string };

/** Who wants the app awake. Only a visit counts as one; VPSAgent's own work does not. */
export type WakeCause = "visit" | "task" | "backup" | "command" | "owner";

export interface SleepingAppsOptions {
  store: RegistryStore;
  bridge: RuntimeBridge;
  notifier?: Pick<NotificationService, "sendMessage"> | undefined;
  /** Runs `work` while nothing else may change the app. Throws a 409 error when it is busy. */
  runExclusive: <T>(slug: string, work: () => Promise<T>) => Promise<T>;
  /** True during a change or a backup of the app. */
  isBusy: (slug: string) => boolean;
  now?: (() => number) | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  readinessPollIntervalMs?: number | undefined;
  /** How often to check whether idle apps can fall asleep (defaults to 5 minutes). */
  checkIntervalMs?: number | undefined;
}

/** Puts apps without visitors to sleep and wakes them again. */
export class SleepingApps {
  private readonly store: RegistryStore;
  private readonly bridge: RuntimeBridge;
  private readonly now: () => number;
  private readonly pause: (ms: number) => Promise<void>;
  private readonly checkIntervalMs: number;
  private readonly waking = new Map<string, Promise<WakeResult>>();
  private readonly awakeSince = new Map<string, number>();
  /** Until when the visits of an app are known. */
  private readonly visitsKnownUntil = new Map<string, number>();
  private readonly failures = new Map<string, { at: number; result: WakeResult }>();
  private readonly alertedAt = new Map<string, number>();
  /** Memory promised to apps that are waking at this moment, by app. */
  private readonly promisedMb = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  private isChecking = false;

  constructor(private readonly options: SleepingAppsOptions) {
    this.store = options.store;
    this.bridge = options.bridge;
    this.now = options.now ?? Date.now;
    this.pause = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    const validCheckMs = (value: number | undefined): number | null =>
      value !== undefined && Number.isFinite(value) && value >= MIN_CHECK_MS && value <= MAX_CHECK_MS
        ? Math.floor(value)
        : null;
    const envCheckMs = validCheckMs(Number(process.env.VPSAGENT_SLEEP_CHECK_INTERVAL_MS));
    this.checkIntervalMs = validCheckMs(options.checkIntervalMs) ?? envCheckMs ?? CHECK_MS;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.check(), this.checkIntervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Throws when the app cannot sleep, or not after this time. Changes nothing. */
  assertAllowed(app: AppRecord, afterHours: number | null): void {
    if (afterHours === null) return;
    if (!(SLEEP_AFTER_HOURS as readonly number[]).includes(afterHours)) {
      throw new RuntimeBridgeError(
        400,
        `An app can fall asleep after ${SLEEP_AFTER_HOURS.join(", ")} hours without visitors.`,
      );
    }
    const reason = whyAppCannotSleep(app);
    if (reason) throw new RuntimeBridgeError(400, reason);
    if (!this.bridge.getAppVisits) {
      throw new RuntimeBridgeError(
        501,
        "The host Runtime Bridge needs a one-time update before apps can sleep.",
      );
    }
  }

  /** `afterHours` null turns sleeping off, and wakes the app if it sleeps. */
  async setAfterHours(slug: string, afterHours: number | null): Promise<AppRecord> {
    const app = this.requireApp(slug);
    const before = app.sleep?.afterHours ?? null;
    if (afterHours === before) return app;
    this.assertAllowed(app, afterHours);
    if (afterHours === null && isAsleep(app)) {
      const woken = await this.wake(slug, "owner");
      if (woken.state === "no_memory" || woken.state === "failed") {
        throw new RuntimeBridgeError(409, `${woken.reason} Sleeping stays on until the app is awake.`);
      }
    }
    return this.options.runExclusive(slug, async () => {
      this.store.sleeping.setAfterHours(slug, afterHours, this.now());
      const current = this.requireApp(slug);
      // Another number of hours needs no new route, and so cuts no live connection.
      if ((before === null) !== (afterHours === null) && current.domain) {
        try {
          await routeApp(this.store, this.bridge, current);
        } catch (error) {
          this.store.sleeping.setAfterHours(slug, before, this.now());
          throw error;
        }
      }
      return this.requireApp(slug);
    });
  }

  /** Looks at every app that may sleep. Errors never end the rounds. */
  async check(): Promise<void> {
    if (this.isChecking) return;
    this.isChecking = true;
    try {
      const sleepy = this.store.listApps().filter((app) => app.sleep?.afterHours != null);
      for (const app of sleepy) {
        // Its address or kind changed during the nap, so no visit could wake it any more.
        if (isAsleep(app) && whyAppCannotSleep(app)) await this.wake(app.slug, "owner");
        if (isFallingAsleep(app) && !this.options.isBusy(app.slug)) {
          await this.options
            .runExclusive(app.slug, () => this.settleNap(app.slug))
            .catch((error) => console.error(`[vpsagent-api] Is ${app.slug} asleep?`, describe(error)));
        }
      }
      const awake = sleepy.filter((app) => app.status === "running" && !whyAppCannotSleep(app));
      if (awake.length === 0 || !this.bridge.getAppVisits) return;
      const askedAt = this.now();
      const visits = await this.bridge.getAppVisits(awake.map((app) => app.slug));
      for (const { slug } of awake) {
        const seen = visits[slug];
        if (!seen) continue;
        this.noteVisits(slug, seen, askedAt);
        if (!this.mayFallAsleep(slug)) continue;
        if (seen.wakesOnVisit) await this.fallAsleep(slug);
        else await this.repairRoute(slug);
      }
    } catch (error) {
      console.error("[vpsagent-api] Sleeping apps were not checked:", describe(error));
    } finally {
      this.isChecking = false;
    }
  }

  private noteVisits(slug: string, seen: RuntimeAppVisits[string], askedAt: number): void {
    const time = (seconds: number) => Math.min(this.now(), Math.round(seconds * 1000));
    if (seen.openRequests > 0) this.store.sleeping.noteVisit(slug, this.now());
    else if (seen.lastVisitAt !== null) this.store.sleeping.noteVisit(slug, time(seen.lastVisitAt));
    else if (seen.notesSince !== null && time(seen.notesSince) > (this.visitsKnownUntil.get(slug) ?? 0)) {
      // Many failed requests pushed older notes out, maybe with a visit among them.
      this.store.sleeping.noteActive(slug, time(seen.notesSince));
    }
    // Without a route that wakes the app, nobody writes visits down.
    if (seen.wakesOnVisit) this.visitsKnownUntil.set(slug, askedAt);
  }

  private mayFallAsleep(slug: string): boolean {
    const now = this.now();
    const row = this.store.sleeping.get(slug);
    return (
      row !== null &&
      row.afterHours !== null &&
      now - row.activeAt >= row.afterHours * HOUR_MS &&
      now - (this.awakeSince.get(slug) ?? 0) >= this.checkIntervalMs / 2 &&
      !this.waking.has(slug) &&
      !this.options.isBusy(slug) &&
      !this.store.tasks.keepsAppAwake(slug, now, now + TASK_SOON_MS)
    );
  }

  /** VPSAgent stopped between saving the choice and telling Caddy. No visit could wake the app. */
  private async repairRoute(slug: string): Promise<void> {
    try {
      await this.options.runExclusive(slug, async () => {
        await routeApp(this.store, this.bridge, this.requireApp(slug));
        // Nobody wrote down who came until now.
        this.store.sleeping.noteActive(slug, this.now());
      });
    } catch (error) {
      if (isBusyError(error)) return;
      console.error(`[vpsagent-api] App ${slug} stays awake, because no visit could wake it:`, describe(error));
    }
  }

  private async fallAsleep(slug: string): Promise<void> {
    const memoryMb = await this.memoryUsedBy(slug);
    try {
      await this.options.runExclusive(slug, async () => {
        const app = this.store.getApp(slug);
        if (app?.status !== "running" || whyAppCannotSleep(app)) return;
        // Once more, because somebody may have come since the round began.
        const askedAt = this.now();
        const seen = (await this.bridge.getAppVisits!([slug]))[slug];
        if (!seen?.wakesOnVisit) return;
        this.noteVisits(slug, seen, askedAt);
        // A task may have started since then too.
        if (this.store.tasks.keepsAppAwake(slug, this.now(), this.now() + TASK_SOON_MS)) return;
        const row = this.store.sleeping.get(slug);
        if (!row?.afterHours || this.now() - row.activeAt < row.afterHours * HOUR_MS) return;

        this.store.sleeping.markAsleep(slug, memoryMb, this.now());
        try {
          await this.bridge.lifecycle(slug, "stop");
        } catch (error) {
          await this.settleNap(slug).catch(() => {});
          throw error;
        }
        this.store.updateAppStatus(slug, "stopped");
        this.audit(slug, "app_fell_asleep", `"${slug}" had no visitors for ${hours(row.afterHours)} and fell asleep.`);
      });
    } catch (error) {
      if (isBusyError(error)) return;
      console.error(`[vpsagent-api] App ${slug} did not fall asleep:`, describe(error));
    }
  }

  /**
   * For a nap that was written down but not finished, because VPSAgent stopped halfway or the
   * stop ended with an error. Only Docker knows whether the app still runs. Until it answers,
   * the mark stays: without it, a stopped app would never wake again.
   */
  private async settleNap(slug: string): Promise<void> {
    const app = this.store.getApp(slug);
    if (!app || !isFallingAsleep(app)) return;
    const live = (await this.bridge.getStatuses([slug]))[slug];
    this.store.updateAppStatus(slug, live === "running" ? "running" : "stopped");
  }

  private async memoryUsedBy(slug: string): Promise<number | null> {
    const performance = await this.bridge.getHostPerformance?.().catch(() => null);
    const used = (performance?.dockerStatsAvailable ? performance.containers : [])
      .filter((container) => container.appSlug === slug)
      .reduce((sum, container) => sum + container.memoryUsedMb, 0);
    return used > 0 ? Math.ceil(used) : null;
  }

  /** Never throws. Many callers at once share one try. */
  wake(slug: string, cause: WakeCause): Promise<WakeResult> {
    const going = this.waking.get(slug);
    if (going) return going;
    const app = this.store.getApp(slug);
    // The nap is written down before the app is stopped. Somebody who comes in between waits
    // until it is stopped, and then wakes it.
    if (!app || !(isAsleep(app) || isFallingAsleep(app))) {
      const isJustAwake =
        app?.status === "running" &&
        this.now() - (this.awakeSince.get(slug) ?? 0) < JUST_AWAKE_MS;
      return Promise.resolve({ state: isJustAwake ? "awake" : "not_asleep" });
    }
    const failure = this.failures.get(slug);
    if (failure && cause !== "owner" && this.now() - failure.at < RETRY_AFTER_FAILURE_MS) {
      return Promise.resolve(failure.result);
    }
    const attempt = this.wakeNow(slug, cause)
      .catch((error): WakeResult => ({ state: "failed", reason: describe(error) }))
      .then((result) => {
        this.afterWake(slug, result);
        return result;
      })
      .finally(() => {
        this.waking.delete(slug);
        this.promisedMb.delete(slug);
      });
    this.waking.set(slug, attempt);
    return attempt;
  }

  private async wakeNow(slug: string, cause: WakeCause): Promise<WakeResult> {
    const giveUpAt = this.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        return await this.options.runExclusive(slug, () => this.startApp(slug, cause));
      } catch (error) {
        // Most often it is still falling asleep.
        if (!isBusyError(error) || this.now() >= giveUpAt) throw error;
        await this.pause(LOCK_RETRY_MS);
      }
    }
  }

  private async startApp(slug: string, cause: WakeCause): Promise<WakeResult> {
    // Whoever was putting it to sleep is done by now, or gone.
    await this.settleNap(slug);
    const app = this.store.getApp(slug);
    if (!app || !isAsleep(app)) return { state: app?.status === "running" ? "awake" : "not_asleep" };

    const missingMb = await this.missingMemory(app);
    if (missingMb > 0) {
      return {
        state: "no_memory",
        reason: `The server has too little free memory to wake "${slug}" (about ${missingMb} MB more is needed).`,
      };
    }
    await this.bridge.lifecycle(slug, "start");
    const readiness = await this.bridge.waitForReadiness(slug, {
      internalPort: app.internalPort,
      probeHttp: app.probeHttp,
      probePath: app.probePath,
      timeoutSeconds: READY_TIMEOUT_SECONDS,
      pollIntervalMs: this.options.readinessPollIntervalMs ?? 250,
    });
    if (!readiness.ready) {
      // Not asleep any more: from here on it is an app that has a problem.
      this.store.updateAppStatus(slug, "error");
      return {
        state: "failed",
        reason: readiness.reason ?? `"${slug}" was started but did not answer in time.`,
      };
    }
    this.store.updateAppStatus(slug, "running");
    if (cause === "visit") this.store.sleeping.noteWake(slug, this.now());
    if (cause === "visit" || cause === "command" || cause === "owner") {
      this.store.sleeping.noteActive(slug, this.now());
    }
    this.audit(slug, "app_woke_up", `"${slug}" woke up for ${CAUSES[cause]}.`);
    return { state: "awake" };
  }

  /** How many MB are missing. Zero when it fits or the server cannot say. */
  private async missingMemory(app: AppRecord): Promise<number> {
    const { metrics } = await this.bridge.getHostStats();
    if (typeof metrics.memoryAvailableMb !== "number") return 0;
    const needed =
      this.store.sleeping.get(app.slug)?.memoryMb ?? Math.min(app.memoryLimitMb, GUESSED_MEMORY_MB);
    const promised = [...this.promisedMb.values()].reduce((sum, mb) => sum + mb, 0);
    const missing = needed + MEMORY_MARGIN_MB + promised - metrics.memoryAvailableMb;
    if (missing <= 0) this.promisedMb.set(app.slug, needed);
    return Math.max(0, Math.ceil(missing));
  }

  private afterWake(slug: string, result: WakeResult): void {
    if (result.state === "awake") {
      this.awakeSince.set(slug, this.now());
      this.failures.delete(slug);
      this.alertedAt.delete(slug);
      return;
    }
    if (result.state === "not_asleep") return;
    this.failures.set(slug, { at: this.now(), result });
    if (this.now() - (this.alertedAt.get(slug) ?? -Infinity) < ALERT_AGAIN_MS) return;
    this.alertedAt.set(slug, this.now());
    this.audit(slug, "app_wake_failed", `"${slug}" could not wake up: ${result.reason}`);
    void this.options.notifier
      ?.sendMessage({
        kind: "app_down",
        title: `VPSAgent: "${slug}" could not wake up`,
        body:
          result.state === "no_memory"
            ? `${result.reason} Visitors see a message to come back later. Stop an app you do not need, or use a bigger server.`
            : `The app was asleep and somebody needed it, but it did not start. ${result.reason}`,
        slug,
        linkPath: `/#/apps/${slug}/security`,
      })
      .catch(() => {});
  }

  private requireApp(slug: string): AppRecord {
    const app = this.store.getApp(slug);
    if (!app) throw new RuntimeBridgeError(404, `App "${slug}" not found.`);
    return app;
  }

  private audit(slug: string, action: string, summary: string): void {
    this.store.recordAudit({
      actor: "system",
      action,
      targetSlug: slug,
      summary: summary.slice(0, 500),
      riskLevel: "low",
    });
  }
}

const CAUSES: Record<WakeCause, string> = {
  visit: "a visitor",
  task: "a scheduled task",
  backup: "a backup",
  command: "a command",
  owner: "a change of its settings",
};

/** Marked as asleep, but not known to be stopped yet. */
function isFallingAsleep(app: AppRecord): boolean {
  return app.status === "running" && Boolean(app.sleep?.asleepSince);
}

function hours(count: number): string {
  if (count % 24 === 0) return count === 24 ? "1 day" : `${count / 24} days`;
  return count === 1 ? "1 hour" : `${count} hours`;
}

function isBusyError(error: unknown): boolean {
  return error instanceof RuntimeBridgeError && error.name === "AppBusyError";
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
