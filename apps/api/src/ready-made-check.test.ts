import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ACTUAL_BUDGET_TEMPLATE,
  type AppTemplateDefinition,
  HttpRuntimeBridgeClient,
  MINIFLUX_TEMPLATE,
  READY_MADE_APPS,
  RegistryStore,
  VAULTWARDEN_TEMPLATE,
  scrubSecretValuesFromText,
} from "@vpsagent/shared";
import { AppExecutor } from "./executor.js";
import { type Faults, startFakeDocker } from "./ready-made-check.test-support.js";
import { keepInstalledTemplateValues } from "./template-apps.js";

// The script GitHub runs with real containers (.github/workflows/ready-made-apps.yml). Here it
// runs against a stand-in for Docker, together with the real executor and Runtime Bridge.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const script = (name: string) => import(path.join(REPO_ROOT, "scripts/ready-made-apps", name));
const { apartmentProblems, expectedContainers, rootProcesses } = await script("apartment.mjs");
const { checkReadyMadeApp, chooseApps, dockerCli, startBridge } = await script("check.mjs");
const { PROOFS } = await script("proofs.mjs");

async function runCheck(template: AppTemplateDefinition, faults: Faults = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "shelf-check-")));
  const fake = await startFakeDocker(root, template, faults);
  const running = await startBridge({ root, dockerBin: fake.dockerBin });
  const store = new RegistryStore(path.join(root, "registry.db"), {
    encryptionSecret: "ready-made-check-secret-32-bytes",
  });
  const bridge = new HttpRuntimeBridgeClient(running);
  try {
    const lines: string[] = [];
    const secrets = new Set<string>();
    const error: Error | null = await checkReadyMadeApp({
      template,
      vps: {
        store,
        bridge,
        appsRoot: running.appsRoot,
        AppExecutor,
        keepInstalledTemplateValues,
        scrubSecretValuesFromText: (text: string, values: string[]) => {
          for (const value of values.filter(Boolean)) secrets.add(value);
          return scrubSecretValuesFromText(text, values);
        },
      },
      docker: dockerCli(fake.dockerBin),
      log: (line: string) => lines.push(line),
      sleep: async () => {},
    }).then(
      () => null,
      (reason: Error) => reason,
    );
    const output = [...lines, error?.message ?? ""].join("\n");
    for (const secret of secrets) expect(output).not.toContain(secret);
    // Whatever happened, nothing may stay behind on the computer it ran on.
    expect(fake.read().containers).toEqual([]);
    expect(fs.readdirSync(running.appsRoot)).toEqual([]);
    return { error, output, secrets, calls: fake.read().calls };
  } finally {
    bridge.close();
    store.close();
    await running.close();
    fake.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// Side by side: each test mostly waits for the small programs it starts.
describe.concurrent("the check that runs the ready-made apps for real", () => {
  it.each(READY_MADE_APPS)("takes $name through its whole life", async (template) => {
    const { error, output, calls } = await runCheck(template);
    expect(error).toBeNull();
    expect(output.match(/^ {2}ok {2}/gm)).toHaveLength(10);
    expect(calls.some((call) => call.endsWith("restart"))).toBe(true);
  });

  it.each<[string, Faults, AppTemplateDefinition, RegExp]>([
    [
      "an app that does not keep its data in its folder",
      { forgetsWithContainer: true },
      ACTUAL_BUDGET_TEMPLATE,
      /step "throw the containers away and start again": The Actual Budget password is gone/,
    ],
    [
      "a secret that changes",
      { otherValueFor: "ADMIN_TOKEN" },
      VAULTWARDEN_TEMPLATE,
      /step "restart": The app does not run with the saved ADMIN_TOKEN/,
    ],
    [
      "extra system rights",
      { extraCapability: true },
      ACTUAL_BUDGET_TEMPLATE,
      /step "apartment rules": The "app" container breaks the rules: has added Linux/,
    ],
    [
      "a folder no recovery point would contain",
      { hiddenFolder: true },
      ACTUAL_BUDGET_TEMPLATE,
      /has an unplanned folder: volume \/config/,
    ],
    [
      "a program that runs as root",
      { rootProcess: true },
      ACTUAL_BUDGET_TEMPLATE,
      /runs programs as root: server/,
    ],
  ])("notices %s", async (_what, faults, template, message) => {
    const { error } = await runCheck(template, faults);
    expect(error?.message).toMatch(message);
  });

  it("shows why an app did not start, without its passwords", async () => {
    const { error, output, secrets } = await runCheck(MINIFLUX_TEMPLATE, { crash: true });
    expect(error?.message).toContain('Miniflux, step "install and first answer"');
    expect(output).toMatch(/last messages of container c\d\nStarting with .*ADMIN_USERNAME=admin/);
    expect(output).toContain("[REDACTED]");
    // The first password, the database password and the database address were all known.
    expect(secrets.size).toBeGreaterThanOrEqual(3);
  });

  it("knows how to check the data of every ready-made app, and only of those", () => {
    expect(Object.keys(PROOFS)).toEqual(READY_MADE_APPS.map((app) => app.id));
    expect(chooseApps(READY_MADE_APPS, [])).toEqual(READY_MADE_APPS);
    expect(chooseApps(READY_MADE_APPS, ["trilium"])).toHaveLength(1);
    expect(() => chooseApps(READY_MADE_APPS, ["n8n"])).toThrow("Unknown app: n8n. Choose from:");
  });

  it("runs on GitHub for every app, apart from the checks a release waits for", () => {
    const workflows = path.join(REPO_ROOT, ".github/workflows");
    const read = (name: string) => fs.readFileSync(path.join(workflows, name), "utf8");
    const workflow = read("ready-made-apps.yml");
    const list = (key: string) =>
      new RegExp(`^ +${key}:\\n((?: +- .+\\n)+)`, "m")
        .exec(workflow)![1]!
        .split("\n")
        .flatMap((line) => line.trim().slice(2) || []);
    expect(list("app")).toEqual(READY_MADE_APPS.map((app) => app.id));
    // A path that no longer exists would silently stop this check from running.
    for (const file of list("paths")) {
      expect(fs.existsSync(path.join(REPO_ROOT, file.replace("/**", ""))), file).toBe(true);
    }
    expect(workflow).toMatch(/^on:\n {2}pull_request:\n[^]*\n {2}workflow_dispatch:\n/m);
    expect(workflow).toContain("\npermissions:\n  contents: read\n\n");
    expect(workflow).not.toMatch(/: write|\{\{ *secrets|pull_request_target/);
    // Same pinned actions as the main checks, so both are updated together.
    const actions = workflow.match(/uses: .+/g)!;
    expect(actions.length).toBeGreaterThan(0);
    for (const action of actions) {
      expect(action).toMatch(/@[0-9a-f]{40} # v\d/);
      expect(read("ci.yml")).toContain(action);
    }
    for (const name of ["ci.yml", "release.yml"]) expect(read(name)).not.toContain("ready-made");
  });

  it("reports every broken apartment rule", () => {
    const expected = expectedContainers(ACTUAL_BUDGET_TEMPLATE, "money", "/apps/money").app;
    const good = {
      Config: { Image: expected.image, User: "1001:1001", Env: ["SECRET=hidden"] },
      HostConfig: {
        CapDrop: ["ALL"],
        SecurityOpt: ["no-new-privileges:true"],
        Privileged: false,
        NetworkMode: "vpsagent-money_app_net",
        PidsLimit: 512,
        Memory: 512 * 1024 * 1024,
        NanoCpus: 5e8,
      },
      Mounts: [{ Type: "bind", Source: "/apps/money/data", Destination: "/data", RW: true }],
      NetworkSettings: { Networks: { "vpsagent-money_app_net": {} }, Ports: { "5006/tcp": null } },
    };
    expect(apartmentProblems(good, expected)).toEqual([]);
    const change = (part: string, values: object) => ({
      ...good,
      [part]: { ...(good as Record<string, object>)[part], ...values },
    });
    for (const [broken, problem] of [
      [change("Config", { User: "0:0" }), "numeric non-root user"],
      [change("Config", { User: "node" }), "numeric non-root user"],
      [change("Config", { User: "1000:1000" }), 'runs as "1000:1000"'],
      [change("Config", { Image: "actualbudget/actual-server:latest" }), "pinned image"],
      [change("HostConfig", { CapDrop: [] }), "keeps Linux capabilities"],
      [change("HostConfig", { SecurityOpt: [] }), "may gain new rights"],
      [
        change("HostConfig", { SecurityOpt: ["no-new-privileges:true", "seccomp=unconfined"] }),
        "Docker's own protections",
      ],
      [change("HostConfig", { Privileged: true }), "is privileged"],
      [change("HostConfig", { PidMode: "host" }), "shares the server's processes"],
      [change("HostConfig", { NetworkMode: "host" }), "own private network"],
      [change("HostConfig", { PortBindings: { "5006/tcp": [{ HostPort: "80" }] } }), "opens a port"],
      [change("HostConfig", { Memory: 0 }), "no memory limit"],
      [change("HostConfig", { PidsLimit: null }), "number of processes"],
      [change("NetworkSettings", { Networks: {} }), "own private network"],
      [{ ...good, Mounts: [] }, "misses its kept folder /data"],
      [
        {
          ...good,
          Mounts: [
            ...good.Mounts,
            { Type: "bind", Source: "/var/run/docker.sock", Destination: "/s", RW: true },
          ],
        },
        "can reach Docker itself",
      ],
    ] as const) {
      const problems = apartmentProblems(broken, expected).join("; ");
      expect(problems).toContain(problem);
      expect(problems).not.toContain("hidden");
    }
    expect(rootProcesses("PID UID COMMAND\n1 1001 tini\n7 1001 node\n")).toEqual([]);
    expect(rootProcesses("PID UID COMMAND\n1 0 tini\n7 1001 node\n")).toEqual(["tini"]);
    expect(() => rootProcesses("PID UID COMMAND\n")).toThrow("no processes");
  });
});
