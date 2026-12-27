import type { DatabaseSync } from "node:sqlite";
import { createStatementCache, type StatementCache } from "./sqlite-helpers.js";
import type { AppRecord, AppSleep } from "./types.js";

/** Hours without visitors before an app falls asleep. The owner picks one of these. */
export const SLEEP_AFTER_HOURS = [1, 6, 24, 72, 168] as const;
export const DEFAULT_SLEEP_AFTER_HOURS = 6;

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const MAX_KEPT_WAKES = 200;

/** Why this app cannot sleep, in plain words, or null when it can. */
export function whyAppCannotSleep(
  app: Pick<AppRecord, "domain" | "previewOfSlug" | "runtimeOptions">,
): string | null {
  const { template } = app.runtimeOptions;
  if (template === "t3-code") {
    return "T3 Code keeps working for you when nobody visits it, so it cannot sleep.";
  }
  if (template === "uptime-kuma") {
    return "Uptime Kuma has to keep watching your websites, so it cannot sleep.";
  }
  if (app.previewOfSlug) return "Preview links are temporary and cannot sleep.";
  if (!app.domain) {
    return "This app has no web address, so no visit could wake it. Give it an address first.";
  }
  return null;
}

/** Stopped by VPSAgent for lack of visitors, not by a person. Only such an app wakes on a visit. */
export function isAsleep(app: Pick<AppRecord, "status" | "sleep">): boolean {
  return app.status === "stopped" && Boolean(app.sleep?.asleepSince);
}

export interface SleepRow {
  slug: string;
  afterHours: number | null;
  asleepSince: number | null;
  /** The newest visit, or the moment the app was last started on purpose. */
  activeAt: number;
  /** Memory the app used just before it fell asleep. */
  memoryMb: number | null;
}

const time = (value: unknown): number | null => (value === null ? null : Number(value));
const iso = (value: number | null): string | null =>
  value === null ? null : new Date(value).toISOString();

/**
 * Which apps may sleep and which do. The mark is set before the app is stopped, so a crash in
 * between never makes a sleeping app look like one that somebody stopped.
 */
export class SleepingAppStore {
  private readonly stmt: StatementCache;

  constructor(
    db: DatabaseSync,
    private readonly onChange: () => void,
  ) {
    this.stmt = createStatementCache(db);
    db.exec(`CREATE TABLE IF NOT EXISTS app_sleep (
      slug TEXT PRIMARY KEY REFERENCES apps(slug) ON DELETE CASCADE,
      after_hours INTEGER,
      asleep_since INTEGER,
      active_at INTEGER NOT NULL,
      last_visit_at INTEGER,
      memory_mb INTEGER,
      wakes_json TEXT NOT NULL DEFAULT '[]'
    )`);
  }

  get(slug: string): SleepRow | null {
    const row = this.stmt("SELECT * FROM app_sleep WHERE slug = ?").get(slug);
    return row
      ? {
          slug,
          afterHours: time(row.after_hours),
          asleepSince: time(row.asleep_since),
          activeAt: Number(row.active_at),
          memoryMb: time(row.memory_mb),
        }
      : null;
  }

  /** What the dashboard and AI tools see. */
  view(
    slug: string,
    app: Parameters<typeof whyAppCannotSleep>[0],
    now = Date.now(),
  ): AppSleep {
    const row = this.stmt("SELECT * FROM app_sleep WHERE slug = ?").get(slug);
    const wakes: number[] = row ? JSON.parse(String(row.wakes_json)) : [];
    return {
      afterHours: row ? time(row.after_hours) : null,
      asleepSince: row ? iso(time(row.asleep_since)) : null,
      lastVisitAt: row ? iso(time(row.last_visit_at)) : null,
      wakesLastDay: wakes.filter((at) => at > now - DAY_MS).length,
      cannotSleepBecause: whyAppCannotSleep(app),
    };
  }

  setAfterHours(slug: string, afterHours: number | null, now = Date.now()): void {
    this.stmt(
      `INSERT INTO app_sleep (slug, after_hours, active_at) VALUES (?, ?, ?)
       ON CONFLICT(slug) DO UPDATE SET after_hours = excluded.after_hours, active_at = excluded.active_at`,
    ).run(slug, afterHours, now);
    this.onChange();
  }

  /** Somebody used or started the app: its time without visitors begins again. */
  noteActive(slug: string, now = Date.now()): void {
    this.stmt("UPDATE app_sleep SET active_at = MAX(active_at, ?) WHERE slug = ?").run(now, slug);
  }

  noteVisit(slug: string, at: number): void {
    const { changes } = this.stmt(
      `UPDATE app_sleep SET last_visit_at = ?1, active_at = MAX(active_at, ?1)
       WHERE slug = ?2 AND COALESCE(last_visit_at, 0) < ?1`,
    ).run(at, slug);
    if (changes) this.onChange();
  }

  /** Counts a wake-up that a visitor caused. */
  noteWake(slug: string, now = Date.now()): void {
    const row = this.stmt("SELECT wakes_json FROM app_sleep WHERE slug = ?").get(slug);
    if (!row) return;
    const wakes = (JSON.parse(String(row.wakes_json)) as number[]).filter((at) => at > now - DAY_MS);
    this.stmt("UPDATE app_sleep SET wakes_json = ? WHERE slug = ?").run(
      JSON.stringify([...wakes, now].slice(-MAX_KEPT_WAKES)),
      slug,
    );
  }

  markAsleep(slug: string, memoryMb: number | null, now = Date.now()): void {
    this.stmt(
      "UPDATE app_sleep SET asleep_since = ?, memory_mb = COALESCE(?, memory_mb) WHERE slug = ?",
    ).run(now, memoryMb, slug);
  }

  clearAsleep(slug: string): void {
    this.stmt("UPDATE app_sleep SET asleep_since = NULL WHERE slug = ? AND asleep_since IS NOT NULL").run(slug);
  }
}
