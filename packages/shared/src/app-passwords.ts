import type { DatabaseSync, StatementSync } from "node:sqlite";

export const APP_PASSWORD_MIN_LENGTH = 12;
export const APP_PASSWORD_MAX_LENGTH = 72;

/** Same rules as `APP_PASSWORD_USER_PATTERN` and `APP_PASSWORD_PATTERN` in runtime-bridge.py. */
const USER_PATTERN = /^(?!import$)[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/;
const PASSWORD_PATTERN = /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/;
const MIN_DIFFERENT_CHARACTERS = 6;
const OFTEN_GUESSED = ["password", "passwort", "qwerty", "123456", "abcdef", "letmein"];

export function validateAppPasswordUser(user: string): string {
  const trimmed = user.trim();
  if (!USER_PATTERN.test(trimmed)) {
    throw new Error(
      "Invalid user name: use up to 64 letters, numbers, dots, hyphens or underscores, without spaces.",
    );
  }
  return trimmed;
}

/**
 * Nothing slows down guessing over the internet, so weak passwords are refused here.
 * The messages never repeat the password.
 */
export function validateAppPassword(password: string, context: { user: string; slug: string }): string {
  if (password.length < APP_PASSWORD_MIN_LENGTH) {
    throw new Error(`The password must have at least ${APP_PASSWORD_MIN_LENGTH} characters.`);
  }
  if (password.length > APP_PASSWORD_MAX_LENGTH) {
    throw new Error(`The password cannot have more than ${APP_PASSWORD_MAX_LENGTH} characters.`);
  }
  if (!PASSWORD_PATTERN.test(password)) {
    throw new Error(
      "The password must only use plain letters (without accents), numbers and symbols, and no space at the start or end.",
    );
  }
  const lower = password.toLowerCase();
  const tooEasy = [
    ...OFTEN_GUESSED,
    // A very short name is part of many good passwords by chance.
    ...[context.user, context.slug].map((name) => name.toLowerCase()).filter((name) => name.length > 3),
  ];
  if (
    new Set(password).size < MIN_DIFFERENT_CHARACTERS ||
    tooEasy.some((part) => lower.includes(part))
  ) {
    throw new Error(
      "This password must be harder to guess: do not use the name of the app or the user, common words such as “password”, or the same few characters again and again.",
    );
  }
  return password;
}

/**
 * Which apps ask visitors for a password. The password's hash is only on the host, with the
 * Runtime Bridge. A row can outlive its app on purpose: deleting and creating an app again
 * must not make it public.
 */
export class AppPasswordStore {
  private readonly stmts = new Map<string, StatementSync>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly onChange: () => void,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS app_passwords (
      slug TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      updated_at TEXT NOT NULL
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

  /** The user name visitors enter, or null when the app has no password. */
  getUser(slug: string): string | null {
    const row = this.stmt("SELECT username FROM app_passwords WHERE slug = ?").get(slug);
    return row ? String(row.username) : null;
  }

  /** `user` null means that the app has no password. */
  setUser(slug: string, user: string | null): void {
    if (user === null) {
      this.stmt("DELETE FROM app_passwords WHERE slug = ?").run(slug);
    } else {
      this.stmt(
        `INSERT INTO app_passwords (slug, username, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(slug) DO UPDATE SET username = excluded.username, updated_at = excluded.updated_at`,
      ).run(slug, user, new Date().toISOString());
    }
    this.onChange();
  }
}
