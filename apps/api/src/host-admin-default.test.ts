import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  HttpRuntimeBridgeClient,
  RegistryStore,
  RuntimeBridgeError,
} from "@vpsagent/shared";
import { makeRunnable } from "./runnable.test-support.js";
import { createVpsAgentApp } from "./app.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const RUNTIME_BRIDGE_SCRIPT = path.join(
  REPO_ROOT,
  "bootstrap",
  "runtime-bridge.py",
);

function createFakeBinaries(tempDir: string) {
  const dockerPy = path.join(tempDir, "fake_docker.py");
  const stateFile = path.join(tempDir, "docker_state.json");
  fs.writeFileSync(
    dockerPy,
    `import json, os, sys
state_file = ${JSON.stringify(stateFile)}
args = sys.argv[1:]
st = {"projects": {}}
if os.path.exists(state_file):
    st = json.load(open(state_file, "r", encoding="utf-8"))
def save():
    json.dump(st, open(state_file, "w", encoding="utf-8"))
if args[:1] == ["compose"]:
    proj = args[args.index("-p") + 1] if "-p" in args else ""
    if "up" in args or "start" in args or "restart" in args:
        st["projects"][proj] = "running"
        save()
        sys.exit(0)
    if "stop" in args:
        st["projects"][proj] = "stopped"
        save()
        sys.exit(0)
    if "down" in args:
        st["projects"].pop(proj, None)
        save()
        sys.exit(0)
    if "ps" in args:
        if st["projects"].get(proj) == "running":
            print(json.dumps({"Name": proj, "State": "running", "Health": "healthy", "ExitCode": 0}))
        sys.exit(0)
    if "exec" in args:
        print("app-exec-ok")
        sys.exit(0)
if args[:1] == ["ps"]:
    for item in args:
        if item.startswith("label=com.docker.compose.project="):
            proj = item.split("=", 2)[2]
            if proj in st["projects"]:
                print(f"cid-{proj}")
    sys.exit(0)
if args[:1] == ["inspect"]:
    target = args[1] if len(args) > 1 else ""
    proj = target[4:] if target.startswith("cid-") else target
    if proj not in st["projects"]:
        sys.exit(1)
    slug = proj[len("vpsagent-"):] if proj.startswith("vpsagent-") else proj
    running = st["projects"][proj] == "running"
    print(json.dumps([{
        "Id": f"id-{proj}",
        "Name": f"/vpsagent-app-{slug}",
        "RestartCount": 0,
        "Config": {"Image": "nginx:alpine"},
        "State": {"Status": "running" if running else "exited", "Running": running, "ExitCode": 0, "StartedAt": "2026-12-01T00:00:00Z", "Health": {"Status": "healthy"}},
        "HostConfig": {"CapDrop": ["ALL"], "SecurityOpt": ["no-new-privileges:true"], "Privileged": False, "Memory": 536870912, "NanoCpus": 500000000},
        "Mounts": [],
        "NetworkSettings": {"Networks": {f"{proj}_app_net": {"IPAddress": "172.20.0.2"}}},
    }]))
    sys.exit(0)
sys.exit(0)
`,
    "utf8",
  );
  const dockerSh = path.join(tempDir, "fake-docker");
  fs.writeFileSync(
    dockerSh,
    `#!/usr/bin/env sh\nexec python3 -I -S "${dockerPy}" "$@"\n`,
    "utf8",
  );
  makeRunnable(dockerSh);

  const systemctlSh = path.join(tempDir, "fake-systemctl");
  fs.writeFileSync(
    systemctlSh,
    `#!/usr/bin/env sh
if [ "$1" = "list-units" ]; then
  printf 'nginx.service loaded active running High performance web server\\n'
  exit 0
fi
if [ "$1" = "is-active" ]; then
  printf 'active\\n'
  exit 0
fi
printf 'active (running)\\n'
exit 0
`,
    "utf8",
  );
  makeRunnable(systemctlSh);

  return { dockerSh, systemctlSh };
}

async function startRealBridge(options: {
  tempDir: string;
  appsRoot: string;
  caddyAppsDir: string;
  caddyCoreDir: string;
  runtimeToken: string;
  enableHostAdmin?: boolean;
}) {
  const { dockerSh, systemctlSh } = createFakeBinaries(options.tempDir);
  const socketPath = path.join(options.tempDir, "runtime.sock");
  const env = { ...process.env };
  delete env.VPSAGENT_ENABLE_HOST_ADMIN;
  env.PATH = `${options.tempDir}:${env.PATH ?? ""}`;

  // Put a `systemctl` shim on PATH because list_services/manage_service invoke `systemctl`
  fs.copyFileSync(systemctlSh, path.join(options.tempDir, "systemctl"));
  makeRunnable(path.join(options.tempDir, "systemctl"));

  const args = [
    RUNTIME_BRIDGE_SCRIPT,
    "--socket",
    socketPath,
    "--apps-root",
    options.appsRoot,
    "--caddy-apps-dir",
    options.caddyAppsDir,
    "--caddy-core-dir",
    options.caddyCoreDir,
    "--docker-bin",
    dockerSh,
    "--systemctl-bin",
    systemctlSh,
    "--runtime-token",
    options.runtimeToken,
    ...(options.enableHostAdmin ? ["--enable-host-admin"] : []),
  ];

  const child = spawn("python3", args, {
    stdio: ["ignore", "pipe", "pipe"],
    env,
  });

  await new Promise<void>((resolve, reject) => {
    let out = "";
    let err = "";
    const timer = setTimeout(
      () => reject(new Error(`Bridge startup timeout: ${err}`)),
      8000,
    );
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
      if (out.includes("LISTENING unix://")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      err += chunk.toString("utf8");
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Bridge exited early (${code}): ${err}`));
    });
  });

  return {
    socketPath,
    close: async () => {
      if (child.exitCode === null) {
        child.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            resolve();
          }, 3000);
          child.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    },
  };
}

async function createHarness(enableHostAdmin = false) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-ha-"));
  const appsRoot = path.join(tempDir, "apps");
  const caddyAppsDir = path.join(tempDir, "caddy", "apps.d");
  const caddyCoreDir = path.join(tempDir, "caddy", "core.d");
  fs.mkdirSync(path.join(appsRoot, "blog", "data"), { recursive: true });
  fs.mkdirSync(caddyAppsDir, { recursive: true });
  fs.mkdirSync(caddyCoreDir, { recursive: true });
  fs.writeFileSync(
    path.join(appsRoot, "blog", "data", "readme.txt"),
    "blog hello\n",
    "utf8",
  );

  const runtimeToken = "real-bridge-runtime-token-host-admin-test";
  const bridgeProc = await startRealBridge({
    tempDir,
    appsRoot,
    caddyAppsDir,
    caddyCoreDir,
    runtimeToken,
    enableHostAdmin,
  });

  const bridge = new HttpRuntimeBridgeClient({
    socketPath: bridgeProc.socketPath,
    runtimeToken,
  });
  const store = new RegistryStore(path.join(tempDir, "registry.db"), {
    encryptionSecret: "host-admin-test-encryption-secret-32b",
  });
  const claimToken = "ha-claim-token";
  const { app } = createVpsAgentApp({
    store,
    bridge,
    appsRoot,
    sessionSecret: "ha-session-secret-32-bytes-ok-ok",
    claimToken,
    trustProxy: true,
    isLocalListener: false,
    defaultPeerIp: "172.18.0.2",
  });

  const claimRes = await app.request("https://vps.example.com/api/setup/claim", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      host: "vps.example.com",
      "x-forwarded-proto": "https",
    },
    body: JSON.stringify({
      claimToken,
      passphrase: "owner-test-password-2026",
    }),
  });
  expect(claimRes.status).toBe(200);
  store.updateSetupState({
    domain: "vps.example.com",
    httpsActive: true,
    tlsStatus: "active",
  });
  const cookie = claimRes.headers.get("set-cookie")!.split(";")[0]!;

  return {
    tempDir,
    appsRoot,
    bridge,
    store,
    app,
    cookie,
    close: async () => {
      store.close();
      await bridgeProc.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

async function mcpPost(
  app: ReturnType<typeof createVpsAgentApp>["app"],
  rawToken: string,
  method: string,
  params: Record<string, unknown> = {},
) {
  const res = await app.request("https://vps.example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${rawToken}`,
      host: "vps.example.com",
      "x-forwarded-proto": "https",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as {
    result: Record<string, unknown>;
    error?: { code: number; message: string };
  };
}

describe("Host administration off by default (real Python Runtime Bridge + API + MCP)", () => {
  it("keeps host admin OFF by default, refuses host-admin actions, blocks creating Full admin passes, keeps existing Full admin passes working for apps, and keeps read-only host tools working", async () => {
    const h = await createHarness(false);
    try {
      // 1. Real helper /health reports hostAdminEnabled: false
      const health = await h.bridge.health();
      expect(health.ok).toBe(true);
      expect(health.hostAdminEnabled).toBe(false);

      // 2. Direct helper calls (simulating a compromised web container) are refused with 403
      const blogFile = path.join(h.appsRoot, "blog", "data", "readme.txt");
      const directCalls: Array<() => Promise<unknown>> = [
        () => h.bridge.runHostCommand({ command: "echo pwned" }),
        () =>
          h.bridge.writeHostFile({
            path: path.join(h.appsRoot, "blog", "data", "pwn.txt"),
            content: "nope",
          }),
        () => h.bridge.deleteHostFile({ path: blogFile }),
        () =>
          h.bridge.manageHostService({ service: "nginx", action: "restart" }),
        () => h.bridge.dockerCleanup({ pruneImages: true }),
      ];
      for (const fn of directCalls) {
        await expect(fn()).rejects.toThrow(RuntimeBridgeError);
        try {
          await fn();
        } catch (err) {
          expect(err).toBeInstanceOf(RuntimeBridgeError);
          expect((err as RuntimeBridgeError).statusCode).toBe(403);
          expect((err as Error).message).toMatch(/Host administration is turned off/i);
          expect((err as Error).message).toContain("--enable-host-admin");
        }
      }
      expect(fs.existsSync(blogFile)).toBe(true);
      expect(
        fs.existsSync(path.join(h.appsRoot, "blog", "data", "pwn.txt")),
      ).toBe(false);

      // 3. Dashboard API reports hostAdminEnabled: false and refuses creating host-admin passes
      const listRes = await h.app.request("https://vps.example.com/api/mcp/tokens", {
        headers: {
          cookie: h.cookie,
          host: "vps.example.com",
          "x-forwarded-proto": "https",
        },
      });
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as {
        tokens: unknown[];
        hostAdminEnabled: boolean;
      };
      expect(listBody.hostAdminEnabled).toBe(false);

      const createHostAdminRes = await h.app.request(
        "https://vps.example.com/api/mcp/tokens",
        {
          method: "POST",
          headers: {
            cookie: h.cookie,
            host: "vps.example.com",
            "x-forwarded-proto": "https",
            origin: "https://vps.example.com",
            "sec-fetch-site": "same-origin",
            "content-type": "application/json",
          },
          body: JSON.stringify({ name: "Root AI", scope: "host-admin" }),
        },
      );
      expect(createHostAdminRes.status).toBe(403);
      const createErr = (await createHostAdminRes.json()) as { error: string };
      expect(createErr.error).toMatch(/Host administration is turned off/i);
      expect(createErr.error).toContain("--enable-host-admin");

      // 4. Create an approval-required pass and simulate a pre-existing host-admin pass (upgraded server)
      const askFirst = h.store.createMcpToken({
        name: "Cursor Ask First",
        scope: "approval-required",
      });
      const existingHostAdmin = h.store.createMcpToken({
        name: "Legacy Full Admin",
        scope: "host-admin",
      });

      // 5. initialize & get_server_info tell the AI the truth
      const initRes = await mcpPost(h.app, existingHostAdmin.rawToken, "initialize", {
        protocolVersion: "2025-11-25",
      });
      expect(String(initRes.result.instructions)).toMatch(/TURNED OFF/i);

      const infoRes = await mcpPost(h.app, existingHostAdmin.rawToken, "tools/call", {
        name: "get_server_info",
        arguments: {},
      });
      const infoPayload = JSON.parse(
        (infoRes.result.content as Array<{ text: string }>)[0]!.text,
      ) as {
        server: { hostAdminEnabled: boolean; hostAdminStatus: string };
        visitorPass: {
          canRunHostAdminActions: boolean;
          hostAdminRequiresApproval: boolean;
        };
      };
      expect(infoPayload.server.hostAdminEnabled).toBe(false);
      expect(infoPayload.server.hostAdminStatus).toBe("disabled_by_default");
      expect(infoPayload.visitorPass.canRunHostAdminActions).toBe(false);
      expect(infoPayload.visitorPass.hostAdminRequiresApproval).toBe(false);

      const hostToolCalls: Array<[string, Record<string, unknown>]> = [
        ["run_host_command", { command: "echo nope" }],
        [
          "write_file",
          {
            path: path.join(h.appsRoot, "blog", "data", "x.txt"),
            content: "nope",
          },
        ],
        ["delete_file", { path: blogFile }],
        ["manage_service", { service: "nginx", action: "restart" }],
        ["docker_cleanup", { pruneImages: true }],
        ["restart_vps", { confirm: true }],
        ["shutdown_vps", { confirm: true }],
      ];
      for (const rawTok of [askFirst.rawToken, existingHostAdmin.rawToken]) {
        for (const [tool, args] of hostToolCalls) {
          const call = await mcpPost(h.app, rawTok, "tools/call", {
            name: tool,
            arguments: args,
          });
          expect(call.result.isError, `expected ${tool} to fail`).toBe(true);
          const text = (call.result.content as Array<{ text: string }>)[0]!.text;
          expect(text).toMatch(/Host administration is turned off/i);
          expect(text).toContain("--enable-host-admin");
        }
      }
      expect(h.store.listApprovals()).toHaveLength(0);

      // 7. Read-only host tools STILL work while host admin is off
      const listFiles = await mcpPost(h.app, existingHostAdmin.rawToken, "tools/call", {
        name: "list_files",
        arguments: { path: path.join(h.appsRoot, "blog", "data") },
      });
      expect(listFiles.result.isError).toBe(false);

      const readFile = await mcpPost(h.app, existingHostAdmin.rawToken, "tools/call", {
        name: "read_file",
        arguments: { path: blogFile },
      });
      expect(readFile.result.isError).toBe(false);
      expect(
        JSON.parse((readFile.result.content as Array<{ text: string }>)[0]!.text)
          .content,
      ).toContain("blog hello");

      const listServices = await mcpPost(
        h.app,
        existingHostAdmin.rawToken,
        "tools/call",
        { name: "list_services", arguments: {} },
      );
      expect(listServices.result.isError).toBe(false);

      const statusSvc = await mcpPost(
        h.app,
        existingHostAdmin.rawToken,
        "tools/call",
        { name: "manage_service", arguments: { service: "nginx", action: "status" } },
      );
      expect(statusSvc.result.isError).toBe(false);

      // 8. Pre-existing host-admin pass STILL works immediately for isolated app actions
      const deployRes = await mcpPost(
        h.app,
        existingHostAdmin.rawToken,
        "tools/call",
        {
          name: "deploy_app",
          arguments: {
            slug: "demo-app",
            name: "Demo App",
            sourceType: "image",
            image: "nginx:alpine",
            probeHttp: false,
            noDomain: true,
          },
        },
      );
      expect(deployRes.result.isError).toBe(false);
      expect(h.store.getApp("demo-app")).not.toBeNull();
    } finally {
      await h.close();
    }
  }, 120_000);

  it.each(["restart", "shutdown"] as const)("requires an owner session, matching origin and confirmation for a dashboard %s", async (action) => {
    const h = await createHarness(true);
    try {
      let requests = 0;
      h.bridge[`${action}Vps`] = async () => {
        requests++;
        return { scheduled: true, delaySeconds: 10 };
      };
      const restart = (confirm: boolean, cookie = h.cookie, origin = "https://vps.example.com") =>
        h.app.request(`https://vps.example.com/api/system/${action}`, {
          method: "POST",
          headers: { cookie, origin, host: "vps.example.com", "x-forwarded-proto": "https", "content-type": "application/json" },
          body: JSON.stringify({ confirm }),
        });
      expect((await restart(true, "")).status).toBe(401);
      expect((await restart(true, h.cookie, "https://other.example.com")).status).toBe(403);
      expect((await restart(false)).status).toBe(400);
      expect(requests).toBe(0);
      expect((await restart(true)).status).toBe(202);
      expect(requests).toBe(1);
    } finally {
      await h.close();
    }
  });

  it("refuses a dashboard shutdown while host administration is off", async () => {
    const h = await createHarness(false);
    try {
      const res = await h.app.request("https://vps.example.com/api/system/shutdown", {
        method: "POST",
        headers: { cookie: h.cookie, origin: "https://vps.example.com", host: "vps.example.com", "x-forwarded-proto": "https", "content-type": "application/json" },
        body: JSON.stringify({ confirm: true }),
      });
      expect(res.status).toBe(403);
      expect(await res.text()).toMatch(/Host administration is turned off/i);
    } finally {
      await h.close();
    }
  });

  it("allows creating Full admin passes and running host-admin actions when --enable-host-admin is enabled on the bridge", async () => {
    const h = await createHarness(true);
    try {
      const health = await h.bridge.health();
      expect(health.ok).toBe(true);
      expect(health.hostAdminEnabled).toBe(true);

      const listRes = await h.app.request("https://vps.example.com/api/mcp/tokens", {
        headers: {
          cookie: h.cookie,
          host: "vps.example.com",
          "x-forwarded-proto": "https",
        },
      });
      expect(listRes.status).toBe(200);
      expect(((await listRes.json()) as { hostAdminEnabled: boolean }).hostAdminEnabled).toBe(
        true,
      );

      const createRes = await h.app.request(
        "https://vps.example.com/api/mcp/tokens",
        {
          method: "POST",
          headers: {
            cookie: h.cookie,
            host: "vps.example.com",
            "x-forwarded-proto": "https",
            origin: "https://vps.example.com",
            "sec-fetch-site": "same-origin",
            "content-type": "application/json",
          },
          body: JSON.stringify({ name: "Root AI", scope: "host-admin" }),
        },
      );
      expect(createRes.status).toBe(201);
      const { rawToken } = (await createRes.json()) as { rawToken: string };

      const infoRes = await mcpPost(h.app, rawToken, "tools/call", {
        name: "get_server_info",
        arguments: {},
      });
      const infoPayload = JSON.parse(
        (infoRes.result.content as Array<{ text: string }>)[0]!.text,
      ) as {
        server: { hostAdminEnabled: boolean };
        visitorPass: {
          canRunHostAdminActions: boolean;
          hostAdminRequiresApproval: boolean;
        };
      };
      expect(infoPayload.server.hostAdminEnabled).toBe(true);
      expect(infoPayload.visitorPass.canRunHostAdminActions).toBe(true);
      expect(infoPayload.visitorPass.hostAdminRequiresApproval).toBe(false);

      const cmdRes = await mcpPost(h.app, rawToken, "tools/call", {
        name: "run_host_command",
        arguments: { command: "echo host-admin-on-ok" },
      });
      expect(cmdRes.result.isError).toBe(false);
      expect(
        JSON.parse((cmdRes.result.content as Array<{ text: string }>)[0]!.text)
          .result.stdout,
      ).toContain("host-admin-on-ok");
    } finally {
      await h.close();
    }
  }, 120_000);
});
