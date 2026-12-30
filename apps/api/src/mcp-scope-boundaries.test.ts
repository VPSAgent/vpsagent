import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  HttpRuntimeBridgeClient,
  RegistryStore,
  type RuntimeBridge,
  type RuntimeListFilesInput,
  type RuntimeReadFileInput,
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

function createTestHarness() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-scope-"));
  const appsRoot = path.join(tmp, "apps");
  const extraRoot = path.join(tmp, "srv");
  fs.mkdirSync(path.join(appsRoot, "app-a"), { recursive: true });
  fs.mkdirSync(path.join(appsRoot, "app-b"), { recursive: true });
  fs.mkdirSync(extraRoot, { recursive: true });
  fs.writeFileSync(path.join(appsRoot, "app-a", "hello.txt"), "from app-a\n");
  fs.writeFileSync(path.join(appsRoot, "app-b", "data.db"), "from app-b\n");
  fs.writeFileSync(path.join(extraRoot, "host.txt"), "from host srv\n");

  const store = new RegistryStore(":memory:");
  const listCalls: RuntimeListFilesInput[] = [];
  const readCalls: RuntimeReadFileInput[] = [];
  let hostOpsCalled = 0;

  const bridge = {
    async health() {
      return { ok: true, service: "mock-bridge", hostAdminEnabled: true };
    },
    async getHostStats() {
      return {
        metrics: {
          hostname: "test-vps",
          platform: "linux",
          uptimeSeconds: 1200,
          cpuCount: 2,
          loadAverage1m: 0.1,
          memoryTotalMb: 2048,
          memoryUsedMb: 512,
          memoryUsagePercent: 25,
          collectedAt: new Date().toISOString(),
        },
        disk: {
          totalGb: 40,
          usedGb: 10,
          freeGb: 30,
          usedPercent: 25,
          mount: "/",
        },
      };
    },
    async getStatuses(slugs: string[]) {
      return Object.fromEntries(slugs.map((s) => [s, "running"]));
    },
    async listHostFiles(input: RuntimeListFilesInput) {
      listCalls.push(input);
      return {
        path: input.path,
        entries: [],
        truncated: false,
      };
    },
    async readHostFile(input: RuntimeReadFileInput) {
      readCalls.push(input);
      return {
        path: input.path,
        content: "ok",
        sizeBytes: 2,
        totalLines: 1,
        startLine: 1,
        endLine: 1,
        truncated: false,
      };
    },
    async listHostServices() {
      hostOpsCalled += 1;
      return { services: [], truncated: false };
    },
    async manageHostService() {
      hostOpsCalled += 1;
      return {
        ok: true,
        service: "nginx",
        action: "status",
        activeState: "active",
        output: "active",
      };
    },
    async runHostCommand() {
      hostOpsCalled += 1;
      return {
        exitCode: 0,
        stdout: "ok",
        stderr: "",
        durationMs: 1,
        truncated: false,
      };
    },
    async writeHostFile() {
      hostOpsCalled += 1;
      return { ok: true, path: "/tmp/x", bytesWritten: 1, appended: false };
    },
    async deleteHostFile() {
      hostOpsCalled += 1;
      return { ok: true, path: "/tmp/x", deletedType: "file" };
    },
    async getVpsBootId() {
      return `00000000-0000-4000-8000-${String(hostOpsCalled + 1).padStart(12, "0")}`;
    },
    async restartVps() {
      hostOpsCalled += 1;
      return { scheduled: true, delaySeconds: 10 };
    },
    async shutdownVps() {
      hostOpsCalled += 1;
      return { scheduled: true, delaySeconds: 10 };
    },
    async dockerCleanup() {
      hostOpsCalled += 1;
      return { ok: true, output: "", reclaimedSummary: "0B" };
    },
  } as unknown as RuntimeBridge;

  const { app, executor } = createVpsAgentApp({
    store,
    bridge,
    appsRoot,
    sessionSecret: "scope-session-secret-32-bytes-ok!",
    claimToken: "scope-claim-token",
    trustProxy: true,
    isLocalListener: false,
    defaultPeerIp: "172.18.0.2",
  });
  store.updateSetupState({
    domain: "vps.example.com",
    httpsActive: true,
    tlsStatus: "active",
  });

  return {
    tmp,
    appsRoot,
    extraRoot,
    store,
    app,
    listCalls,
    readCalls,
    getHostOpsCalled: () => hostOpsCalled,
    executor,
  };
}

async function mcpCall(
  app: ReturnType<typeof createVpsAgentApp>["app"],
  rawToken: string,
  name: string,
  args: Record<string, unknown>,
) {
  const res = await app.request("https://vps.example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${rawToken}`,
      host: "vps.example.com",
      "x-forwarded-proto": "https",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  expect(res.status).toBe(200);
  const rpc = (await res.json()) as {
    result: { content: Array<{ text: string }>; isError?: boolean };
  };
  return {
    isError: Boolean(rpc.result.isError),
    text: rpc.result.content[0]?.text ?? "",
  };
}

describe("Fix 2: read-only & app-locked scope boundaries", () => {
  it("blocks app-locked passes (even host-admin) from all host tools and logs mcp.blocked_app_scope", async () => {
    const h = createTestHarness();
    try {
      const { record, rawToken } = h.store.createMcpToken({
        name: "App A Admin",
        scope: "host-admin",
        allowedSlugs: ["app-a"],
      });

      const hostTools: Array<[string, Record<string, unknown>]> = [
        ["run_host_command", { command: "id" }],
        ["write_file", { path: path.join(h.appsRoot, "app-a", "x.txt"), content: "hi" }],
        ["delete_file", { path: path.join(h.appsRoot, "app-a", "hello.txt") }],
        ["manage_service", { service: "nginx", action: "restart" }],
        ["manage_service", { service: "nginx", action: "status" }],
        ["docker_cleanup", {}],
        ["restart_vps", { confirm: true }],
        ["shutdown_vps", { confirm: true }],
        ["list_services", {}],
      ];

      for (const [tool, args] of hostTools) {
        const res = await mcpCall(h.app, rawToken, tool, args);
        expect(res.isError, `expected ${tool} to be blocked`).toBe(true);
        expect(res.text).toMatch(/Permission denied/i);
      }

      expect(h.getHostOpsCalled()).toBe(0);
      expect(h.store.listApprovals()).toHaveLength(0);

      const audits = h.store.listAuditEvents({ limit: 50 });
      const blockedEvents = audits.filter(
        (e) => e.action === "mcp.blocked_app_scope" && e.actorTokenId === record.id,
      );
      expect(blockedEvents.length).toBe(hostTools.length);
    } finally {
      h.store.close();
      fs.rmSync(h.tmp, { recursive: true, force: true });
    }
  });

  it.each(["restart_vps", "shutdown_vps"])("requires confirmation and reserves immediate %s for full admins", async (tool) => {
    const h = createTestHarness();
    try {
      const call = (scope: "host-admin" | "auto-approve" | "read-only", confirm: boolean) => {
        const { rawToken } = h.store.createMcpToken({ name: scope, scope });
        return mcpCall(h.app, rawToken, tool, { confirm });
      };
      expect((await call("read-only", true)).isError).toBe(true);
      expect((await call("host-admin", false)).isError).toBe(true);
      expect((await call("auto-approve", true)).text).toContain("pending_approval");
      expect(h.store.listApprovals()).toMatchObject([{ action: tool, riskLevel: "high" }]);
      expect(h.getHostOpsCalled()).toBe(0);
      const approvalId = h.store.listApprovals()[0]!.id;
      h.store.decideApproval(approvalId, "approved", "owner");
      expect((await h.executor.executeApprovedRequest(approvalId)).ok).toBe(true);
      await expect(h.executor.executeApprovedRequest(approvalId)).rejects.toThrow();
      expect(h.getHostOpsCalled()).toBe(1);
      // Confirm recovery of the first restart before scheduling a second one.
      await h.executor.restartRecovery.check();
      expect((await call("host-admin", true)).text).toContain("scheduled");
      expect(h.getHostOpsCalled()).toBe(2);
      expect(h.store.listAuditEvents().some(event => event.action === tool)).toBe(true);
    } finally {
      h.executor.restartRecovery.stop();
      h.store.close();
      fs.rmSync(h.tmp, { recursive: true, force: true });
    }
  });

  it("restricts read_file and list_files for app-locked passes to their own app folders and forwards restrictToSlugs to the bridge", async () => {
    const h = createTestHarness();
    try {
      const { rawToken } = h.store.createMcpToken({
        name: "App A Reader",
        scope: "auto-approve",
        allowedSlugs: ["app-a"],
      });

      // Reading own app is allowed and passes restrictToSlugs
      const ownRead = await mcpCall(h.app, rawToken, "read_file", {
        path: path.join(h.appsRoot, "app-a", "hello.txt"),
      });
      expect(ownRead.isError).toBe(false);
      expect(h.readCalls.at(-1)?.restrictToSlugs).toEqual(["app-a"]);

      const ownList = await mcpCall(h.app, rawToken, "list_files", {
        path: path.join(h.appsRoot, "app-a"),
      });
      expect(ownList.isError).toBe(false);
      expect(h.listCalls.at(-1)?.restrictToSlugs).toEqual(["app-a"]);

      // Reading app-b, apps root itself, or host folder is blocked
      for (const forbiddenPath of [
        path.join(h.appsRoot, "app-b", "data.db"),
        h.appsRoot,
        path.join(h.extraRoot, "host.txt"),
      ]) {
        const res = await mcpCall(h.app, rawToken, "read_file", {
          path: forbiddenPath,
        });
        expect(res.isError).toBe(true);
        expect(res.text).toMatch(/Permission denied/i);

        const listRes = await mcpCall(h.app, rawToken, "list_files", {
          path: forbiddenPath,
        });
        expect(listRes.isError).toBe(true);
        expect(listRes.text).toMatch(/Permission denied/i);
      }
    } finally {
      h.store.close();
      fs.rmSync(h.tmp, { recursive: true, force: true });
    }
  });

  it("restricts unlocked non-privileged passes to appsRoot while allowing auto-approve/host-admin to read host roots", async () => {
    const h = createTestHarness();
    try {
      const readOnly = h.store.createMcpToken({
        name: "RO",
        scope: "read-only",
      });
      const safeAuto = h.store.createMcpToken({
        name: "SafeAuto",
        scope: "safe-auto-deploy",
      });
      const autoApprove = h.store.createMcpToken({
        name: "AutoApprove",
        scope: "auto-approve",
      });

      // read-only & safe-auto-deploy can read under appsRoot with restrictToAppsRoot: true
      for (const tok of [readOnly.rawToken, safeAuto.rawToken]) {
        const okRes = await mcpCall(h.app, tok, "read_file", {
          path: path.join(h.appsRoot, "app-a", "hello.txt"),
        });
        expect(okRes.isError).toBe(false);
        expect(h.readCalls.at(-1)?.restrictToAppsRoot).toBe(true);

        const deniedRes = await mcpCall(h.app, tok, "read_file", {
          path: path.join(h.extraRoot, "host.txt"),
        });
        expect(deniedRes.isError).toBe(true);
        expect(deniedRes.text).toMatch(/auto-approve.*host-admin/i);
      }

      // auto-approve can read outside appsRoot (no restrictToAppsRoot)
      const hostRes = await mcpCall(h.app, autoApprove.rawToken, "read_file", {
        path: path.join(h.extraRoot, "host.txt"),
      });
      expect(hostRes.isError).toBe(false);
      expect(h.readCalls.at(-1)?.restrictToAppsRoot).toBeUndefined();
    } finally {
      h.store.close();
      fs.rmSync(h.tmp, { recursive: true, force: true });
    }
  });

  it("filters get_audit_history to allowedSlugs (excluding global and other apps) and rejects disallowed targetSlug", async () => {
    const h = createTestHarness();
    try {
      h.store.recordAudit({
        actor: "user",
        action: "app.deploy",
        targetSlug: "app-a",
        summary: "Deployed app-a",
        riskLevel: "low",
      });
      h.store.recordAudit({
        actor: "user",
        action: "app.deploy",
        targetSlug: "app-b",
        summary: "Deployed app-b",
        riskLevel: "low",
      });
      h.store.recordAudit({
        actor: "user",
        action: "host.exec",
        targetSlug: null,
        summary: "Global host event",
        riskLevel: "high",
      });

      const { rawToken } = h.store.createMcpToken({
        name: "App A Audit",
        scope: "read-only",
        allowedSlugs: ["app-a"],
      });

      const hist = await mcpCall(h.app, rawToken, "get_audit_history", {});
      expect(hist.isError).toBe(false);
      const events = (
        JSON.parse(hist.text) as { events: Array<{ targetSlug: string | null }> }
      ).events;
      expect(events.length).toBeGreaterThan(0);
      expect(events.every((e) => e.targetSlug === "app-a")).toBe(true);

      const denied = await mcpCall(h.app, rawToken, "get_audit_history", {
        targetSlug: "app-b",
      });
      expect(denied.isError).toBe(true);
      expect(denied.text).toMatch(/Permission denied/i);
    } finally {
      h.store.close();
      fs.rmSync(h.tmp, { recursive: true, force: true });
    }
  });

  it("blocks stop/disable on critical services at the MCP gateway before queueing approval while allowing restart/status", async () => {
    const h = createTestHarness();
    try {
      const { rawToken } = h.store.createMcpToken({
        name: "Approval Pass",
        scope: "approval-required",
      });

      for (const unit of [
        "ssh",
        "SSH.SERVICE",
        "sshd.socket",
        "docker.socket",
        "containerd",
        "tailscaled",
        "ufw",
        "systemd-journald",
        "systemd-networkd",
        "systemd-resolved",
        "networking",
        "vpsagent-runtime",
      ]) {
        for (const action of ["stop", "disable"]) {
          const res = await mcpCall(h.app, rawToken, "manage_service", {
            service: unit,
            action,
          });
          expect(res.isError, `expected ${action} ${unit} to be blocked`).toBe(
            true,
          );
          expect(res.text).toMatch(/protected system service/i);
        }
      }

      // None of those blocked attempts were queued for approval or executed
      expect(h.store.listApprovals()).toHaveLength(0);
      expect(h.getHostOpsCalled()).toBe(0);

      // status and restart remain allowed
      const statusRes = await mcpCall(h.app, rawToken, "manage_service", {
        service: "ssh",
        action: "status",
      });
      expect(statusRes.isError).toBe(false);

      const restartRes = await mcpCall(h.app, rawToken, "manage_service", {
        service: "ssh",
        action: "restart",
      });
      expect(restartRes.isError).toBe(false);
      expect(JSON.parse(restartRes.text).status).toBe("pending_approval");
    } finally {
      h.store.close();
      fs.rmSync(h.tmp, { recursive: true, force: true });
    }
  });

  it("applies the same app-lock filtering to MCP resources/read as to the matching tools", async () => {
    const h = createTestHarness();
    try {
      h.store.updateSetupState({
        claimed: true,
        domain: "vps.example.com",
        appsBaseDomain: "apps.example.com",
        acmeEmail: "owner-private@example.com",
        httpsActive: true,
        tlsStatus: "active",
        tailscaleDomain: "vps.tail123.ts.net",
        tailscaleServeEnabled: true,
      });

      h.store.upsertApp({
        slug: "blog",
        name: "Blog",
        sourceType: "image",
        image: "nginx:alpine",
        gitRepoUrl: null,
        gitBranch: null,
        dockerfilePath: "Dockerfile",
        domain: "blog.example.com",
        folderPath: path.join(h.appsRoot, "blog"),
        internalPort: 80,
        status: "running",
        cpuLimit: "0.5",
        memoryLimitMb: 256,
        companions: [],
      });
      h.store.upsertApp({
        slug: "billing",
        name: "Billing",
        sourceType: "image",
        image: "nginx:alpine",
        gitRepoUrl: null,
        gitBranch: null,
        dockerfilePath: "Dockerfile",
        domain: "billing.example.com",
        folderPath: path.join(h.appsRoot, "billing"),
        internalPort: 80,
        status: "running",
        cpuLimit: "0.5",
        memoryLimitMb: 256,
        companions: [],
      });

      h.store.createApproval({
        action: "restart_app",
        targetSlug: "blog",
        summary: "Restart blog",
        payload: { slug: "blog" },
        requestedBy: "Cursor",
        tokenScope: "approval-required",
        riskLevel: "low",
      });
      h.store.createApproval({
        action: "restart_app",
        targetSlug: "billing",
        summary: "Restart billing",
        payload: { slug: "billing" },
        requestedBy: "Cursor",
        tokenScope: "approval-required",
        riskLevel: "low",
      });
      h.store.createApproval({
        action: "run_host_command",
        targetSlug: null,
        summary: "Host command",
        payload: { command: "uptime" },
        requestedBy: "Cursor",
        tokenScope: "approval-required",
        riskLevel: "high",
      });

      h.store.recordAudit({
        actor: "user",
        action: "app.deploy",
        targetSlug: "blog",
        summary: "Deployed blog",
        riskLevel: "low",
      });
      h.store.recordAudit({
        actor: "user",
        action: "app.deploy",
        targetSlug: "billing",
        summary: "Deployed billing secret",
        riskLevel: "low",
      });
      h.store.recordAudit({
        actor: "user",
        action: "host.exec",
        targetSlug: null,
        summary: "Global server maintenance",
        riskLevel: "high",
      });

      const locked = h.store.createMcpToken({
        name: "Blog Only",
        scope: "read-only",
        allowedSlugs: ["blog"],
      });
      const unlocked = h.store.createMcpToken({
        name: "Full Viewer",
        scope: "read-only",
      });

      async function readResource(rawToken: string, uri: string) {
        const res = await h.app.request("https://vps.example.com/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${rawToken}`,
            host: "vps.example.com",
            "x-forwarded-proto": "https",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "resources/read",
            params: { uri },
          }),
        });
        expect(res.status).toBe(200);
        const rpc = (await res.json()) as {
          result: { contents: Array<{ uri: string; text: string }> };
        };
        return JSON.parse(rpc.result.contents[0]!.text) as Record<string, unknown>;
      }

      // 1. vpsagent://apps/list only returns blog for the app-locked pass
      const lockedAppsRes = await readResource(
        locked.rawToken,
        "vpsagent://apps/list",
      );
      const lockedAppSlugs = (
        lockedAppsRes.apps as Array<{ slug: string }>
      ).map((a) => a.slug);
      expect(lockedAppSlugs).toEqual(["blog"]);
      expect(JSON.stringify(lockedAppsRes)).not.toContain("billing");

      // 2. vpsagent://audit/recent only returns blog events for the app-locked pass
      const lockedAuditRes = await readResource(
        locked.rawToken,
        "vpsagent://audit/recent",
      );
      const lockedEvents = lockedAuditRes.events as Array<{
        targetSlug: string | null;
        summary: string;
      }>;
      expect(lockedEvents.length).toBeGreaterThan(0);
      expect(lockedEvents.every((e) => e.targetSlug === "blog")).toBe(true);
      expect(JSON.stringify(lockedAuditRes)).not.toContain("billing");
      expect(JSON.stringify(lockedAuditRes)).not.toContain(
        "Global server maintenance",
      );

      // 3. vpsagent://server/overview counts only blog apps & pending approvals, and omits private owner setup fields
      const lockedOverview = await readResource(
        locked.rawToken,
        "vpsagent://server/overview",
      );
      expect(lockedOverview.appCount).toBe(1);
      expect(lockedOverview.runningApps).toBe(1);
      expect(lockedOverview.pendingApprovals).toBe(1);
      expect(JSON.stringify(lockedOverview)).not.toContain(
        "owner-private@example.com",
      );
      expect(JSON.stringify(lockedOverview)).not.toContain("vps.tail123.ts.net");
      expect(JSON.stringify(lockedOverview)).not.toContain("billing");

      // 4. Unlocked pass still sees all apps, all approvals, all audit events, and full setup
      const unlockedAppsRes = await readResource(
        unlocked.rawToken,
        "vpsagent://apps/list",
      );
      expect(
        (unlockedAppsRes.apps as Array<{ slug: string }>)
          .map((a) => a.slug)
          .sort(),
      ).toEqual(["billing", "blog"]);

      const unlockedOverview = await readResource(
        unlocked.rawToken,
        "vpsagent://server/overview",
      );
      expect(unlockedOverview.appCount).toBe(2);
      expect(unlockedOverview.runningApps).toBe(2);
      expect(unlockedOverview.pendingApprovals).toBe(3);

      const unlockedAudit = await readResource(
        unlocked.rawToken,
        "vpsagent://audit/recent",
      );
      const unlockedSlugs = new Set(
        (unlockedAudit.events as Array<{ targetSlug: string | null }>).map(
          (e) => e.targetSlug,
        ),
      );
      expect(unlockedSlugs.has("blog")).toBe(true);
      expect(unlockedSlugs.has("billing")).toBe(true);
      expect(unlockedSlugs.has(null)).toBe(true);
    } finally {
      h.store.close();
      fs.rmSync(h.tmp, { recursive: true, force: true });
    }
  });

  it("blocks a read-only pass locked to blog from reading billing/data/customers.csv (directly or via symlinks) against the REAL Python Runtime Bridge, and hides billing from every list and history surface", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-real-scope-"));
    const appsRoot = path.join(tmp, "apps");
    const caddyAppsDir = path.join(tmp, "caddy", "apps.d");
    const caddyCoreDir = path.join(tmp, "caddy", "core.d");
    const blogDataDir = path.join(appsRoot, "blog", "data");
    const billingDataDir = path.join(appsRoot, "billing", "data");
    fs.mkdirSync(blogDataDir, { recursive: true });
    fs.mkdirSync(billingDataDir, { recursive: true });
    fs.mkdirSync(caddyAppsDir, { recursive: true });
    fs.mkdirSync(caddyCoreDir, { recursive: true });

    const blogPost = path.join(blogDataDir, "post.md");
    const billingCsv = path.join(billingDataDir, "customers.csv");
    fs.writeFileSync(blogPost, "# Public blog post\n", "utf8");
    fs.writeFileSync(
      billingCsv,
      "email,card_last4\nalice@billing.example,4242\n",
      "utf8",
    );

    // Place both a folder symlink and a file symlink inside blog/data pointing at billing
    const folderSymlink = path.join(blogDataDir, "billing-link");
    const fileSymlink = path.join(blogDataDir, "customers-link.csv");
    fs.symlinkSync(billingDataDir, folderSymlink);
    fs.symlinkSync(billingCsv, fileSymlink);

    const fakeDocker = path.join(tmp, "fake-docker");
    fs.writeFileSync(fakeDocker, "#!/usr/bin/env sh\nexit 0\n", "utf8");
    makeRunnable(fakeDocker);

    const runtimeToken = "real-scope-test-runtime-token-1234";
    const socketPath = path.join(tmp, "runtime.sock");
    const child = spawn(
      "python3",
      [
        RUNTIME_BRIDGE_SCRIPT,
        "--socket",
        socketPath,
        "--apps-root",
        appsRoot,
        "--caddy-apps-dir",
        caddyAppsDir,
        "--caddy-core-dir",
        caddyCoreDir,
        "--docker-bin",
        fakeDocker,
        "--runtime-token",
        runtimeToken,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    await new Promise<void>((resolve, reject) => {
      let out = "";
      let err = "";
      const timer = setTimeout(
        () => reject(new Error(`Bridge startup timeout: ${err}`)),
        8000,
      );
      child.stdout.on("data", (d: Buffer) => {
        out += d.toString("utf8");
        if (out.includes("LISTENING unix://")) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.stderr.on("data", (d: Buffer) => {
        err += d.toString("utf8");
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Bridge exited early (${code}): ${err}`));
      });
    });

    const store = new RegistryStore(":memory:");
    try {
      const bridge = new HttpRuntimeBridgeClient({ socketPath, runtimeToken });
      const { app } = createVpsAgentApp({
        store,
        bridge,
        appsRoot,
        sessionSecret: "real-scope-session-secret-32bytes",
        claimToken: "real-scope-claim-token",
        trustProxy: true,
        isLocalListener: false,
        defaultPeerIp: "172.18.0.2",
      });
      store.updateSetupState({
        claimed: true,
        domain: "vps.example.com",
        httpsActive: true,
        tlsStatus: "active",
      });

      for (const slug of ["blog", "billing"] as const) {
        store.upsertApp({
          slug,
          name: slug === "blog" ? "Blog" : "Billing",
          sourceType: "image",
          image: "nginx:alpine",
          gitRepoUrl: null,
          gitBranch: null,
          dockerfilePath: "Dockerfile",
          domain: `${slug}.example.com`,
          folderPath: path.join(appsRoot, slug),
          internalPort: 80,
          status: "running",
          cpuLimit: "0.5",
          memoryLimitMb: 256,
          companions: [],
        });
        store.createDeployment({
          slug,
          action: "deploy_app",
          actor: "user",
          sourceType: "image",
          domain: `${slug}.example.com`,
        });
        store.createApproval({
          action: "restart_app",
          targetSlug: slug,
          summary: `Restart ${slug}`,
          payload: { slug },
          requestedBy: "Cursor",
          tokenScope: "approval-required",
          riskLevel: "low",
        });
        store.recordAudit({
          actor: "user",
          action: "app.deploy",
          targetSlug: slug,
          summary: `Deployed ${slug}`,
          riskLevel: "low",
        });
      }

      const { rawToken } = store.createMcpToken({
        name: "Blog Read Only",
        scope: "read-only",
        allowedSlugs: ["blog"],
      });

      // 1. Direct read of billing/data/customers.csv is blocked
      const directRead = await mcpCall(app, rawToken, "read_file", {
        path: billingCsv,
      });
      expect(directRead.isError).toBe(true);
      expect(directRead.text).not.toContain("alice@billing.example");

      // 2. Symlink folder escape inside blog/data -> billing/data/customers.csv is blocked by REAL helper
      const viaFolderSymlink = await mcpCall(app, rawToken, "read_file", {
        path: path.join(folderSymlink, "customers.csv"),
      });
      expect(viaFolderSymlink.isError).toBe(true);
      expect(viaFolderSymlink.text).toMatch(/outside the allowed file scope/i);
      expect(viaFolderSymlink.text).not.toContain("alice@billing.example");

      // 3. Symlink file escape inside blog/data -> billing/data/customers.csv is blocked by REAL helper
      const viaFileSymlink = await mcpCall(app, rawToken, "read_file", {
        path: fileSymlink,
      });
      expect(viaFileSymlink.isError).toBe(true);
      expect(viaFileSymlink.text).toMatch(/outside the allowed file scope/i);
      expect(viaFileSymlink.text).not.toContain("alice@billing.example");

      // 4. Listing billing folder directly or through symlink is blocked
      for (const target of [billingDataDir, folderSymlink]) {
        const listRes = await mcpCall(app, rawToken, "list_files", {
          path: target,
        });
        expect(listRes.isError).toBe(true);
        expect(listRes.text).not.toContain("customers.csv");
      }

      // 5. Reading blog's own file succeeds through the REAL helper
      const ownRead = await mcpCall(app, rawToken, "read_file", {
        path: blogPost,
      });
      expect(ownRead.isError).toBe(false);
      expect(ownRead.text).toContain("Public blog post");

      // 6. billing must NOT appear in ANY list, overview, or history tool/resource
      const toolChecks = await Promise.all([
        mcpCall(app, rawToken, "list_apps", {}),
        mcpCall(app, rawToken, "list_deployments", {}),
        mcpCall(app, rawToken, "list_approvals", {}),
        mcpCall(app, rawToken, "get_audit_history", {}),
        mcpCall(app, rawToken, "get_host_health", {}),
        mcpCall(app, rawToken, "get_server_info", {}),
      ]);
      for (const res of toolChecks) {
        expect(res.isError).toBe(false);
        expect(res.text).not.toContain("billing");
      }

      for (const uri of [
        "vpsagent://apps/list",
        "vpsagent://audit/recent",
        "vpsagent://server/overview",
      ]) {
        const res = await app.request("https://vps.example.com/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${rawToken}`,
            host: "vps.example.com",
            "x-forwarded-proto": "https",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "resources/read",
            params: { uri },
          }),
        });
        expect(res.status).toBe(200);
        const text = await res.text();
        expect(text).not.toContain("billing");
      }
    } finally {
      store.close();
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
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("uses the host apps directory reported by the bridge on custom installs where host and container mount paths differ", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-custom-root-"));
    const store = new RegistryStore(":memory:");
    const readCalls: RuntimeReadFileInput[] = [];
    const listCalls: RuntimeListFilesInput[] = [];
    const customHostAppsRoot = "/data/vpsagent/apps";
    const containerMountAppsRoot = "/var/lib/vpsagent/apps";
    try {
      const bridge = {
        async health() {
          return {
            ok: true,
            service: "mock-bridge",
            hostAdminEnabled: false,
            appsRoot: customHostAppsRoot,
          };
        },
        async listHostFiles(input: RuntimeListFilesInput) {
          listCalls.push(input);
          return { path: input.path, entries: [], truncated: false };
        },
        async readHostFile(input: RuntimeReadFileInput) {
          readCalls.push(input);
          return {
            path: input.path,
            content: "from custom host root\n",
            sizeBytes: 22,
            totalLines: 1,
            startLine: 1,
            endLine: 1,
            truncated: false,
          };
        },
      } as unknown as RuntimeBridge;

      const { app } = createVpsAgentApp({
        store,
        bridge,
        appsRoot: containerMountAppsRoot,
        sessionSecret: "custom-root-session-secret-32-ok",
        claimToken: "custom-root-claim",
        trustProxy: true,
        isLocalListener: false,
        defaultPeerIp: "172.18.0.2",
      });
      store.updateSetupState({
        claimed: true,
        domain: "vps.example.com",
        httpsActive: true,
        tlsStatus: "active",
      });

      const locked = store.createMcpToken({
        name: "Blog Custom Root",
        scope: "read-only",
        allowedSlugs: ["blog"],
      });
      const unlockedRo = store.createMcpToken({
        name: "Unlocked RO Custom Root",
        scope: "read-only",
      });

      // Valid host paths under customHostAppsRoot succeed
      const okList = await mcpCall(app, locked.rawToken, "list_files", {
        path: `${customHostAppsRoot}/blog/data`,
      });
      expect(okList.isError).toBe(false);
      expect(listCalls.at(-1)?.restrictToSlugs).toEqual(["blog"]);

      const okRead = await mcpCall(app, locked.rawToken, "read_file", {
        path: `${customHostAppsRoot}/blog/data/post.md`,
      });
      expect(okRead.isError).toBe(false);
      expect(readCalls.at(-1)?.restrictToSlugs).toEqual(["blog"]);

      const okUnlockedRead = await mcpCall(app, unlockedRo.rawToken, "read_file", {
        path: `${customHostAppsRoot}/billing/data/info.txt`,
      });
      expect(okUnlockedRead.isError).toBe(false);
      expect(readCalls.at(-1)?.restrictToAppsRoot).toBe(true);

      // Disallowed app or container-only path is still rejected
      const deniedOtherApp = await mcpCall(app, locked.rawToken, "read_file", {
        path: `${customHostAppsRoot}/billing/data/customers.csv`,
      });
      expect(deniedOtherApp.isError).toBe(true);

      const deniedOutside = await mcpCall(app, unlockedRo.rawToken, "read_file", {
        path: "/srv/other/file.txt",
      });
      expect(deniedOutside.isError).toBe(true);
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("recognizes both configured symlinked host apps root and canonical bridge apps root", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-symlink-root-"));
    const configuredHostAppsRoot = "/var/lib/vpsagent/apps";
    const canonicalBridgeAppsRoot = "/mnt/storage/vpsagent/apps";
    const store = new RegistryStore(":memory:", {
      encryptionSecret: "symlink-root-encryption-secret",
    });
    try {
      const listCalls: RuntimeListFilesInput[] = [];
      const readCalls: RuntimeReadFileInput[] = [];
      const bridge = {
        async health() {
          return {
            ok: true,
            service: "mock-bridge",
            hostAdminEnabled: false,
            appsRoot: canonicalBridgeAppsRoot,
          };
        },
        async listHostFiles(input: RuntimeListFilesInput) {
          listCalls.push(input);
          return { path: input.path, entries: [], truncated: false };
        },
        async readHostFile(input: RuntimeReadFileInput) {
          readCalls.push(input);
          return {
            path: input.path,
            content: "hello from symlinked root\n",
            sizeBytes: 26,
            totalLines: 1,
            startLine: 1,
            endLine: 1,
            truncated: false,
          };
        },
      } as unknown as RuntimeBridge;

      const { app } = createVpsAgentApp({
        store,
        bridge,
        appsRoot: "/var/lib/vpsagent/apps",
        hostAppsRoot: configuredHostAppsRoot,
        sessionSecret: "symlink-root-session-secret-32-ok",
        claimToken: "symlink-root-claim",
        trustProxy: true,
        isLocalListener: false,
        defaultPeerIp: "172.18.0.2",
      });
      store.updateSetupState({
        claimed: true,
        domain: "vps.example.com",
        httpsActive: true,
        tlsStatus: "active",
      });

      const locked = store.createMcpToken({
        name: "Blog Symlink Pass",
        scope: "read-only",
        allowedSlugs: ["blog"],
      });
      const unlockedRo = store.createMcpToken({
        name: "Unlocked RO Symlink Pass",
        scope: "read-only",
      });

      // Both configured alias path and canonical realpath work, and restrictions are still forwarded
      const aliasRead = await mcpCall(app, locked.rawToken, "read_file", {
        path: `${configuredHostAppsRoot}/blog/index.html`,
      });
      expect(aliasRead.isError).toBe(false);
      expect(readCalls.at(-1)?.restrictToSlugs).toEqual(["blog"]);

      const canonicalRead = await mcpCall(app, locked.rawToken, "read_file", {
        path: `${canonicalBridgeAppsRoot}/blog/index.html`,
      });
      expect(canonicalRead.isError).toBe(false);
      expect(readCalls.at(-1)?.restrictToSlugs).toEqual(["blog"]);

      const aliasList = await mcpCall(app, unlockedRo.rawToken, "list_files", {
        path: `${configuredHostAppsRoot}/blog`,
      });
      expect(aliasList.isError).toBe(false);
      expect(listCalls.at(-1)?.restrictToAppsRoot).toBe(true);

      // Other apps remain blocked via both paths
      const deniedAliasOther = await mcpCall(app, locked.rawToken, "read_file", {
        path: `${configuredHostAppsRoot}/billing/secret.txt`,
      });
      expect(deniedAliasOther.isError).toBe(true);

      const deniedCanonicalOther = await mcpCall(app, locked.rawToken, "read_file", {
        path: `${canonicalBridgeAppsRoot}/billing/secret.txt`,
      });
      expect(deniedCanonicalOther.isError).toBe(true);
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
