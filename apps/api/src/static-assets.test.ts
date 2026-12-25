import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RegistryStore, type RuntimeBridge } from "@vpsagent/shared";
import { createVpsAgentApp } from "./app.js";

function createStubBridge(): RuntimeBridge {
  return {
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
          collectedAt: new Date().toISOString(),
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
    async lifecycle(slug) {
      return { slug, status: "running" };
    },
    async buildGitImage() {
      throw new Error("not used");
    },
    async getLogs() {
      return [];
    },
    async routeCaddy(input) {
      return { ok: true, slug: input.slug, domain: input.domain, routed: Boolean(input.domain) };
    },
    async routeCoreDomain(input) {
      return {
        ok: true,
        domain: input.domain,
        acmeEmail: input.acmeEmail ?? null,
        httpsActive: false,
        tlsStatus: "inactive",
        tlsError: null,
      };
    },
    async removeWorkload(slug) {
      return { ok: true, slug };
    },
    async getStatuses() {
      return {};
    },
    async inspectWorkload() {
      throw new Error("not used");
    },
    async waitForReadiness() {
      throw new Error("not used");
    },
    async execInApp() {
      throw new Error("not used");
    },
    async runHostCommand() {
      throw new Error("not used");
    },
    async listHostFiles() {
      throw new Error("not used");
    },
    async readHostFile() {
      throw new Error("not used");
    },
    async writeHostFile() {
      throw new Error("not used");
    },
    async deleteHostFile() {
      throw new Error("not used");
    },
    async listHostServices() {
      throw new Error("not used");
    },
    async manageHostService() {
      throw new Error("not used");
    },
    async dockerCleanup() {
      throw new Error("not used");
    },
  };
}

describe("Static dashboard asset serving optimization", () => {
  let tmpDir: string;
  let store: RegistryStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-static-"));
    fs.mkdirSync(path.join(tmpDir, "assets"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, "index.html"),
      "<!doctype html><html><body>VPSAgent</body></html>",
      "utf8",
    );
    fs.writeFileSync(
      path.join(tmpDir, "assets", "app-abc123.js"),
      `console.log("${"x".repeat(4096)}");`,
      "utf8",
    );
    store = new RegistryStore(":memory:", {
      encryptionSecret: "test-encryption-secret-32-bytes-long",
    });
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("serves hashed assets with immutable Cache-Control, ETag 304, and gzip compression", async () => {
    const { app } = createVpsAgentApp({
      store,
      bridge: createStubBridge(),
      appsRoot: path.join(tmpDir, "apps"),
      sessionSecret: "test-session-secret-32-bytes-long",
      webDistDir: tmpDir,
    });

    // 1. index.html gets no-cache and ETag
    const indexRes = await app.request("/");
    expect(indexRes.status).toBe(200);
    expect(indexRes.headers.get("cache-control")).toBe("no-cache");
    const indexEtag = indexRes.headers.get("etag");
    expect(indexEtag).toBeTruthy();

    const index304 = await app.request("/", {
      headers: { "If-None-Match": indexEtag! },
    });
    expect(index304.status).toBe(304);

    // 2. Hashed JS asset gets immutable cache + gzip when requested
    const jsGzipRes = await app.request("/assets/app-abc123.js", {
      headers: { "Accept-Encoding": "gzip, deflate" },
    });
    expect(jsGzipRes.status).toBe(200);
    expect(jsGzipRes.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(jsGzipRes.headers.get("content-encoding")).toBe("gzip");
    expect(jsGzipRes.headers.get("vary")).toBe("Accept-Encoding");
    const decompressed = zlib
      .gunzipSync(Buffer.from(await jsGzipRes.arrayBuffer()))
      .toString("utf8");
    expect(decompressed).toContain("console.log(");
    expect(decompressed.length).toBeGreaterThan(4000);

    // 3. Plain non-gzip fallback decompresses on demand cleanly
    const jsPlainRes = await app.request("/assets/app-abc123.js");
    expect(jsPlainRes.status).toBe(200);
    expect(jsPlainRes.headers.get("content-encoding")).toBeNull();
    expect(await jsPlainRes.text()).toBe(decompressed);

    // 4. Revalidating with ETag returns 304
    const jsEtag = jsGzipRes.headers.get("etag");
    expect(jsEtag).toBeTruthy();
    const js304 = await app.request("/assets/app-abc123.js", {
      headers: { "If-None-Match": jsEtag! },
    });
    expect(js304.status).toBe(304);

    // 5. Explicit gzip refusal (q=0) returns uncompressed body + Vary: Accept-Encoding
    const refusedStatic = await app.request("/assets/app-abc123.js", {
      headers: { "Accept-Encoding": "gzip;q=0, identity" },
    });
    expect(refusedStatic.status).toBe(200);
    expect(refusedStatic.headers.get("content-encoding")).toBeNull();
    expect(refusedStatic.headers.get("vary")).toBe("Accept-Encoding");
    expect(await refusedStatic.text()).toBe(decompressed);

    const refusedWithWildcard = await app.request("/assets/app-abc123.js", {
      headers: { "Accept-Encoding": "gzip;q=0, *" },
    });
    expect(refusedWithWildcard.status).toBe(200);
    expect(refusedWithWildcard.headers.get("content-encoding")).toBeNull();
    expect(refusedWithWildcard.headers.get("vary")).toBe("Accept-Encoding");
  });

  it("serves pre-compressed brotli when preferred over gzip with quality-weighted Accept-Encoding", async () => {
    const { app } = createVpsAgentApp({
      store,
      bridge: createStubBridge(),
      appsRoot: path.join(tmpDir, "apps"),
      sessionSecret: "test-session-secret-32-bytes-long",
      webDistDir: tmpDir,
    });

    // 1. Brotli accepted → served with Content-Encoding: br
    const brRes = await app.request("/assets/app-abc123.js", {
      headers: { "Accept-Encoding": "br, gzip" },
    });
    expect(brRes.status).toBe(200);
    expect(brRes.headers.get("content-encoding")).toBe("br");
    expect(brRes.headers.get("vary")).toBe("Accept-Encoding");
    const brDecompressed = zlib
      .brotliDecompressSync(Buffer.from(await brRes.arrayBuffer()))
      .toString("utf8");
    expect(brDecompressed).toContain("console.log(");
    expect(brDecompressed.length).toBeGreaterThan(4000);

    // 2. Higher-weighted gzip wins over lower-weighted brotli
    const gzPreferred = await app.request("/assets/app-abc123.js", {
      headers: { "Accept-Encoding": "gzip;q=1.0, br;q=0.5" },
    });
    expect(gzPreferred.headers.get("content-encoding")).toBe("gzip");
    expect(
      zlib.gunzipSync(Buffer.from(await gzPreferred.arrayBuffer())).toString("utf8"),
    ).toBe(brDecompressed);

    // 3. Explicit br;q=0 refusal falls back to gzip
    const brRefused = await app.request("/assets/app-abc123.js", {
      headers: { "Accept-Encoding": "gzip, br;q=0" },
    });
    expect(brRefused.headers.get("content-encoding")).toBe("gzip");

    // 4. No Accept-Encoding → identity body, decompressed on demand
    const plainRes = await app.request("/assets/app-abc123.js");
    expect(plainRes.status).toBe(200);
    expect(plainRes.headers.get("content-encoding")).toBeNull();
    expect(await plainRes.text()).toBe(brDecompressed);
  });

  it("serves build-time pre-compressed .br and .gz sidecar files directly", async () => {
    const assetPath = path.join(tmpDir, "assets", "sidecar-1234.js");
    const source = `export const payload = "${"a".repeat(2048)}";`;
    const preBr = zlib.brotliCompressSync(Buffer.from(source, "utf8"), {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 },
    });
    const preGz = zlib.gzipSync(Buffer.from(source, "utf8"), { level: 9 });
    fs.writeFileSync(assetPath, source, "utf8");
    fs.writeFileSync(`${assetPath}.br`, preBr);
    fs.writeFileSync(`${assetPath}.gz`, preGz);

    const { app } = createVpsAgentApp({
      store,
      bridge: createStubBridge(),
      appsRoot: path.join(tmpDir, "apps"),
      sessionSecret: "test-session-secret-32-bytes-long",
      webDistDir: tmpDir,
    });

    const brRes = await app.request("/assets/sidecar-1234.js", {
      headers: { "Accept-Encoding": "br, gzip" },
    });
    expect(brRes.status).toBe(200);
    expect(brRes.headers.get("content-encoding")).toBe("br");
    expect(Buffer.from(await brRes.arrayBuffer())).toEqual(preBr);

    const gzRes = await app.request("/assets/sidecar-1234.js", {
      headers: { "Accept-Encoding": "gzip" },
    });
    expect(gzRes.status).toBe(200);
    expect(gzRes.headers.get("content-encoding")).toBe("gzip");
    expect(Buffer.from(await gzRes.arrayBuffer())).toEqual(preGz);
  });

  it("compresses large JSON/MCP responses with gzip and wakes wait_for_approval immediately", async () => {
    store.updateSetupState({ claimed: true, claimedAt: new Date().toISOString() });
    const { record: token, rawToken } = store.createMcpToken({
      name: "SpeedAgent",
      scope: "approval-required",
    });

    const { app } = createVpsAgentApp({
      store,
      bridge: createStubBridge(),
      appsRoot: path.join(tmpDir, "apps"),
      sessionSecret: "test-session-secret-32-bytes-long",
      isLocalListener: true,
    });

    // 1. MCP tools/list (~18 KB) compresses with gzip when requested
    const toolsRes = await app.request("http://127.0.0.1:3002/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rawToken}`,
        "Content-Type": "application/json",
        "Accept-Encoding": "gzip",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(toolsRes.status).toBe(200);
    expect(toolsRes.headers.get("content-encoding")).toBe("gzip");
    expect(toolsRes.headers.get("vary")).toContain("Accept-Encoding");
    const gzBytes = Buffer.from(await toolsRes.arrayBuffer());
    const rawJson = zlib.gunzipSync(gzBytes).toString("utf8");
    expect(gzBytes.length).toBeLessThan(rawJson.length * 0.4);
    expect(JSON.parse(rawJson).result.tools.length).toBeGreaterThan(10);

    // 1b. Explicit gzip refusal (gzip;q=0, identity) returns uncompressed JSON with Vary: Accept-Encoding
    const refusedJsonRes = await app.request("http://127.0.0.1:3002/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rawToken}`,
        "Content-Type": "application/json",
        "Accept-Encoding": "gzip;q=0, identity",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/list" }),
    });
    expect(refusedJsonRes.status).toBe(200);
    expect(refusedJsonRes.headers.get("content-encoding")).toBeNull();
    expect(refusedJsonRes.headers.get("vary")).toContain("Accept-Encoding");
    const plainTools = (await refusedJsonRes.json()) as {
      result: { tools: unknown[] };
    };
    expect(plainTools.result.tools.length).toBeGreaterThan(10);

    // 2. Event-driven wait_for_approval wakes up immediately without 400ms polling delay
    const apr = store.createApproval({
      action: "restart_app",
      targetSlug: "demo-app",
      summary: "Restart demo-app",
      payload: { slug: "demo-app" },
      requestedBy: token.name,
      tokenId: token.id,
      tokenScope: token.scope,
    });

    const startedAt = Date.now();
    setTimeout(() => {
      store.decideApproval(apr.id, "rejected", "owner", "Not now");
    }, 25);

    const waitRes = await app.request("http://127.0.0.1:3002/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rawToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "wait_for_approval",
          arguments: { approvalId: apr.id, timeoutSeconds: 5 },
        },
      }),
    });
    const elapsedMs = Date.now() - startedAt;
    expect(waitRes.status).toBe(200);
    const waitBody = (await waitRes.json()) as {
      result: { content: Array<{ text: string }> };
    };
    const outcome = JSON.parse(waitBody.result.content[0]!.text) as {
      done: boolean;
      status: string;
    };
    expect(outcome.done).toBe(true);
    expect(outcome.status).toBe("rejected");
    // Woke up well below the old 400ms polling interval!
    expect(elapsedMs).toBeLessThan(350);
  });

  it("returns exact pendingApprovals total across overview, metrics, and approvals when >50 pending sit behind 100 newer decisions", async () => {
    store.updateSetupState({ claimed: true, claimedAt: new Date().toISOString() });
    const { record: token } = store.createMcpToken({
      name: "QueueAgent",
      scope: "approval-required",
    });

    // Seed 51 pending approvals first, then 100 newer decided approvals
    for (let i = 0; i < 51; i += 1) {
      store.createApproval({
        action: "restart_app",
        targetSlug: "demo-app",
        summary: `Pending restart ${i}`,
        payload: { slug: "demo-app" },
        requestedBy: token.name,
        tokenId: token.id,
        tokenScope: token.scope,
      });
    }
    for (let i = 0; i < 100; i += 1) {
      const apr = store.createApproval({
        action: "restart_app",
        targetSlug: "demo-app",
        summary: `Decided restart ${i}`,
        payload: { slug: "demo-app" },
        requestedBy: token.name,
        tokenId: token.id,
        tokenScope: token.scope,
      });
      store.decideApproval(apr.id, "rejected", "owner", "Older batch");
    }

    const { app, sessions } = createVpsAgentApp({
      store,
      bridge: createStubBridge(),
      appsRoot: path.join(tmpDir, "apps"),
      sessionSecret: "test-session-secret-32-bytes-long",
      isLocalListener: true,
    });
    const sessionToken = sessions.createSessionToken();
    const authHeaders = {
      Cookie: `vpsagent_session=${encodeURIComponent(sessionToken)}`,
    };

    const [ovRes, metRes, apprRes] = await Promise.all([
      app.request("http://127.0.0.1:3002/api/overview", { headers: authHeaders }),
      app.request("http://127.0.0.1:3002/api/metrics", { headers: authHeaders }),
      app.request("http://127.0.0.1:3002/api/approvals", { headers: authHeaders }),
    ]);

    expect(ovRes.status).toBe(200);
    expect(metRes.status).toBe(200);
    expect(apprRes.status).toBe(200);

    const ov = (await ovRes.json()) as { pendingApprovals: number };
    const met = (await metRes.json()) as {
      pendingApprovals: number;
      approvals: unknown[];
    };
    const appr = (await apprRes.json()) as {
      pendingApprovals: number;
      approvals: unknown[];
    };

    expect(ov.pendingApprovals).toBe(51);
    expect(met.pendingApprovals).toBe(51);
    expect(appr.pendingApprovals).toBe(51);
    // List endpoints remain bounded (<= 50 pending + 100 recent = 150)
    expect(met.approvals.length).toBeLessThanOrEqual(150);
    expect(appr.approvals.length).toBeLessThanOrEqual(150);
  });
});
