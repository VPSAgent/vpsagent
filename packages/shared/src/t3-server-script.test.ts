import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SERVER_SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../templates/t3-code/server.sh",
);
// The script runs in the template's Linux image, which has jq.
const canRun =
  process.platform !== "win32" && spawnSync("jq", ["--version"]).status === 0;

const OLD = "0.1.17-nightly.20261214.6235";
const IMAGE = "0.1.18-nightly.20261220.6504";
const NEWER = "0.1.18-nightly.20261220.6517";

/** Runs the real script with its fixed container paths moved into a temporary folder. */
describe.skipIf(!canRun)("t3-code server.sh", () => {
  let root: string;
  const at = (p: string) => path.join(root, p);
  const write = (p: string, content: string, mode = 0o644) => {
    fs.mkdirSync(path.dirname(at(p)), { recursive: true });
    fs.writeFileSync(at(p), content, { mode });
  };
  const install = (dir: string, version: string) => {
    write(
      `${dir}/runtime/versions/${version}/t3`,
      `#!/bin/sh\necho "ran ${version} $* $T3CODE_HOST:$T3CODE_PORT $T3CODE_HOME"\n`,
      0o755,
    );
    write(`${dir}/runtime/versions/${version}/.install-complete`, `${version}\n`);
  };
  const setImage = (version: string, databaseMigration = 100) => {
    write("etc/version", `${version}\n`);
    write("pkg/package.json", JSON.stringify({ t3code: { databaseMigration } }));
    install("opt", version);
  };
  const setState = (state: object) =>
    write("home/.t3/runtime/service-state.json", JSON.stringify(state));
  const getState = () =>
    JSON.parse(fs.readFileSync(at("home/.t3/runtime/service-state.json"), "utf8"));
  const setDatabase = (migration: number) => {
    fs.mkdirSync(at("home/.t3/userdata"), { recursive: true });
    const db = new DatabaseSync(at("home/.t3/userdata/statev2.sqlite"));
    db.exec("CREATE TABLE IF NOT EXISTS effect_sql_migrations (migration_id INTEGER)");
    db.prepare("INSERT INTO effect_sql_migrations VALUES (?)").run(migration);
    db.close();
  };
  const start = (env: Record<string, string> = {}) => {
    const script = fs
      .readFileSync(SERVER_SCRIPT, "utf8")
      .replaceAll("/home/dev", at("home"))
      .replaceAll("/opt/t3-code", at("opt"))
      .replaceAll("/etc/vpsagent-t3-version", at("etc/version"))
      .replaceAll("/usr/lib/node_modules/t3/package.json", at("pkg/package.json"))
      .replaceAll("/usr/bin/t3", "/bin/false");
    const res = spawnSync("sh", ["-c", script], {
      encoding: "utf8",
      env: { ...process.env, ...env },
    });
    expect(res.status, res.stderr).toBe(0);
    return res.stdout + res.stderr;
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "t3-server-"));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("starts the image's version on first boot and ignores saved address variables", () => {
    setImage(IMAGE);
    const out = start({ T3CODE_HOST: "127.0.0.1", T3CODE_PORT: "4000", T3CODE_HOME: "/x" });
    expect(out).toContain(
      `ran ${IMAGE} __service-launcher 0.0.0.0:3773 ${at("home/.t3")}`,
    );
  });

  it("selects the image's version, not a newer staged one, when the state file is missing", () => {
    setImage(IMAGE);
    install("home/.t3", NEWER);
    setDatabase(90);
    expect(start()).toContain(`ran ${IMAGE} `);
    expect(getState()).toEqual({ protocol: 4, activeVersion: IMAGE });
  });

  it("hands a rebuild's version to the launcher as an update, not a newer staged one", () => {
    setImage(IMAGE);
    install("home/.t3", OLD);
    install("home/.t3", NEWER);
    setDatabase(90);
    setState({ protocol: 4, activeVersion: OLD });
    expect(start()).toContain(`ran ${OLD} `);
    expect(getState()).toEqual({
      protocol: 4,
      activeVersion: OLD,
      update: {
        id: expect.stringMatching(/^vpsagent-/),
        fromVersion: OLD,
        targetVersion: IMAGE,
        dbPath: at("home/.t3/userdata/statev2.sqlite"),
        status: "pending",
      },
    });

    // A container stopped half-way leaves the same update for the launcher to finish.
    const pending = getState();
    start();
    expect(getState()).toEqual(pending);

    // The launcher undid it: do not try the same broken version on every restart.
    const undone = { ...pending, update: { ...pending.update, status: "rolled-back" } };
    setState(undone);
    expect(start()).toContain(`ran ${OLD} `);
    expect(getState()).toEqual(undone);
  });

  it("follows a VPSAgent rollback only when the older version can open the database", () => {
    setImage(NEWER);
    start();
    setDatabase(100);
    setState({ protocol: 4, activeVersion: NEWER });

    setImage(OLD, 99);
    expect(start()).toContain("cannot open the database");
    expect(getState().activeVersion).toBe(NEWER);

    setImage(OLD, 100);
    expect(start()).toContain(`ran ${OLD} `);
    expect(getState()).toEqual({ protocol: 4, activeVersion: OLD });
  });

  it("keeps an update made from the T3 app across restarts, rebuilds and rollbacks", () => {
    setImage(IMAGE);
    start();
    install("home/.t3", NEWER);
    setState({ protocol: 4, activeVersion: NEWER });
    // A restart, a rebuild that ships the same version, then a rollback to the first image.
    for (const version of [IMAGE, NEWER, IMAGE]) {
      setImage(version);
      expect(start()).toContain(`ran ${NEWER} `);
      expect(getState().activeVersion).toBe(NEWER);
    }
  });

  it("removes T3's version-pinned t3 command but never an edited one", () => {
    setImage(IMAGE);
    const exec = `exec '${at("home/.t3")}/runtime/versions/${OLD}/t3' "$@"\n`;
    const edited = `#!/bin/sh\nexport MY_OPTION=1\n${exec}`;
    for (const keep of [edited, `#!/bin/sh\n${exec}# mine\n`]) {
      write("home/.local/bin/t3", keep, 0o755);
      start();
      expect(fs.readFileSync(at("home/.local/bin/t3"), "utf8")).toBe(keep);
    }
    write("home/.local/bin/t3", `#!/bin/sh\n${exec}`, 0o755);
    start();
    expect(fs.existsSync(at("home/.local/bin/t3"))).toBe(false);

    const link = at("home/.local/bin/t3");
    fs.symlinkSync(at(`home/.t3/runtime/versions/${OLD}/t3`), link);
    start();
    expect(fs.readdirSync(path.dirname(link))).toEqual([]);
    fs.symlinkSync(at("home/my-t3"), link);
    start();
    expect(fs.readlinkSync(link)).toBe(at("home/my-t3"));
  });
});
