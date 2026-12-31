import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { RegistryStore } from "./store.js";
import {
  LATEST_SCHEMA_VERSION,
  SCHEMA_MIGRATIONS,
  runSchemaMigrations,
  type SchemaMigration,
  type SchemaMigrationContext,
} from "./store-migrations.js";

function makeTempDb(): { dir: string; dbPath: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-migrations-"));
  return {
    dir,
    dbPath: path.join(dir, "registry.db"),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function listBackups(dir: string): string[] {
  return fs
    .readdirSync(dir)
    .filter((name) => name.includes(".pre-migrate-") && name.endsWith(".bak"))
    .sort();
}

describe("Numbered schema migrations and pre-upgrade safety backups", () => {
  it("records all numbered migrations on a fresh database without creating a backup", () => {
    const tmp = makeTempDb();
    try {
      const store = new RegistryStore(tmp.dbPath);
      expect(store.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);
      expect(store.listSchemaMigrations().map((m) => m.version)).toEqual(
        SCHEMA_MIGRATIONS.map((m) => m.version),
      );
      expect(listBackups(tmp.dir)).toEqual([]);
      store.close();

      // Reopening an up-to-date database creates no new backup and keeps the same version.
      const reopened = new RegistryStore(tmp.dbPath);
      expect(reopened.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);
      expect(listBackups(tmp.dir)).toEqual([]);
      reopened.close();
    } finally {
      tmp.cleanup();
    }
  });

  it("backs up an existing pre-versioned database before recording migrations", () => {
    const tmp = makeTempDb();
    try {
      // Simulate an older database created before schema_migrations existed.
      const legacy = new DatabaseSync(tmp.dbPath);
      legacy.exec(`
        CREATE TABLE system_settings (
          key TEXT PRIMARY KEY,
          value_json TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO system_settings (key, value_json, updated_at)
        VALUES ('owner_note', '"keep-me"', '2026-01-01T00:00:00.000Z');
      `);
      legacy.close();

      const store = new RegistryStore(tmp.dbPath);
      expect(store.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);
      expect(store.getSetting("owner_note")).toBe("keep-me");
      const backups = listBackups(tmp.dir);
      expect(backups).toHaveLength(1);
      expect(backups[0]).toContain("pre-migrate-v0-to-v");
      store.close();
    } finally {
      tmp.cleanup();
    }
  });

  it("restores the pre-migration backup automatically when a new migration fails", () => {
    const tmp = makeTempDb();
    try {
      const store = new RegistryStore(tmp.dbPath);
      store.setSetting("important", { ok: true });
      store.close();

      const db = new DatabaseSync(tmp.dbPath);
      db.exec("PRAGMA journal_mode = WAL;");
      const ctx: SchemaMigrationContext = {
        db,
        encryptionKey: null,
        decryptValue: (s) => s,
        hashExecutionPayload: (s) => s,
        hashLegacyExecutionPayload: (s) => s,
        timingSafeHexMatch: (a, b) => a === b,
        migrateBackups: () => {},
      };
      const failingMigrations: SchemaMigration[] = [
        ...SCHEMA_MIGRATIONS,
        {
          version: LATEST_SCHEMA_VERSION + 1,
          name: "broken_future_migration",
          up: (innerCtx) => {
            // Corrupt live data before throwing to prove full rollback from backup.
            innerCtx.db.exec("DELETE FROM system_settings;");
            throw new Error("simulated migration crash");
          },
        },
      ];

      expect(() =>
        runSchemaMigrations(ctx, tmp.dbPath, failingMigrations),
      ).toThrow(/previous database was restored/i);

      // Reopen and verify original data and schema version are completely intact.
      const recovered = new RegistryStore(tmp.dbPath);
      expect(recovered.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);
      expect(recovered.getSetting("important")).toEqual({ ok: true });
      expect(listBackups(tmp.dir).length).toBeGreaterThanOrEqual(1);
      recovered.close();
    } finally {
      tmp.cleanup();
    }
  });

  it("keeps what another process saved when both upgrade at the same time", () => {
    const tmp = makeTempDb();
    try {
      new RegistryStore(tmp.dbPath).close();
      const db = new DatabaseSync(tmp.dbPath);
      const other = new DatabaseSync(tmp.dbPath);
      const version = LATEST_SCHEMA_VERSION + 1;
      const now = "2026-12-31T00:00:00.000Z";
      const result = runSchemaMigrations(
        {
          db,
          encryptionKey: null,
          decryptValue: (s) => s,
          hashExecutionPayload: (s) => s,
          hashLegacyExecutionPayload: (s) => s,
          timingSafeHexMatch: (a, b) => a === b,
          migrateBackups: () => {},
        },
        tmp.dbPath,
        [
          ...SCHEMA_MIGRATIONS,
          {
            version,
            name: "slow",
            up: () => {
              other
                .prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)")
                .run(version, "slow", now);
              other
                .prepare("INSERT INTO system_settings (key, value_json, updated_at) VALUES (?, ?, ?)")
                .run("saved_meanwhile", "true", now);
            },
          },
        ],
      );
      expect(result.appliedVersions).toEqual([version]);
      other.close();
      db.close();
      const store = new RegistryStore(tmp.dbPath);
      expect(store.getSetting("saved_meanwhile")).toBe(true);
      store.close();
    } finally {
      tmp.cleanup();
    }
  });
});
