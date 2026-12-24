import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { snapshotBlueprintFiles } from "./blueprint-files.js";

const NAMES = ["docker-compose.yml", ".env", "probe.json"] as const;

let root: string;
let appDir: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-blueprint-files-"));
  appDir = path.join(root, "shop");
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const write = (name: string, content: string) => {
  fs.mkdirSync(appDir, { recursive: true });
  fs.writeFileSync(path.join(appDir, name), content);
};
const writeAll = (content: string) => NAMES.forEach((name) => write(name, content));
const read = (name: string) => {
  const file = path.join(appDir, name);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
};

describe("blueprint file snapshots", () => {
  it("puts all three files back, and .env stays private when it must be made again", () => {
    writeAll("old");
    const before = snapshotBlueprintFiles(appDir);
    writeAll("new");
    fs.rmSync(path.join(appDir, ".env"));
    before.restore();
    expect(NAMES.map(read)).toEqual(["old", "old", "old"]);
    expect(fs.statSync(path.join(appDir, ".env")).mode & 0o777).toBe(0o600);
  });

  it("leaves files alone that were not there before, unless asked to remove them", () => {
    write("docker-compose.yml", "old");
    write("notes.txt", "mine");
    const before = snapshotBlueprintFiles(appDir);
    writeAll("new");
    before.restore();
    expect(NAMES.map(read)).toEqual(["old", "new", "new"]);
    before.restoreAndRemoveNew();
    expect(NAMES.map(read)).toEqual(["old", null, null]);
    expect(read("notes.txt")).toBe("mine");
  });

  it("only touches the files it was asked to remember", () => {
    writeAll("old");
    const before = snapshotBlueprintFiles(appDir, { files: ["docker-compose.yml", ".env"] });
    writeAll("new");
    before.restore();
    expect(NAMES.map(read)).toEqual(["old", "old", "new"]);
  });

  it("removes the whole folder only when the app had none", () => {
    const before = snapshotBlueprintFiles(appDir);
    writeAll("new");
    before.restoreAndRemoveNew();
    expect(fs.existsSync(appDir)).toBe(false);
  });

  it("makes .env from the store, and keeps the file when the store has nothing", () => {
    writeAll("old");
    let stored: string | null = "FROM_STORE=1\n";
    const before = snapshotBlueprintFiles(appDir, { renderEnv: () => stored });
    writeAll("new");
    before.restoreAndRemoveNew();
    expect(NAMES.map(read)).toEqual(["old", "FROM_STORE=1\n", "old"]);
    stored = null;
    write(".env", "newer");
    before.restoreAndRemoveNew();
    expect(read(".env")).toBe("newer");
  });

  it("reports a failed restore, so that the caller does not count on it", () => {
    writeAll("old");
    const before = snapshotBlueprintFiles(appDir);
    fs.rmSync(appDir, { recursive: true });
    expect(() => before.restore()).toThrow();
  });
});
