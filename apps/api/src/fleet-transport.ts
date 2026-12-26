import https from "node:https";
import {
  type HostLookupFn,
  RELAY_HEADER,
  resolveAndValidateFleetOrigin,
} from "@vpsagent/shared";
import { type ClientOptions, WebSocket } from "ws";
import { MAX_SOCKET_MESSAGE_BYTES, keepAlive } from "./web-sockets.js";

export class FleetServiceError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly retryAfterSeconds?: number;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "FleetServiceError";
    this.statusCode = statusCode;
    this.code = code;
    if (retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = retryAfterSeconds;
    }
  }
}

export interface HubSocketRequest {
  origin: string;
  path: string;
  headers: Record<string, string>;
  timeoutMs: number;
  allowPrivateEndpoint?: boolean;
  lookupFn?: HostLookupFn;
}

export interface FleetHttpTransport {
  /** Opens a WebSocket. `relayHeader` is what the main server signed. */
  openSocket?(
    params: HubSocketRequest,
  ): Promise<{ socket: WebSocket; relayHeader: string | undefined }>;

  postJson(params: {
    origin: string;
    path: string;
    body: string;
    timeoutMs: number;
    allowPrivateEndpoint?: boolean;
    lookupFn?: HostLookupFn;
    /** Value of the signed relay header, when the message carries one. */
    relayHeader?: string;
    /** Default 16 KiB. */
    maxResponseBytes?: number;
    signal?: AbortSignal;
  }): Promise<{
    status: number;
    bodyText: string;
    retryAfterSeconds?: number;
    relayHeader?: string;
  }>;
}

const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024;

// A reused socket stays on the address that was validated when it was opened. Private
// endpoints get their own pool so their sockets never serve a public-only link.
const newAgent = () =>
  new https.Agent({ keepAlive: true, maxSockets: 16, maxFreeSockets: 8 });
const publicAgent = newAgent();
const privateAgent = newAgent();

const DNS_CACHE_TTL_MS = 30_000;
const MAX_DNS_CACHE = 64;
type ResolvedFleetOrigin = Awaited<ReturnType<typeof resolveAndValidateFleetOrigin>>;
const dnsCache = new Map<string, { resolved: ResolvedFleetOrigin; expiresAtMs: number }>();

async function resolveOriginCached(params: {
  origin: string;
  allowPrivateEndpoint?: boolean;
  lookupFn?: HostLookupFn;
}): Promise<ResolvedFleetOrigin> {
  if (params.lookupFn) {
    return resolveAndValidateFleetOrigin(params.origin, {
      allowTailscaleCgnat: true,
      allowApprovedPrivateEndpoint: params.allowPrivateEndpoint === true,
      lookupFn: params.lookupFn,
    });
  }
  const key = `${params.origin}|${params.allowPrivateEndpoint === true ? "1" : "0"}`;
  const now = Date.now();
  const cached = dnsCache.get(key);
  if (cached && cached.expiresAtMs > now) return cached.resolved;
  const resolved = await resolveAndValidateFleetOrigin(params.origin, {
    allowTailscaleCgnat: true,
    allowApprovedPrivateEndpoint: params.allowPrivateEndpoint === true,
  });
  if (dnsCache.size >= MAX_DNS_CACHE) {
    const oldest = dnsCache.keys().next().value;
    if (oldest !== undefined) dnsCache.delete(oldest);
  }
  dnsCache.set(key, { resolved, expiresAtMs: now + DNS_CACHE_TTL_MS });
  return resolved;
}

/** Always leads to the address that was checked, whatever DNS says by then. */
function lookupPinned(pinned: { address: string; family: number }) {
  return (
    _host: string,
    options: unknown,
    cb: (
      err: NodeJS.ErrnoException | null,
      address: string | Array<{ address: string; family: number }>,
      family?: number,
    ) => void,
  ) => {
    const wantsAll =
      typeof options === "object" && options !== null && (options as { all?: boolean }).all;
    if (wantsAll) cb(null, [{ address: pinned.address, family: pinned.family }]);
    else cb(null, pinned.address, pinned.family);
  };
}

/** Resolves when the socket is open. It is paused, so that no early message is missed. */
export function openWebSocket(
  url: string,
  options: ClientOptions,
): Promise<{ socket: WebSocket; relayHeader: string | undefined }> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, {
      ...options,
      followRedirects: false,
      perMessageDeflate: false,
      maxPayload: MAX_SOCKET_MESSAGE_BYTES,
    });
    let relayHeader: string | undefined;
    socket.on("error", (err) => {
      socket.terminate();
      reject(err);
    });
    socket.once("upgrade", (res) => {
      const header = res.headers[RELAY_HEADER];
      if (typeof header === "string") relayHeader = header;
    });
    socket.once("open", () => {
      socket.pause();
      keepAlive(socket);
      resolve({ socket, relayHeader });
    });
  });
}

/**
 * Default IP-pinned HTTPS transport: validates origin + DNS records via
 * `resolveAndValidateFleetOrigin`, pins the validated IP on the TLS socket while
 * keeping hostname SNI + certificate verification, prohibits redirects, and bounds
 * response size and time.
 */
export const pinnedHttpsFleetTransport: FleetHttpTransport = {
  async openSocket(params) {
    const resolved = await resolveOriginCached(params);
    const options: ClientOptions & { lookup: ReturnType<typeof lookupPinned> } = {
      headers: { ...params.headers, "user-agent": "VPSAgent-Fleet/1" },
      handshakeTimeout: params.timeoutMs,
      // Not in the types of `ws`, which hands it on to the TLS connection.
      lookup: lookupPinned(resolved.addresses[0]!),
      rejectUnauthorized: true,
    };
    return openWebSocket(`wss://${new URL(params.origin).host}${params.path}`, options);
  },

  async postJson(params) {
    const resolved = await resolveOriginCached(params);
    const pinned = resolved.addresses[0]!;
    const bodyBuf = Buffer.from(params.body, "utf8");
    const pinnedLookup = lookupPinned(pinned);

    return new Promise((resolve, reject) => {
      const req = https.request(
        {
          protocol: "https:",
          hostname: resolved.hostname,
          port: resolved.port,
          path: params.path,
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": String(bodyBuf.byteLength),
            "user-agent": "VPSAgent-Fleet/1",
            ...(params.relayHeader ? { [RELAY_HEADER]: params.relayHeader } : {}),
          },
          agent: params.allowPrivateEndpoint === true ? privateAgent : publicAgent,
          lookup: pinnedLookup as unknown as NonNullable<
            https.RequestOptions["lookup"]
          >,
          servername: resolved.hostname,
          rejectUnauthorized: true,
          signal: params.signal
            ? AbortSignal.any([params.signal, AbortSignal.timeout(params.timeoutMs)])
            : AbortSignal.timeout(params.timeoutMs),
        },
        (res) => {
          const status = res.statusCode ?? 0;
          // Strictly prohibit redirects (3xx)
          if (status >= 300 && status < 400) {
            res.resume();
            reject(
              new FleetServiceError(
                502,
                "redirect_prohibited",
                "Fleet hub returned an HTTP redirect, which is prohibited.",
              ),
            );
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          const maxRespBytes = params.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
          res.on("data", (chunk: Buffer) => {
            total += chunk.byteLength;
            if (total > maxRespBytes) {
              req.destroy(
                new FleetServiceError(
                  502,
                  "response_too_large",
                  "Fleet hub response exceeded maximum allowed size.",
                ),
              );
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => {
            const relayHeader = res.headers[RELAY_HEADER];
            const retryHeader = res.headers["retry-after"];
            const parsedRetry =
              typeof retryHeader === "string"
                ? Number.parseInt(retryHeader, 10)
                : Number.NaN;
            resolve({
              status,
              bodyText: Buffer.concat(chunks).toString("utf8"),
              ...(Number.isFinite(parsedRetry) && parsedRetry > 0
                ? { retryAfterSeconds: parsedRetry }
                : {}),
              ...(typeof relayHeader === "string" ? { relayHeader } : {}),
            });
          });
          res.on("error", (err) => reject(err));
        },
      );
      req.on("error", (err) => reject(err));
      req.write(bodyBuf);
      req.end();
    });
  },
};
