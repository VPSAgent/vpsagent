import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  SCREEN_DATA,
  SCREEN_NOTE,
  ScreenMessageReader,
  encodeScreenMessage,
} from "./agent-screens.js";
import { HttpRuntimeBridgeClient } from "./runtime-bridge.js";

const ID = "abcdefghijklmnopqrstu-";
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

describe("messages of an agent screen", () => {
  it("puts messages together from pieces of any size", () => {
    const wire = Buffer.concat([
      encodeScreenMessage(SCREEN_NOTE, '{"type":"open"}'),
      encodeScreenMessage(SCREEN_DATA, Buffer.alloc(0)),
      encodeScreenMessage(SCREEN_DATA, Buffer.from([0, 1, 2, 255])),
    ]);
    for (const size of [1, 3, 7, wire.length]) {
      const reader = new ScreenMessageReader();
      const found = [];
      for (let at = 0; at < wire.length; at += size) {
        found.push(...reader.push(wire.subarray(at, at + size)));
      }
      expect(found.map(({ kind, content }) => [kind, content.toString("latin1")])).toEqual([
        [SCREEN_NOTE, '{"type":"open"}'],
        [SCREEN_DATA, ""],
        [SCREEN_DATA, "\u0000\u0001\u0002\u00ff"],
      ]);
    }
  });

  it("refuses unknown kinds and huge messages before they arrive", () => {
    expect(() => new ScreenMessageReader().push(Buffer.from([2, 0, 0, 0, 0]))).toThrow();
    expect(() => new ScreenMessageReader().push(Buffer.from([0, 0, 16, 0, 1]))).toThrow();
  });
});

describe("agent screens over the Runtime Bridge", () => {
  async function startBridge(
    onUpgrade: (body: unknown, socket: Duplex) => void,
    onRequest: http.RequestListener = (_req, res) => void res.writeHead(500).end(),
  ) {
    const server = http.createServer(onRequest);
    // Like the real bridge: it reads the body first, and then becomes a plain connection.
    server.on("upgrade", (req, socket, head) => {
      const read = (body: Buffer) => {
        if (body.length < Number(req.headers["content-length"])) {
          socket.once("data", (chunk: Buffer) => read(Buffer.concat([body, chunk])));
        } else onUpgrade({ url: req.url, ...JSON.parse(body.toString()) }, socket);
      };
      read(head);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const client = new HttpRuntimeBridgeClient({
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      runtimeToken: "screen-test-token",
    });
    cleanups.push(() => {
      client.close();
      server.closeAllConnections();
      server.close();
    });
    return client.agentScreens!;
  }

  it("opens a two-way connection and keeps what came right after the greeting", async () => {
    let asked: unknown;
    const screens = await startBridge((body, socket) => {
      asked = body;
      socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: vpsagent-screen\r\n\r\nfirst");
      socket.on("data", (data) => socket.write(data.toString().toUpperCase()));
    });
    const stream = await screens.open("t3", ID);
    cleanups.push(() => stream.destroy());
    const next = () => new Promise<string>((done) => stream.once("data", (data) => done(String(data))));
    expect(await next()).toBe("first");
    stream.write("abc");
    expect(await next()).toBe("ABC");
    expect(asked).toEqual({ url: "/v1/apps/t3-screen-stream", slug: "t3", screenId: ID });
  });

  it("passes on why a screen did not open, and never asks for a wrong name", async () => {
    let requests = 0;
    const screens = await startBridge(
      (_body, socket) => {
        requests += 1;
        const text = JSON.stringify({ error: "Too many screens." });
        socket.end(`HTTP/1.1 423 Locked\r\nContent-Length: ${text.length}\r\n\r\n${text}`);
      },
    );
    await expect(screens.open("t3", ID)).rejects.toMatchObject({
      statusCode: 423,
      message: "Too many screens.",
    });
    for (const id of ["", "1", `${ID}x`, "../../../../etc/passwd", `${ID.slice(1)}\n`]) {
      await expect((async () => screens.open("t3", id))()).rejects.toThrow("Invalid screen id.");
    }
    await expect((async () => screens.open("../t3", ID))()).rejects.toThrow();
    expect(requests).toBe(1);
  });

  it("stops waiting when the viewer is gone", async () => {
    const screens = await startBridge(() => {});
    await expect(screens.open("t3", ID, AbortSignal.timeout(50))).rejects.toMatchObject({
      statusCode: 503,
    });
  });

  it("checks the list, because agents can influence it", async () => {
    let screen: Record<string, unknown> = {};
    const screens = await startBridge(
      () => {},
      (req, res) => {
        req.resume();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ supported: true, limit: 2, screens: [screen] }));
      },
    );
    const good = { id: ID, screen: 1, startedAt: 5, folder: "/w", window: "Shop", controlled: false };
    screen = { ...good, extra: "left out" };
    expect(await screens.list("t3")).toEqual({ supported: true, limit: 2, screens: [good] });
    for (const bad of [{ id: "../x" }, { window: "x".repeat(201) }, { screen: "1" }, { folder: null }]) {
      screen = { ...good, ...bad };
      await expect(screens.list("t3")).rejects.toMatchObject({ statusCode: 502 });
    }
  });
});
