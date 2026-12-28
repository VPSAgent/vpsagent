import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { serve } from "@hono/node-server";
import {
  HttpRuntimeBridgeClient,
  RegistryStore,
  type AppRecord,
  RuntimeBridgeError,
  type RuntimeBridge,
} from "@vpsagent/shared";
import { createVpsAgentApp } from "./app.js";
import { AppHealthAlerter, NotificationService } from "./notifications.js";

const ENCRYPTION_SECRET = "efficiency-test-encryption-secret-32b";

function seedApp(
  store: RegistryStore,
  slug: string,
  status: AppRecord["status"] = "running",
): AppRecord {
  return store.upsertApp({
    slug,
    name: slug,
    sourceType: "image",
    image: "nginxinc/nginx-unprivileged:alpine",
    gitRepoUrl: null,
    gitBranch: null,
    dockerfilePath: "Dockerfile",
    domain: null,
    folderPath: `/apps/${slug}`,
    internalPort: 8080,
    status,
    cpuLimit: "0.5",
    memoryLimitMb: 256,
    companions: [],
  });
}

/** Minimal bridge stub whose host Docker status query we can count and delay. */
function createCountingBridge(options?: {
  statusDelayMs?: number;
}): { bridge: RuntimeBridge; statusCalls: () => number } {
  let calls = 0;
  const delay = options?.statusDelayMs ?? 0;
  const bridge = {
    async health() {
      return { ok: true, service: "stub" };
    },
    async getHostStats() {
      return {
        metrics: {
          hostname: "stub",
          platform: "linux-x64",
          uptimeSeconds: 100,
          cpuCount: 1,
          loadAverage1m: 0.1,
          memoryTotalMb: 1024,
          memoryUsedMb: 256,
          memoryUsagePercent: 25,
          // Fixed timestamp so separate calls return identical metrics.
          collectedAt: "2026-01-01T00:00:00.000Z",
        },
        disk: {
          totalGb: 20,
          usedGb: 5,
          freeGb: 15,
          usedPercent: 25,
          mount: "/",
        },
      };
    },
    async getStatuses(slugs: string[]) {
      calls += 1;
      if (delay > 0) {
        await new Promise((r) => setTimeout(r, delay));
      }
      const out: Record<string, string> = {};
      for (const slug of slugs) out[slug] = "running";
      return out;
    },
  } as unknown as RuntimeBridge;
  return { bridge, statusCalls: () => calls };
}

describe("AppHealthAlerter idle gating & leak cleanup", () => {
  it("skips the Docker status sync while alerts are disabled, and syncs once enabled", async () => {
    const store = new RegistryStore(":memory:", {
      encryptionSecret: ENCRYPTION_SECRET,
    });
    try {
      seedApp(store, "demo");
      const { bridge, statusCalls } = createCountingBridge();
      const notifier = new NotificationService({
        store,
        fetchFn: async () => new Response("ok"),
      });

      // Default settings: channel "none" + disabled → zero Docker calls.
      const alerter = new AppHealthAlerter({
        store,
        bridge,
        notifier,
        pollIntervalMs: 20,
      });
      alerter.start();
      await new Promise((r) => setTimeout(r, 100));
      expect(statusCalls()).toBe(0);
      alerter.stop();

      // Enabled app-down alerts → the interval performs real syncs.
      store.updateNotificationSettings({
        enabled: true,
        channel: "webhook",
        webhookUrl: "https://hooks.example.com/alerts",
        notifyOnAppDown: true,
      });
      alerter.start();
      await new Promise((r) => setTimeout(r, 100));
      expect(statusCalls()).toBeGreaterThan(0);
      alerter.stop();

      // notifyOnAppDown=false alone is enough to gate again.
      store.updateNotificationSettings({ notifyOnAppDown: false });
      const before = statusCalls();
      alerter.start();
      await new Promise((r) => setTimeout(r, 100));
      expect(statusCalls()).toBe(before);
      alerter.stop();
    } finally {
      store.close();
    }
  });

  it("keeps direct checkOnce() working regardless of alert settings", async () => {
    const store = new RegistryStore(":memory:", {
      encryptionSecret: ENCRYPTION_SECRET,
    });
    try {
      seedApp(store, "demo");
      const { bridge, statusCalls } = createCountingBridge();
      const notifier = new NotificationService({
        store,
        fetchFn: async () => new Response("ok"),
      });
      const alerter = new AppHealthAlerter({ store, bridge, notifier });

      // Alerts disabled, but a direct checkOnce() still syncs and seeds.
      await alerter.checkOnce();
      await alerter.checkOnce();
      expect(statusCalls()).toBe(2);
    } finally {
      store.close();
    }
  });

  it("uses the injected syncApps callback and prunes per-slug alert state for deleted apps", async () => {
    const store = new RegistryStore(":memory:", {
      encryptionSecret: ENCRYPTION_SECRET,
    });
    try {
      seedApp(store, "demo");
      const { bridge, statusCalls } = createCountingBridge();
      const notifier = new NotificationService({
        store,
        fetchFn: async () => new Response("ok"),
      });

      let syncCalls = 0;
      const alerter = new AppHealthAlerter({
        store,
        bridge,
        notifier,
        syncApps: async () => {
          syncCalls += 1;
          return store.listApps();
        },
      });
      await alerter.checkOnce();
      await alerter.checkOnce();
      expect(syncCalls).toBe(2);
      // The custom callback replaces the default sync → bridge never queried.
      expect(statusCalls()).toBe(0);

      // Simulate a previously alerted app, then delete it and re-check:
      // every per-slug bookkeeping entry (including the cooldown map) must go.
      const internal = alerter as unknown as {
        lastAlertAtBySlug: Map<string, number>;
        lastStatusBySlug: Map<string, string>;
      };
      internal.lastAlertAtBySlug.set("demo", Date.now());
      internal.lastStatusBySlug.set("demo", "running");
      store.deleteApp("demo");
      await alerter.checkOnce();
      expect(internal.lastAlertAtBySlug.has("demo")).toBe(false);
      expect(internal.lastStatusBySlug.has("demo")).toBe(false);
    } finally {
      store.close();
    }
  });
});

function createHarness(bridge: RuntimeBridge) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-eff-"));
  const store = new RegistryStore(path.join(tmp, "registry.db"), {
    encryptionSecret: ENCRYPTION_SECRET,
  });
  const claimToken = "efficiency-claim-token";
  const { app } = createVpsAgentApp({
    store,
    bridge,
    appsRoot: tmp,
    sessionSecret: "efficiency-session-secret-32-bytes",
    claimToken,
    trustProxy: true,
    isLocalListener: false,
    defaultPeerIp: "172.18.0.2",
  });
  return { tmp, store, app, claimToken };
}

async function claimOwnerSession(
  app: ReturnType<typeof createVpsAgentApp>["app"],
  store: RegistryStore,
  claimToken: string,
): Promise<string> {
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
  return claimRes.headers.get("set-cookie")!.split(";")[0]!;
}

const ownerPost = (cookie: string) => ({
  method: "POST" as const,
  headers: {
    "content-type": "application/json",
    cookie,
    host: "vps.example.com",
    origin: "https://vps.example.com",
    "x-forwarded-proto": "https",
  },
});

describe("Streaming backup endpoints", () => {
  it("streams app backups through the bridge without buffering (fallback preserved)", async () => {
    const { bridge } = createCountingBridge();
    const streamedBytes = new Uint8Array(256 * 1024).fill(9);
    (bridge as unknown as Record<string, unknown>).downloadAppBackupStream =
      async () => ({
        filename: "demo-backup.tar.gz",
        contentType: "application/gzip",
        stream: new ReadableStream<Uint8Array>({
          start(controller) {
            // Chunked like a real socket transfer, not one big enqueue.
            const chunkSize = 16 * 1024;
            for (let i = 0; i < streamedBytes.length; i += chunkSize) {
              controller.enqueue(streamedBytes.subarray(i, i + chunkSize));
            }
            controller.close();
          },
        }),
      });

    const { tmp, store, app, claimToken } = createHarness(bridge);
    try {
      seedApp(store, "demo");
      const cookie = await claimOwnerSession(app, store, claimToken);

      const res = await app.request(
        "https://vps.example.com/api/apps/demo/backup",
        ownerPost(cookie),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/gzip");
      expect(res.headers.get("x-vpsagent-backup-filename")).toBe(
        "demo-backup.tar.gz",
      );
      expect(res.headers.get("cache-control")).toBe("no-store");
      const body = new Uint8Array(await res.arrayBuffer());
      expect(body.byteLength).toBe(streamedBytes.length);
      expect(body).toEqual(streamedBytes);

      const audits = store.listAuditEvents({ limit: 5 });
      expect(
        audits.some(
          (a) =>
            a.action === "app.backup_downloaded" &&
            a.summary.includes("demo-backup.tar.gz"),
        ),
      ).toBe(true);
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("falls back to the buffered bridge method when streaming is unavailable", async () => {
    const { bridge } = createCountingBridge();
    const buffered = new Uint8Array([1, 2, 3, 4, 5]);
    (bridge as unknown as Record<string, unknown>).downloadAppBackup =
      async () => ({
        filename: "legacy.tar.gz",
        contentType: "application/gzip",
        bytes: buffered,
        sizeBytes: buffered.byteLength,
      });

    const { tmp, store, app, claimToken } = createHarness(bridge);
    try {
      seedApp(store, "demo");
      const cookie = await claimOwnerSession(app, store, claimToken);

      const res = await app.request(
        "https://vps.example.com/api/apps/demo/backup",
        ownerPost(cookie),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("x-vpsagent-backup-filename")).toBe("legacy.tar.gz");
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(buffered);
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("streams core backups and preserves the filename header", async () => {
    const { bridge } = createCountingBridge();
    (bridge as unknown as Record<string, unknown>).downloadCoreBackupStream =
      async () => ({
        filename: "vpsagent-core.tar.gz",
        contentType: "application/gzip",
        stream: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("core-bytes"));
            controller.close();
          },
        }),
      });

    const { tmp, store, app, claimToken } = createHarness(bridge);
    try {
      const cookie = await claimOwnerSession(app, store, claimToken);
      const res = await app.request(
        "https://vps.example.com/api/system/backup",
        ownerPost(cookie),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("x-vpsagent-backup-filename")).toBe(
        "vpsagent-core.tar.gz",
      );
      expect(await res.text()).toBe("core-bytes");
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("returns a 502 error (never a fake 200 empty body) when the bridge stream errors before its first chunk", async () => {
    const { bridge } = createCountingBridge();
    (bridge as unknown as Record<string, unknown>).downloadAppBackupStream =
      async () => ({
        filename: "boom.tar.gz",
        contentType: "application/gzip",
        stream: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(
              new RuntimeBridgeError(
                502,
                "Bridge stream failed before producing any data.",
              ),
            );
          },
        }),
      });

    const { tmp, store, app, claimToken } = createHarness(bridge);
    try {
      seedApp(store, "demo");
      const cookie = await claimOwnerSession(app, store, claimToken);

      const res = await app.request(
        "https://vps.example.com/api/apps/demo/backup",
        ownerPost(cookie),
      );
      // The pre-read turns a stream that dies before its first chunk into a
      // proper error status instead of `200` with `Content-Length: 0`.
      expect(res.status).toBe(502);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain("Bridge stream failed");
      expect(res.headers.get("x-vpsagent-backup-filename")).toBeNull();

      // No audit event may claim a completed download.
      const audits = store.listAuditEvents({ limit: 5 });
      expect(
        audits.some((a) => a.action === "app.backup_downloaded"),
      ).toBe(false);
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("forwards contentLength as the response content-length and surfaces mid-stream failures as body errors, not clean EOF", async () => {
    const { bridge } = createCountingBridge();
    const firstChunk = new Uint8Array(16 * 1024).fill(7);
    let pulls = 0;
    (bridge as unknown as Record<string, unknown>).downloadAppBackupStream =
      async () => ({
        filename: "partial.tar.gz",
        contentType: "application/gzip",
        contentLength: 64 * 1024,
        stream: new ReadableStream<Uint8Array>({
          pull(controller) {
            pulls += 1;
            if (pulls === 1) {
              controller.enqueue(firstChunk);
            } else {
              controller.error(
                new RuntimeBridgeError(
                  504,
                  "Bridge stream stalled mid-transfer.",
                ),
              );
            }
          },
        }),
      });

    const { tmp, store, app, claimToken } = createHarness(bridge);
    try {
      seedApp(store, "demo");
      const cookie = await claimOwnerSession(app, store, claimToken);

      const res = await app.request(
        "https://vps.example.com/api/apps/demo/backup",
        ownerPost(cookie),
      );
      // The first chunk was produced, so the download response starts as 200
      // with the full declared length; the mid-stream failure must then make
      // the body read error (a content-length mismatch), never resolve as a
      // complete-looking EOF.
      expect(res.status).toBe(200);
      expect(res.headers.get("content-length")).toBe(String(64 * 1024));
      await expect(res.arrayBuffer()).rejects.toThrow(/stalled mid-transfer/);
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("serves the 502 error (not 200 Content-Length: 0) over a real @hono/node-server loopback when the stream errors before its first chunk", async () => {
    const { bridge } = createCountingBridge();
    (bridge as unknown as Record<string, unknown>).downloadAppBackupStream =
      async () => ({
        filename: "boom.tar.gz",
        contentType: "application/gzip",
        stream: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(
              new RuntimeBridgeError(
                502,
                "Bridge stream failed before producing any data.",
              ),
            );
          },
        }),
      });

    const { tmp, store, app, claimToken } = createHarness(bridge);
    const server = serve({
      fetch: app.fetch,
      port: 0,
      hostname: "127.0.0.1",
    });
    try {
      seedApp(store, "demo");
      const cookie = await claimOwnerSession(app, store, claimToken);
      const port = (server.address() as AddressInfo).port;

      const res = await fetch(`http://127.0.0.1:${port}/api/apps/demo/backup`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: `http://127.0.0.1:${port}`,
          cookie,
        },
      });
      // Through the real node server the client must see the error status,
      // never a valid-looking `200` with `Content-Length: 0`.
      expect(res.status).toBe(502);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain("Bridge stream failed");
    } finally {
      const closed = new Promise<void>((resolve) =>
        server.close(() => resolve()),
      );
      (server as http.Server).closeAllConnections();
      await closed;
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("propagates client disconnect before bridge headers so abandoned backups close the bridge connection", async () => {
    let resolveBridgeSeen!: () => void;
    const bridgeSeen = new Promise<void>((r) => {
      resolveBridgeSeen = r;
    });
    let resolveBridgeClosed!: () => void;
    const bridgeClosed = new Promise<void>((r) => {
      resolveBridgeClosed = r;
    });

    // Mock bridge HTTP server that stalls during archive generation (never
    // sending headers) until the client aborts and tears down the socket.
    const bridgeServer = http.createServer((req, res) => {
      req.resume();
      req.on("close", () => {
        if (!res.writableEnded) {
          resolveBridgeClosed();
        }
      });
      res.on("close", () => {
        if (!res.writableEnded) {
          resolveBridgeClosed();
        }
      });
      resolveBridgeSeen();
    });

    await new Promise<void>((resolve) =>
      bridgeServer.listen(0, "127.0.0.1", () => resolve()),
    );
    const bridgePort = (bridgeServer.address() as AddressInfo).port;
    const realBridge = new HttpRuntimeBridgeClient({
      baseUrl: `http://127.0.0.1:${bridgePort}`,
    });

    const { tmp, store, app, claimToken } = createHarness(realBridge);
    const apiServer = serve({
      fetch: app.fetch,
      port: 0,
      hostname: "127.0.0.1",
    });

    try {
      seedApp(store, "demo");
      const cookie = await claimOwnerSession(app, store, claimToken);
      const apiPort = (apiServer.address() as AddressInfo).port;

      const ac = new AbortController();
      const pendingFetch = fetch(
        `http://127.0.0.1:${apiPort}/api/apps/demo/backup`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: `http://127.0.0.1:${apiPort}`,
            cookie,
          },
          signal: ac.signal,
        },
      ).catch(() => {
        // Expected abort error.
      });

      await bridgeSeen;
      // Disconnect the browser-facing request while the bridge is still
      // preparing the archive; the bridge-side socket must close promptly.
      ac.abort();
      await pendingFetch;

      await Promise.race([
        bridgeClosed,
        new Promise<never>((_, reject) =>
          setTimeout(
            () =>
              reject(
                new Error(
                  "Timed out waiting for bridge connection to close after client disconnect.",
                ),
              ),
            3_000,
          ),
        ),
      ]);
    } finally {
      realBridge.close();
      await new Promise<void>((resolve) => {
        apiServer.close(() => resolve());
        (apiServer as http.Server).closeAllConnections();
      });
      await new Promise<void>((resolve) => {
        bridgeServer.close(() => resolve());
        bridgeServer.closeAllConnections();
      });
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("GET /api/metrics?light=1", () => {
  it("returns the same shape with empty apps/approvals and skips execution reviews", async () => {
    const { bridge } = createCountingBridge();
    const { tmp, store, app, claimToken } = createHarness(bridge);

    try {
      const cookieHeader = await claimOwnerSession(app, store, claimToken);

      seedApp(store, "demo");
      const { record } = store.createMcpToken({
        name: "Agent",
        scope: "approval-required",
      });
      store.createApproval({
        action: "run_host_command",
        summary: "Run a secret command",
        payload: { command: "echo sk-secret-value-12345" },
        executionPayload: { command: "echo sk-secret-value-12345" },
        requestedBy: record.name,
        tokenId: record.id,
        tokenScope: record.scope,
      });

      const ownerGet = {
        headers: {
          cookie: cookieHeader,
          host: "vps.example.com",
          "x-forwarded-proto": "https",
        },
      };

      // Default: full payload with apps, approvals, and exact execution review.
      const fullRes = await app.request(
        "https://vps.example.com/api/metrics",
        ownerGet,
      );
      expect(fullRes.status).toBe(200);
      const full = (await fullRes.json()) as {
        metrics: { hostname: string };
        disk: { totalGb: number };
        telemetryHistory: unknown[];
        insights: unknown;
        apps: Array<{ slug: string }>;
        approvals: Array<{ id: string; executionReview?: { text: string } }>;
        pendingApprovals: number;
      };
      expect(full.apps.map((a) => a.slug)).toEqual(["demo"]);
      expect(full.approvals).toHaveLength(1);
      expect(full.approvals[0]!.executionReview?.text).toBe(
        "echo sk-secret-value-12345",
      );
      expect(full.pendingApprovals).toBe(1);

      // Light: same shape, empty apps/approvals, no review CPU.
      const lightRes = await app.request(
        "https://vps.example.com/api/metrics?light=1",
        ownerGet,
      );
      expect(lightRes.status).toBe(200);
      const light = (await lightRes.json()) as {
        ok: boolean;
        metrics: { hostname: string };
        disk: { totalGb: number };
        telemetryHistory: unknown[];
        insights: unknown;
        apps: unknown[];
        approvals: unknown[];
        pendingApprovals: number;
      };
      expect(light.ok).toBe(true);
      expect(light.metrics).toEqual(full.metrics);
      expect(light.disk).toEqual(full.disk);
      expect(light.telemetryHistory).toEqual(full.telemetryHistory);
      expect(light.insights).toEqual(full.insights);
      expect(light.apps).toEqual([]);
      expect(light.approvals).toEqual([]);
      expect(light.pendingApprovals).toBe(1);
      expect(JSON.stringify(light).includes("sk-secret-value-12345")).toBe(
        false,
      );
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("MCP gateway syncAppStatuses singleflight", () => {
  it("shares one host Docker status query across concurrent list_apps calls", async () => {
    const { bridge, statusCalls } = createCountingBridge({
      statusDelayMs: 40,
    });
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-eff-"));
    const store = new RegistryStore(path.join(tmp, "registry.db"), {
      encryptionSecret: ENCRYPTION_SECRET,
    });
    try {
      const { app } = createVpsAgentApp({
        store,
        bridge,
        appsRoot: tmp,
        sessionSecret: "efficiency-session-secret-32-bytes",
        isLocalListener: true,
      });
      seedApp(store, "demo");
      const { rawToken } = store.createMcpToken({
        name: "SpeedAgent",
        scope: "read-only",
      });

      const mcpCall = async () => {
        const res = await app.request("http://127.0.0.1:3002/mcp", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${rawToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "list_apps", arguments: {} },
          }),
        });
        expect(res.status).toBe(200);
        const rpc = (await res.json()) as {
          result: { content: Array<{ text: string }>; isError?: boolean };
        };
        expect(rpc.result.isError).toBeFalsy();
        return rpc.result.content[0]?.text ?? "";
      };

      // Two concurrent calls overlap on the slow status query → one sync.
      const [a, b] = await Promise.all([mcpCall(), mcpCall()]);
      expect(a).toContain("demo");
      expect(b).toContain("demo");
      expect(statusCalls()).toBe(1);

      // A later sequential call gets a fresh sync (no staleness window).
      await mcpCall();
      expect(statusCalls()).toBe(2);
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Audit performance & security hardening", () => {
  it("supports zstd JSON compression, incremental telemetry polls, and Cache-Control: no-store", async () => {
    const { bridge } = createCountingBridge();
    const { tmp, store, app, claimToken } = createHarness(bridge);
    try {
      const cookie = await claimOwnerSession(app, store, claimToken);
      const ownerGet = (extraHeaders: Record<string, string> = {}) => ({
        headers: {
          cookie,
          host: "vps.example.com",
          "x-forwarded-proto": "https",
          ...extraHeaders,
        },
      });

      // Seed enough apps so /api/apps exceeds 1 KiB and triggers compression
      for (let i = 0; i < 6; i += 1) {
        seedApp(store, `app-${i}`);
      }
      const zstdRes = await app.request(
        "https://vps.example.com/api/apps",
        ownerGet({ "accept-encoding": "zstd, gzip" }),
      );
      expect(zstdRes.status).toBe(200);
      expect(zstdRes.headers.get("content-encoding")).toBe("zstd");

      // history=0 skips sending the 60-point telemetryHistory on live light polls
      const lightNoHist = await app.request(
        "https://vps.example.com/api/metrics?light=1&history=0",
        ownerGet(),
      );
      expect(lightNoHist.status).toBe(200);
      const lightJson = (await lightNoHist.json()) as { telemetryHistory: unknown[] };
      expect(lightJson.telemetryHistory).toEqual([]);

      // Sensitive authenticated endpoints return Cache-Control: no-store
      const sessionRes = await app.request(
        "https://vps.example.com/api/auth/session",
        ownerGet(),
      );
      expect(sessionRes.headers.get("cache-control")).toBe("no-store");

      const approvalsRes = await app.request(
        "https://vps.example.com/api/approvals",
        ownerGet(),
      );
      expect(approvalsRes.headers.get("cache-control")).toBe("no-store");
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("hides private server metadata from unauthenticated /api/auth/session once claimed and scopes get_setup_status for app-locked passes", async () => {
    const { bridge } = createCountingBridge();
    const { tmp, store, app, claimToken } = createHarness(bridge);
    try {
      await claimOwnerSession(app, store, claimToken);
      store.updateSetupState({
        domain: "vps.example.com",
        acmeEmail: "owner@example.com",
        tailscaleDomain: "node.tailnet.ts.net",
        tailscaleServeEnabled: true,
        appsBaseDomain: "apps.example.com",
      });

      const anonRes = await app.request("https://vps.example.com/api/auth/session", {
        headers: { host: "vps.example.com", "x-forwarded-proto": "https" },
      });
      expect(anonRes.status).toBe(200);
      const anonJson = (await anonRes.json()) as {
        claimed: boolean;
        authenticated: boolean;
        publicIp: string | null;
        setup: {
          domain: string | null;
          acmeEmail: string | null;
          tailscaleDomain: string | null;
          appsBaseDomain: string | null;
        };
      };
      expect(anonJson.claimed).toBe(true);
      expect(anonJson.authenticated).toBe(false);
      expect(anonJson.publicIp).toBeNull();
      expect(anonJson.setup.tailscaleDomain).toBeNull();
      expect(anonJson.setup.acmeEmail).toBeNull();
      expect(anonJson.setup.appsBaseDomain).toBeNull();

      // App-locked MCP pass calling get_setup_status does not receive tailscaleDomain or acmeEmail
      seedApp(store, "demo");
      const { rawToken } = store.createMcpToken({
        name: "Scoped",
        scope: "read-only",
        allowedSlugs: ["demo"],
      });
      const mcpRes = await app.request("https://vps.example.com/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${rawToken}`,
          "Content-Type": "application/json",
          host: "vps.example.com",
          "x-forwarded-proto": "https",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_setup_status", arguments: {} },
        }),
      });
      expect(mcpRes.status).toBe(200);
      const rpc = (await mcpRes.json()) as {
        result: { content: Array<{ text: string }> };
      };
      const payload = JSON.parse(rpc.result.content[0]!.text) as {
        setup: { acmeEmail: string | null; tailscaleDomain: string | null };
        tailscale: unknown;
      };
      expect(payload.setup.acmeEmail).toBeNull();
      expect(payload.setup.tailscaleDomain).toBeNull();
      expect(payload.tailscale).toBeNull();
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
