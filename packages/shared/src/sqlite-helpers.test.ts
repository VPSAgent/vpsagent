import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  createStatementCache,
  ensureColumn,
  runInImmediateTransaction,
} from "./sqlite-helpers.js";

function createDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)");
  return db;
}
const count = (db: DatabaseSync) => db.prepare("SELECT COUNT(*) AS n FROM items").get()!.n;

describe("sqlite helpers", () => {
  it("prepares a statement once, and again after clear", () => {
    const stmt = createStatementCache(createDb());
    const first = stmt("SELECT * FROM items");
    expect(stmt("SELECT * FROM items")).toBe(first);
    stmt.clear();
    expect(stmt("SELECT * FROM items")).not.toBe(first);
  });

  it("commits the result, and undoes everything when something throws", () => {
    const db = createDb();
    const add = (name: string) => db.prepare("INSERT INTO items (name) VALUES (?)").run(name);
    expect(runInImmediateTransaction(db, () => (add("a"), "done"))).toBe("done");
    expect(count(db)).toBe(1);
    expect(() =>
      runInImmediateTransaction(db, () => {
        add("b");
        throw new Error("stop");
      }),
    ).toThrow("stop");
    expect(count(db)).toBe(1);
    expect(db.isTransaction).toBe(false);
  });

  it("reports the first error when the transaction had already ended", () => {
    const db = createDb();
    expect(() =>
      runInImmediateTransaction(db, () => {
        db.exec("ROLLBACK;");
        throw new Error("the real reason");
      }),
    ).toThrow("the real reason");
  });

  it("adds a missing column once and keeps the rows", () => {
    const db = createDb();
    db.exec("INSERT INTO items (name) VALUES ('a')");
    ensureColumn(db, "items", "size", "INTEGER NOT NULL DEFAULT 7");
    ensureColumn(db, "items", "size", "INTEGER NOT NULL DEFAULT 9");
    expect({ ...db.prepare("SELECT * FROM items").get() }).toEqual({ id: 1, name: "a", size: 7 });
  });
});
