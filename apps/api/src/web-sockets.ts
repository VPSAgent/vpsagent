import type http from "node:http";
import type { Duplex } from "node:stream";
import type { ServerType } from "@hono/node-server";
import type { Context, Hono } from "hono";
import { type WebSocket, WebSocketServer } from "ws";

/** Largest message a browser or another server may send at once. */
export const MAX_SOCKET_MESSAGE_BYTES = 1024 * 1024;
const HIGH_WATER_BYTES = 512 * 1024;
const LOW_WATER_BYTES = 128 * 1024;
const PING_MS = 20_000;
const CLOSE_TIMEOUT_MS = 5_000;

interface Acceptance {
  headers: Record<string, string>;
  onOpen: (socket: WebSocket) => void;
}

const upgrading = new WeakSet<object>();
const accepted = new WeakMap<object, Acceptance>();

/** Only WebSockets take this way, so that other requests with an Upgrade header still work. */
export const webSocketServerOptions: http.ServerOptions = {
  shouldUpgradeCallback: (req) => req.headers.upgrade?.trim().toLowerCase() === "websocket",
};

/**
 * WebSockets go through the same routes and checks as every other request, above all the
 * default-deny check for `/api/*`. A route turns its request into a WebSocket with
 * `acceptWebSocket`; anything else it answers is sent as a normal answer.
 */
export function handleWebSocketUpgrades(server: ServerType, app: Hono): void {
  const sockets = new WebSocketServer({
    noServer: true,
    clientTracking: false,
    perMessageDeflate: false,
    maxPayload: MAX_SOCKET_MESSAGE_BYTES,
  });
  const extraHeaders = new WeakMap<http.IncomingMessage, Record<string, string>>();
  sockets.on("headers", (lines, req) => {
    for (const [name, value] of Object.entries(extraHeaders.get(req) ?? {})) {
      lines.push(`${name}: ${value}`);
    }
  });
  (server as http.Server).on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    void answer(app, req)
      .then(async (res) => {
        const acceptance = accepted.get(req);
        if (!acceptance) return refuse(socket, res.status, await res.text());
        extraHeaders.set(req, acceptance.headers);
        sockets.handleUpgrade(req, socket, head, (ws) => {
          ws.on("error", () => ws.terminate());
          keepAlive(ws);
          acceptance.onOpen(ws);
        });
      })
      .catch(() => socket.destroy());
  });
}

async function answer(app: Hono, req: http.IncomingMessage): Promise<Response> {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  const url = new URL(req.url ?? "/", "http://localhost");
  url.protocol = "http:";
  url.host = req.headers.host ?? "localhost";
  upgrading.add(req);
  return app.fetch(new Request(url, { method: "GET", headers }), { incoming: req });
}

function refuse(socket: Duplex, status: number, body: string): void {
  const content = Buffer.from(body, "utf8");
  socket.end(
    Buffer.concat([
      Buffer.from(
        `HTTP/1.1 ${status} Refused\r\nConnection: close\r\nContent-Type: application/json\r\n` +
          `Cache-Control: no-store\r\nContent-Length: ${content.length}\r\n\r\n`,
      ),
      content,
    ]),
  );
}

const incomingOf = (c: Context): object | null => {
  const incoming = (c.env as { incoming?: unknown } | undefined)?.incoming;
  return typeof incoming === "object" && incoming !== null ? incoming : null;
};

/** Whether this request came in as a WebSocket. */
export function isWebSocketRequest(c: Context): boolean {
  const incoming = incomingOf(c);
  return incoming !== null && upgrading.has(incoming);
}

/** Call only after every check. `onOpen` gets the open socket. */
export function acceptWebSocket(
  c: Context,
  onOpen: (socket: WebSocket) => void,
  headers: Record<string, string> = {},
): Response {
  const incoming = incomingOf(c);
  if (!incoming || !upgrading.has(incoming)) {
    return c.json({ error: "This address only accepts a WebSocket." }, 426);
  }
  accepted.set(incoming, { headers, onOpen });
  return c.body(null, 204);
}

/** Notices a dead connection, and keeps proxies from closing a quiet one. */
export function keepAlive(ws: WebSocket): void {
  let isAlive = true;
  ws.on("pong", () => {
    isAlive = true;
  });
  const timer = setInterval(() => {
    if (!isAlive) return ws.terminate();
    isAlive = false;
    ws.ping();
  }, PING_MS);
  timer.unref();
  ws.once("close", () => clearInterval(timer));
}

/** Closes politely, and for certain. */
export function closeSocket(ws: WebSocket, code = 1000): void {
  if (ws.readyState === ws.CLOSED) return;
  // Reading must go on, or the other side's goodbye is never seen.
  ws.resume();
  ws.close(code);
  setTimeout(() => ws.terminate(), CLOSE_TIMEOUT_MS).unref();
}

/**
 * Sends, and asks the source to wait while the receiver is slow. Memory is small, and a
 * screen can produce pictures much faster than a phone can receive them.
 */
export function sendWithPause(
  ws: WebSocket,
  data: Buffer,
  isBinary: boolean,
  source: { pause: () => void; resume: () => void },
): void {
  if (ws.readyState !== ws.OPEN) return;
  ws.send(data, { binary: isBinary }, () => {
    if (ws.bufferedAmount <= LOW_WATER_BYTES) source.resume();
  });
  if (ws.bufferedAmount > HIGH_WATER_BYTES) source.pause();
}

/** Joins two sockets until one of them closes. */
export function joinSockets(a: WebSocket, b: WebSocket, maxTextBytes: number): void {
  const pass = (from: WebSocket, to: WebSocket) => {
    from.on("message", (data: Buffer, isBinary) => {
      if (!isBinary && data.length > maxTextBytes) return from.terminate();
      sendWithPause(to, data, isBinary, from);
    });
    from.once("close", () => closeSocket(to));
  };
  pass(a, b);
  pass(b, a);
}
