import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { HttpRuntimeBridgeClient } from "./runtime-bridge.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function startBridge(
  handler: http.RequestListener,
  options: { defaultTimeoutMs?: number; maxResponseBytes?: number } = {},
) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const client = new HttpRuntimeBridgeClient({
    baseUrl: `http://127.0.0.1:${port}/bridge/`,
    runtimeToken: "transport-test-token",
    ...options,
  });
  cleanups.push(async () => {
    client.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return client;
}

const answer = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

/** Answers the first request of every connection, and drops the connection on the second one. */
function dropReusedConnections(body: unknown) {
  const seen: string[] = [];
  const used = new Set<Socket>();
  const handler: http.RequestListener = (req, res) => {
    seen.push(`${req.method} ${req.url}`);
    if (used.has(req.socket)) {
      req.socket.resetAndDestroy();
      return;
    }
    used.add(req.socket);
    req.resume();
    answer(res, 200, body);
  };
  return { seen, handler };
}

describe("Runtime Bridge transport", () => {
  it("sends the token and keeps the base path", async () => {
    let request: { url?: string | undefined; token?: unknown } = {};
    const client = await startBridge((req, res) => {
      request = { url: req.url, token: req.headers["x-vpsagent-runtime-token"] };
      answer(res, 200, { ok: true, service: "bridge" });
    });
    await client.health();
    expect(request).toEqual({ url: "/bridge/health", token: "transport-test-token" });
  });

  it("repeats a read once when a pooled connection turns out to be closed", async () => {
    const { seen, handler } = dropReusedConnections({ statuses: { shop: "running" } });
    const client = await startBridge(handler);
    expect(await client.getStatuses(["shop"])).toEqual({ shop: "running" });
    expect(await client.getStatuses(["shop"])).toEqual({ shop: "running" });
    expect(seen).toHaveLength(3);
  });

  it("never repeats a change, because it may already have happened", async () => {
    const { seen, handler } = dropReusedConnections({ slug: "shop", status: "running" });
    const client = await startBridge(handler);
    await client.lifecycle("shop", "restart");
    await expect(client.lifecycle("shop", "restart")).rejects.toMatchObject({ statusCode: 503 });
    expect(seen).toHaveLength(2);
  });

  it("does not repeat a read that failed on a new connection", async () => {
    let requests = 0;
    const client = await startBridge((req) => {
      requests += 1;
      req.socket.resetAndDestroy();
    });
    await expect(client.health()).rejects.toMatchObject({ statusCode: 503 });
    expect(requests).toBe(1);
  });

  it("passes on the error and the build log, and names broken answers", async () => {
    let reply = (res: http.ServerResponse) =>
      answer(res, 422, { error: "Build failed.", buildLogTail: ["line 1", 2, "line 3"] });
    const client = await startBridge((_req, res) => reply(res));
    await expect(client.health()).rejects.toMatchObject({
      statusCode: 422,
      message: "Build failed.",
      buildLogTail: ["line 1", "line 3"],
    });
    reply = (res) => res.writeHead(200).end("<html>");
    await expect(client.health()).rejects.toMatchObject({
      statusCode: 502,
      message: "Runtime bridge returned invalid JSON (HTTP 200).",
    });
  });

  it("stops at the size limit and at the deadline", async () => {
    const big = await startBridge((_req, res) => answer(res, 200, "x".repeat(10_000)), {
      maxResponseBytes: 4096,
    });
    await expect(big.health()).rejects.toMatchObject({
      statusCode: 502,
      message: "Runtime bridge response exceeded maximum allowed size.",
    });
    const silent = await startBridge(() => {}, { defaultTimeoutMs: 500 });
    await expect(silent.lifecycle("shop", "restart")).rejects.toMatchObject({ statusCode: 504 });
  });

  it("downloads a whole backup, and shows a plain-text error", async () => {
    let status = 200;
    const client = await startBridge((_req, res) => {
      res.writeHead(status, { "content-disposition": 'attachment; filename="shop.tar.gz"' });
      res.end(status === 200 ? "archive" : " disk full ");
    });
    const backup = await client.downloadAppBackup("shop");
    expect(backup).toMatchObject({
      filename: "shop.tar.gz",
      contentType: "application/gzip",
      sizeBytes: 7,
    });
    expect(Buffer.from(backup.bytes).toString()).toBe("archive");
    status = 507;
    const failure = { statusCode: 507, message: "disk full" };
    await expect(client.downloadAppBackup("shop")).rejects.toMatchObject(failure);
    await expect(client.downloadAppBackupStream("shop")).rejects.toMatchObject(failure);
  });

  it("cancels a backup before its first byte and closes the connection", async () => {
    const abort = new AbortController();
    let closed: Promise<unknown> | undefined;
    const client = await startBridge((req) => {
      closed = new Promise((resolve) => req.socket.once("close", resolve));
      abort.abort();
    });
    const cancelled = { statusCode: 499 };
    const download = () => client.downloadAppBackupStream("shop", { signal: abort.signal });
    await expect(download()).rejects.toMatchObject(cancelled);
    await closed;
    await expect(download()).rejects.toMatchObject(cancelled);
  });
});
