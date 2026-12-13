import type { DatabaseSync, StatementSync } from "node:sqlite";

const MAX_ATTEMPTS = 3;
const WINDOW_MS = 60 * 60_000;
const COOLDOWN_MS = 5 * 60_000;

const eligibleApp = `SELECT slug FROM apps
  WHERE status IN ('running', 'error') AND NOT EXISTS (
    SELECT 1 FROM deployments WHERE deployments.slug = apps.slug
      AND status NOT IN ('succeeded', 'failed')
  )`;

export class SelfHealingStore {
  private readonly stmts = new Map<string, StatementSync>();

  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS app_self_healing (
      slug TEXT PRIMARY KEY REFERENCES apps(slug) ON DELETE CASCADE,
      enabled INTEGER NOT NULL DEFAULT 0,
      attempts TEXT NOT NULL DEFAULT '[]'
    )`);
  }

  private stmt(sql: string): StatementSync {
    let cached = this.stmts.get(sql);
    if (!cached) {
      cached = this.db.prepare(sql);
      this.stmts.set(sql, cached);
    }
    return cached;
  }

  setEnabled(slug: string, enabled: boolean) {
    this.stmt(
      `INSERT INTO app_self_healing (slug, enabled) VALUES (?, ?)
       ON CONFLICT(slug) DO UPDATE SET enabled = excluded.enabled`,
    ).run(slug, Number(enabled));
    return this.get(slug);
  }

  candidates(): Set<string> {
    const rows = this.stmt(
      `SELECT slug FROM app_self_healing WHERE enabled = 1 AND slug IN (${eligibleApp})`,
    ).all();
    return new Set(rows.map((row) => String(row.slug)));
  }

  private read(slug: string, now: number) {
    const row = this.stmt(
      "SELECT enabled, attempts FROM app_self_healing WHERE slug = ?",
    ).get(slug);
    const original = String(row?.attempts ?? "[]");
    const history: number[] = JSON.parse(original);
    const recent = history.filter((time) => time > now - WINDOW_MS);
    const last = history.at(-1);
    const next = Math.max(
      last === undefined ? 0 : last + COOLDOWN_MS,
      recent.length >= MAX_ATTEMPTS ? recent[0]! + WINDOW_MS : 0,
    );
    const status = {
      enabled: row?.enabled === 1,
      attempts: recent.length,
      maxAttempts: MAX_ATTEMPTS,
      cooldownMinutes: COOLDOWN_MS / 60_000,
      windowMinutes: WINDOW_MS / 60_000,
      lastAttemptAt: last === undefined ? null : new Date(last).toISOString(),
      nextAttemptAt: next > now ? new Date(next).toISOString() : null,
    };
    return { status, original, recent };
  }

  get(slug: string) {
    return this.read(slug, Date.now()).status;
  }

  reserve(slug: string) {
    const now = Date.now();
    const { status, original, recent } = this.read(slug, now);
    if (!status.enabled || status.nextAttemptAt) return null;
    const result = this.stmt(
      `UPDATE app_self_healing SET attempts = ?
       WHERE slug = ? AND enabled = 1 AND attempts = ? AND slug IN (${eligibleApp})`,
    ).run(JSON.stringify([...recent, now]), slug, original);
    return result.changes === 1 ? this.get(slug) : null;
  }
}
