import type { DatabaseSync, StatementSync } from "node:sqlite";

/** Prepares a statement once and hands out the same one afterwards. */
export interface StatementCache {
  (sql: string): StatementSync;
  clear(): void;
}

export function createStatementCache(db: DatabaseSync): StatementCache {
  const statements = new Map<string, StatementSync>();
  const get = (sql: string): StatementSync => {
    let cached = statements.get(sql);
    if (!cached) {
      cached = db.prepare(sql);
      statements.set(sql, cached);
    }
    return cached;
  };
  return Object.assign(get, { clear: () => statements.clear() });
}

/** Runs `fn` with the write lock held: commits when it returns, undoes everything when it throws. */
export function runInImmediateTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE;");
  try {
    const result = fn();
    db.exec("COMMIT;");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // SQLite may have rolled back by itself; the first error is the one that matters.
    }
    throw err;
  }
}

/** Adds a column to an existing table, unless it is already there. Only for trusted names. */
export function ensureColumn(
  db: DatabaseSync,
  table: string,
  column: string,
  definition: string,
): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some((existing) => existing.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
  }
}
