import crypto from "node:crypto";
import type { Context } from "hono";
import { type RegistryStore, isLoopbackHost } from "@vpsagent/shared";

export const SESSION_COOKIE_NAME = "vpsagent_session";
const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
const TWO_FACTOR_CHALLENGE_TTL_SECONDS = 5 * 60;
const CLAIM_TOKEN_SETTING_KEY = "setup_claim_token_hash";
const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const MAX_FAILED_LOGINS = 10;

interface SessionPayload {
  sub: "owner";
  iat: number;
  exp: number;
  ver?: number;
  /** Tells sign-ins of the same second apart, because signing out ends only one of them. */
  id: string;
}

interface TwoFactorChallengePayload {
  sub: "owner-2fa";
  iat: number;
  exp: number;
  ver: number;
}

export interface TransportContextOptions {
  trustProxy: boolean;
  /** True ONLY on a dedicated loopback-only local listener (e.g. 127.0.0.1:3002 SSH tunnel). */
  isLocalListener?: boolean | undefined;
  /** Optional fallback peer IP for unit tests where no Node TCP socket is attached. */
  defaultPeerIp?: string | undefined;
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function timingSafeHexEqual(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, "utf8");
  const b = Buffer.from(bHex, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function isLoopbackIp(ip: string | null | undefined): boolean {
  if (!ip) return false;
  const clean = ip.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (clean === "::1" || clean === "127.0.0.1" || clean === "::ffff:127.0.0.1") {
    return true;
  }
  if (clean.startsWith("127.")) return true;
  if (clean.startsWith("::ffff:127.")) return true;
  return false;
}

export function getSocketPeerIp(
  c: Context,
  defaultPeerIp?: string,
): string | null {
  const env = c.env as
    | { incoming?: { socket?: { remoteAddress?: string } } }
    | undefined;
  const socketIp = env?.incoming?.socket?.remoteAddress;
  if (typeof socketIp === "string" && socketIp.trim()) {
    return socketIp.trim();
  }
  return defaultPeerIp?.trim() || null;
}

/** Address used to count attempts per visitor. Trusts X-Forwarded-For only when behind a trusted proxy. */
export function getClientKey(
  c: Context,
  opts?: TransportContextOptions,
): string {
  const canTrustProxy = opts ? opts.trustProxy && !opts.isLocalListener : true;
  if (canTrustProxy) {
    const fwd = c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
    if (fwd) return fwd.slice(0, 64);
  }
  const peer = getSocketPeerIp(c, opts?.defaultPeerIp);
  return (peer || "local").slice(0, 64);
}

export function getRequestHost(c: Context, trustProxy: boolean): string {
  if (trustProxy) {
    const fwdHost = c.req.header("x-forwarded-host")?.split(",")[0]?.trim();
    if (fwdHost) return fwdHost;
  }
  const hostHeader = c.req.header("host")?.trim();
  if (hostHeader) return hostHeader;
  try {
    return new URL(c.req.url).host;
  } catch {
    return "";
  }
}

export function getRequestProtocol(c: Context, trustProxy: boolean): string {
  if (trustProxy) {
    const fwdProto = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim();
    if (fwdProto) return fwdProto.toLowerCase();
    // Behind a trusted proxy with missing X-Forwarded-Proto, never assume https
    return "http";
  }
  try {
    return new URL(c.req.url).protocol.replace(/:$/, "").toLowerCase();
  } catch {
    return "http";
  }
}

/**
 * Determines whether a request arrived over genuine local loopback (NEVER using the
 * spoofable `Host` header alone as proof of loopback).
 */
export function isGenuineLocalLoopback(
  c: Context,
  opts: TransportContextOptions,
): boolean {
  if (opts.isLocalListener) {
    return true;
  }
  const xff = c.req.header("x-forwarded-for");
  if (opts.trustProxy && xff) {
    const firstClient = xff.split(",")[0]?.trim();
    return isLoopbackIp(firstClient);
  }
  if (opts.trustProxy) {
    // Missing proxy metadata on a proxied listener: only allow if actual socket peer is loopback
    const peerIp = getSocketPeerIp(c, opts.defaultPeerIp);
    return isLoopbackIp(peerIp);
  }
  const peerIp = getSocketPeerIp(c, opts.defaultPeerIp);
  return isLoopbackIp(peerIp);
}

/**
 * Requires HTTPS (from trusted proxy or TLS) or a genuinely local loopback connection
 * before accepting owner credentials, creating keys, or serving Remote MCP.
 */
export function assertSecureTransport(
  c: Context,
  opts: TransportContextOptions,
): { isHttps: boolean; isLocalLoopback: boolean } {
  const proto = getRequestProtocol(c, opts.trustProxy);
  if (proto === "https") {
    return { isHttps: true, isLocalLoopback: false };
  }
  const localLoopback = isGenuineLocalLoopback(c, opts);
  const host = getRequestHost(c, opts.trustProxy);
  if (localLoopback && isLoopbackHost(host)) {
    return { isHttps: false, isLocalLoopback: true };
  }
  throw new Error(
    "HTTPS is required for remote access. Connect your domain for automatic HTTPS, or use a local SSH tunnel (ssh -L 3002:127.0.0.1:3002) for first-time setup.",
  );
}

export function normalizeHostWithoutDefaultPort(
  hostHeader: string,
  isHttps: boolean,
): string {
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    return trimmed;
  }
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx !== -1) {
    const hostname = trimmed.slice(0, colonIdx);
    const port = trimmed.slice(colonIdx + 1);
    if ((isHttps && port === "443") || (!isHttps && port === "80")) {
      return hostname;
    }
  }
  return trimmed;
}

/**
 * Validates `Host` and optional `Origin` headers on `/mcp` to prevent DNS rebinding
 * and cross-origin browser attacks while still allowing CLI/server MCP clients that
 * omit `Origin`.
 */
export function validateMcpHostAndOrigin(
  c: Context,
  params: {
    setupDomain: string | null;
    httpsActive: boolean;
    additionalAllowedHttpsHosts?: string[] | undefined;
    transport: { isHttps: boolean; isLocalLoopback: boolean };
    trustProxy: boolean;
  },
): void {
  const rawHost = getRequestHost(c, params.trustProxy);
  if (!rawHost) {
    throw new Error("Missing Host header.");
  }

  const normalizedHost = normalizeHostWithoutDefaultPort(
    rawHost,
    params.transport.isHttps,
  );
  const allowedHttpsHosts = new Set<string>();
  if (params.setupDomain && params.httpsActive) {
    const cleanDomain = params.setupDomain.trim().toLowerCase();
    if (cleanDomain) {
      allowedHttpsHosts.add(cleanDomain);
    }
  }
  for (const extra of params.additionalAllowedHttpsHosts ?? []) {
    const cleanExtra = extra.trim().toLowerCase();
    if (cleanExtra) {
      allowedHttpsHosts.add(cleanExtra);
    }
  }

  const hostIsLoopback =
    params.transport.isLocalLoopback && isLoopbackHost(rawHost);
  const hostMatchesDomain =
    params.transport.isHttps && allowedHttpsHosts.has(normalizedHost);

  if (!hostIsLoopback && !hostMatchesDomain) {
    throw new Error(`Unexpected Host header "${rawHost}" for /mcp.`);
  }

  const originHeader = c.req.header("origin")?.trim();
  if (!originHeader) {
    // CLI / desktop MCP clients normally omit Origin — allow.
    return;
  }

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(originHeader);
  } catch {
    throw new Error(`Invalid Origin header "${originHeader}".`);
  }

  if (
    parsedOrigin.protocol === "https:" &&
    allowedHttpsHosts.has(parsedOrigin.hostname.toLowerCase()) &&
    (parsedOrigin.port === "" || parsedOrigin.port === "443")
  ) {
    return;
  }

  if (
    params.transport.isLocalLoopback &&
    (parsedOrigin.protocol === "http:" || parsedOrigin.protocol === "https:") &&
    isLoopbackHost(parsedOrigin.host)
  ) {
    return;
  }

  throw new Error(`Disallowed Origin header "${originHeader}" for /mcp.`);
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

export class SessionManager {
  private readonly sessionSecret: Buffer;
  private readonly store: RegistryStore;
  private readonly envClaimTokenHash: string | null;
  private readonly loginFailures = new Map<string, number[]>();
  private readonly inFlightLogins = new Map<string, number>();
  /** Signed-out cookies, until they expire by themselves. */
  private readonly signedOut = new Map<string, number>();

  constructor(options: {
    store: RegistryStore;
    sessionSecret: string;
    claimToken?: string | undefined;
  }) {
    this.store = options.store;
    this.sessionSecret = crypto
      .createHash("sha256")
      .update(options.sessionSecret, "utf8")
      .digest();
    const cleanedClaim = options.claimToken?.trim();
    this.envClaimTokenHash = cleanedClaim ? sha256Hex(cleanedClaim) : null;
  }

  /** Ensures a claim token exists when unclaimed; returns raw token only if newly generated here. */
  ensureClaimToken(): string | null {
    if (this.store.getSetupState().claimed) {
      return null;
    }
    if (this.envClaimTokenHash) {
      return null;
    }
    const existing = this.store.getSetting<{ hash: string }>(
      CLAIM_TOKEN_SETTING_KEY,
    );
    if (existing?.hash) {
      return null;
    }
    const raw = crypto.randomBytes(24).toString("base64url");
    this.store.setSetting(CLAIM_TOKEN_SETTING_KEY, { hash: sha256Hex(raw) });
    return raw;
  }

  verifyClaimToken(rawToken: string): boolean {
    const candidate = rawToken.trim();
    if (!candidate) return false;
    const candidateHash = sha256Hex(candidate);

    if (
      this.envClaimTokenHash &&
      timingSafeHexEqual(candidateHash, this.envClaimTokenHash)
    ) {
      return true;
    }
    const stored = this.store.getSetting<{ hash: string }>(
      CLAIM_TOKEN_SETTING_KEY,
    );
    if (stored?.hash && timingSafeHexEqual(candidateHash, stored.hash)) {
      return true;
    }
    return false;
  }

  clearStoredClaimToken(): void {
    this.store.setSetting(CLAIM_TOKEN_SETTING_KEY, { hash: "" });
  }

  createSessionToken(versionOverride?: number): string {
    const nowSec = Math.floor(Date.now() / 1000);
    const payload: SessionPayload = {
      sub: "owner",
      iat: nowSec,
      exp: nowSec + SESSION_TTL_SECONDS,
      ver: versionOverride ?? this.store.getSessionVersion(),
      id: crypto.randomBytes(9).toString("base64url"),
    };
    const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString(
      "base64url",
    );
    const sig = crypto
      .createHmac("sha256", this.sessionSecret)
      .update(encoded, "utf8")
      .digest("base64url");
    return `${encoded}.${sig}`;
  }

  verifySessionToken(token: string | undefined): boolean {
    if (!token) return false;
    const parts = token.split(".");
    if (parts.length !== 2) return false;
    const [encoded, sig] = parts;
    if (!encoded || !sig) return false;
    const expectedSig = crypto
      .createHmac("sha256", this.sessionSecret)
      .update(encoded, "utf8")
      .digest("base64url");
    if (!timingSafeHexEqual(sig, expectedSig)) {
      return false;
    }
    try {
      const parsed = JSON.parse(
        Buffer.from(encoded, "base64url").toString("utf8"),
      ) as SessionPayload;
      if (parsed.sub !== "owner") return false;
      const nowSec = Math.floor(Date.now() / 1000);
      if (typeof parsed.exp !== "number" || parsed.exp <= nowSec) {
        return false;
      }
      const currentVer = this.store.getSessionVersion();
      if (parsed.ver === currentVer) {
        return true;
      }
      return parsed.ver === undefined && currentVer === 1;
    } catch {
      return false;
    }
  }

  createTwoFactorChallengeToken(versionOverride?: number): string {
    const nowSec = Math.floor(Date.now() / 1000);
    const payload: TwoFactorChallengePayload = {
      sub: "owner-2fa",
      iat: nowSec,
      exp: nowSec + TWO_FACTOR_CHALLENGE_TTL_SECONDS,
      ver: versionOverride ?? this.store.getSessionVersion(),
    };
    const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString(
      "base64url",
    );
    const sig = crypto
      .createHmac("sha256", this.sessionSecret)
      .update(`2fa:${encoded}`, "utf8")
      .digest("base64url");
    return `${encoded}.${sig}`;
  }

  verifyTwoFactorChallengeToken(
    token: string | undefined,
  ): { valid: boolean; sessionVersion: number } {
    if (!token) return { valid: false, sessionVersion: 0 };
    const parts = token.split(".");
    if (parts.length !== 2) return { valid: false, sessionVersion: 0 };
    const [encoded, sig] = parts;
    if (!encoded || !sig) return { valid: false, sessionVersion: 0 };
    const expectedSig = crypto
      .createHmac("sha256", this.sessionSecret)
      .update(`2fa:${encoded}`, "utf8")
      .digest("base64url");
    if (!timingSafeHexEqual(sig, expectedSig)) {
      return { valid: false, sessionVersion: 0 };
    }
    try {
      const parsed = JSON.parse(
        Buffer.from(encoded, "base64url").toString("utf8"),
      ) as TwoFactorChallengePayload;
      if (parsed.sub !== "owner-2fa") {
        return { valid: false, sessionVersion: 0 };
      }
      const nowSec = Math.floor(Date.now() / 1000);
      if (typeof parsed.exp !== "number" || parsed.exp <= nowSec) {
        return { valid: false, sessionVersion: 0 };
      }
      const currentVer = this.store.getSessionVersion();
      if (parsed.ver !== currentVer) {
        return { valid: false, sessionVersion: 0 };
      }
      return { valid: true, sessionVersion: parsed.ver };
    } catch {
      return { valid: false, sessionVersion: 0 };
    }
  }

  isAuthenticatedRequest(c: Context): boolean {
    if (!this.store.getSetupState().claimed) {
      return false;
    }
    const cookies = parseCookies(c.req.header("cookie"));
    return this.verifySessionToken(cookies[SESSION_COOKIE_NAME]);
  }

  /** Ends long connections that were opened with this sign-in. See `isStillSignedIn`. */
  signOut(c: Context): void {
    const now = Date.now();
    for (const [token, endsAt] of this.signedOut) {
      if (endsAt < now) this.signedOut.delete(token);
    }
    const token = parseCookies(c.req.header("cookie"))[SESSION_COOKIE_NAME];
    if (token && this.verifySessionToken(token)) {
      this.signedOut.set(token, now + SESSION_TTL_SECONDS * 1000);
    }
  }

  /** For a connection that stays open: signing out must end it, and only its cookie is known. */
  isStillSignedIn(c: Context): boolean {
    const token = parseCookies(c.req.header("cookie"))[SESSION_COOKIE_NAME];
    return this.isAuthenticatedRequest(c) && !this.signedOut.has(token ?? "");
  }

  buildSetSessionCookie(token: string, isSecure: boolean): string {
    const parts = [
      `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
      "Path=/",
      "HttpOnly",
      "SameSite=Lax",
      `Max-Age=${SESSION_TTL_SECONDS}`,
    ];
    if (isSecure) {
      parts.push("Secure");
    }
    return parts.join("; ");
  }

  buildClearSessionCookie(isSecure: boolean): string {
    const parts = [
      `${SESSION_COOKIE_NAME}=`,
      "Path=/",
      "HttpOnly",
      "SameSite=Lax",
      "Max-Age=0",
    ];
    if (isSecure) {
      parts.push("Secure");
    }
    return parts.join("; ");
  }

  private pruneExpiredLoginFailures(now: number): void {
    const MAX_LOGIN_FAILURE_KEYS = 2000;
    if (this.loginFailures.size <= 500) {
      return;
    }
    for (const [key, timestamps] of this.loginFailures) {
      const recent = timestamps.filter((ts) => now - ts < LOGIN_WINDOW_MS);
      if (recent.length === 0) {
        this.loginFailures.delete(key);
      } else {
        this.loginFailures.set(key, recent);
      }
    }
    while (this.loginFailures.size > MAX_LOGIN_FAILURE_KEYS) {
      const oldestKey = this.loginFailures.keys().next().value;
      if (oldestKey === undefined) break;
      this.loginFailures.delete(oldestKey);
    }
  }

  checkLoginRateLimit(clientKey: string): boolean {
    const now = Date.now();
    const inFlight = this.inFlightLogins.get(clientKey) ?? 0;
    const existing = this.loginFailures.get(clientKey);
    if (!existing || existing.length === 0) {
      return inFlight < MAX_FAILED_LOGINS;
    }
    const recent = existing.filter((ts) => now - ts < LOGIN_WINDOW_MS);
    if (recent.length === 0) {
      this.loginFailures.delete(clientKey);
      return inFlight < MAX_FAILED_LOGINS;
    }
    this.loginFailures.set(clientKey, recent);
    return recent.length + inFlight < MAX_FAILED_LOGINS;
  }

  /**
   * Reserves an in-flight login slot synchronously before async password hashing so
   * concurrent requests from the same client cannot bypass MAX_FAILED_LOGINS.
   */
  tryAcquireLoginSlot(clientKey: string): boolean {
    if (!this.checkLoginRateLimit(clientKey)) {
      return false;
    }
    this.inFlightLogins.set(
      clientKey,
      (this.inFlightLogins.get(clientKey) ?? 0) + 1,
    );
    return true;
  }

  releaseLoginSlot(clientKey: string): void {
    const cur = this.inFlightLogins.get(clientKey) ?? 0;
    if (cur <= 1) {
      this.inFlightLogins.delete(clientKey);
    } else {
      this.inFlightLogins.set(clientKey, cur - 1);
    }
  }

  recordLoginFailure(clientKey: string): void {
    const now = Date.now();
    this.pruneExpiredLoginFailures(now);
    const recent = (this.loginFailures.get(clientKey) ?? []).filter(
      (ts) => now - ts < LOGIN_WINDOW_MS,
    );
    recent.push(now);
    this.loginFailures.set(clientKey, recent);
  }

  clearLoginFailures(clientKey: string): void {
    this.loginFailures.delete(clientKey);
  }
}
