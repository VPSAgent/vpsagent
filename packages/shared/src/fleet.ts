import crypto from "node:crypto";
import dns from "node:dns";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { z } from "zod";
import {
  DiskPathRoleSchema,
  ServerArchSchema,
  ServerOperationalStateSchema,
  ServerPressureSnapshotSchema,
} from "./capacity.js";
import {
  type HostLookupFn,
  assertAllowedIpAddress,
  validateAppSlug,
} from "./safety.js";

/**
 * Multi-VPS fleet cryptography, pairing ceremony, closed-enum telemetry envelopes,
 * origin/SSRF validation, and out-of-database link key storage (PR 3).
 *
 * Security invariants:
 * - Ed25519 signing for every member <-> hub exchange (versioned canonical envelope).
 * - Zero free-text strings accepted from members (all payloads are `.strict()` closed enums/numbers).
 * - Link private keys are NEVER stored in `registry.db`; they live in a `0600` encrypted
 *   `fleet-link.key` file excluded from backups, and core backups also scrub fleet tables.
 * - Strict HTTPS-only origin validation with Tailscale `*.ts.net` (`100.64.0.0/10`) support
 *   and IP-pinned resolution to block SSRF, metadata endpoints, redirects, and DNS rebinding.
 */

export const FLEET_PROTOCOL_VERSION = 1 as const;
export const FLEET_MAX_REPORT_BYTES = 4096;
export const FLEET_MAX_PAIRING_BYTES = 4096;
export const FLEET_MAX_CLOCK_SKEW_MS = 60_000;
export const FLEET_INVITE_TTL_MS = 5 * 60_000;
export const FLEET_INVITE_MAX_ATTEMPTS = 5;
export const FLEET_MAX_MEMBERS_DEFAULT = 50;
export const FLEET_MAX_AUDIT_EVENTS = 500;
export const FLEET_KEY_ROTATION_GRACE_MS = 2 * 60_000;
export const FLEET_LINK_KEY_FILENAME = "fleet-link.key";
export const FLEET_GRANT_MIN_TTL_HOURS = 1;
export const FLEET_GRANT_MAX_TTL_HOURS = 24 * 90; // 90 days max; grants MUST expire
export const FLEET_GRANT_MAX_SERVERS = 50;
export const FLEET_GRANT_MAX_APP_TARGETS = 100;

// PR 7: Member-opt-in, locally approved remote restart proposals
export const FLEET_PROPOSAL_TTL_MS = 10 * 60_000; // 10 minutes
export const FLEET_PROPOSAL_CONFIRM_TTL_MS = 15_000; // 15 seconds max fresh confirmation
export const FLEET_PROPOSAL_MAX_OPEN_PER_APP = 1;
export const FLEET_PROPOSAL_MAX_OPEN_PER_SERVER = 10;
export const FLEET_MEMBER_PROPOSAL_MAX_PER_HOUR = 5;
export const FLEET_MEMBER_REJECTION_BASE_COOLDOWN_MS = 60_000; // 60s * 2^(n-1)
export const FLEET_MEMBER_REJECTION_MAX_COOLDOWN_MS = 60 * 60_000; // cap at 60m
export const FLEET_PROTECTED_PROPOSAL_SLUGS = new Set([
  "vpsagent",
  "vpsagent-core",
  "vpsagent-runtime",
  "runtime-bridge",
  "caddy",
  "docker",
  "containerd",
  "ssh",
  "sshd",
  "tailscaled",
  "systemd",
  "ufw",
]);

export const FleetServerIdSchema = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{4,64}$/, "Invalid serverId format.");
export type FleetServerId = z.infer<typeof FleetServerIdSchema>;

export const FleetDirectionSchema = z.enum(["member_to_hub", "hub_to_member"]);
export type FleetDirection = z.infer<typeof FleetDirectionSchema>;

export const FleetOperationSchema = z.enum([
  "report",
  "rotate_key",
  "revoke",
  "pair_activate",
  "poll_proposals",
  "confirm_proposal",
  "proposal_status",
]);
export type FleetOperation = z.infer<typeof FleetOperationSchema>;

export const FleetMemberStatusSchema = z.enum([
  "active",
  "paused",
  "quarantined",
  "revoked",
]);
export type FleetMemberStatus = z.infer<typeof FleetMemberStatusSchema>;

export const FleetQuarantineReasonSchema = z.enum([
  "clone_detected",
  "key_conflict",
  "owner_quarantined",
]);
export type FleetQuarantineReason = z.infer<typeof FleetQuarantineReasonSchema>;

export const FleetMemberLinkStatusSchema = z.enum([
  "pending_confirmation",
  "active",
  "revoked",
  "repair_required",
]);
export type FleetMemberLinkStatus = z.infer<typeof FleetMemberLinkStatusSchema>;

export const FleetInviteStatusSchema = z.enum([
  "open",
  "pending_confirmation",
  "consumed",
  "expired",
  "locked",
]);
export type FleetInviteStatus = z.infer<typeof FleetInviteStatusSchema>;

export const FleetStateEventTypeSchema = z.enum([
  "paired",
  "key_rotated",
  "revoked",
  "quarantined_clone",
  "stale",
  "offline",
  "recovered",
  "paused",
  "resumed",
]);
export type FleetStateEventType = z.infer<typeof FleetStateEventTypeSchema>;

/**
 * Strict closed-enum member capacity report body.
 * Rejects any unexpected key or arbitrary text (no hostnames, app names, URLs, or logs).
 */
export const FleetMemberReportCountsSchema = z
  .object({
    appsTotal: z.number().int().nonnegative().max(10_000),
    appsRunning: z.number().int().nonnegative().max(10_000),
    appsStopped: z.number().int().nonnegative().max(10_000),
    appsError: z.number().int().nonnegative().max(10_000),
    appsProvisioningOrBuilding: z.number().int().nonnegative().max(10_000),
    previewsActive: z.number().int().nonnegative().max(10_000),
    companionsPostgres: z.number().int().nonnegative().max(10_000),
    companionsRedis: z.number().int().nonnegative().max(10_000),
  })
  .strict();

export const FleetMemberReportFilesystemSchema = z
  .object({
    deviceId: z
      .string()
      .regex(/^(?:dev:\d{1,20}|fs-\d{1,6})$/, "Invalid filesystem deviceId."),
    coveredRoles: z.array(DiskPathRoleSchema).min(1).max(4),
    totalMb: z.number().int().positive(),
    freeMb: z.number().int().nonnegative(),
    pendingGrowthMb: z.number().int().nonnegative().default(0),
    totalInodes: z.number().int().positive().nullable().default(null),
    freeInodes: z.number().int().nonnegative().nullable().default(null),
    pendingInodes: z.number().int().nonnegative().default(0),
  })
  .strict();

export const FleetMemberReportPayloadSchema = z
  .object({
    operationalState: ServerOperationalStateSchema,
    arch: ServerArchSchema,
    collectedAtMs: z.number().int().positive(),
    cpuWarmupComplete: z.boolean(),
    heavyWorkActive: z.boolean(),
    counts: FleetMemberReportCountsSchema,
    cpu: z
      .object({
        cores: z.number().int().min(1).max(4096),
        committedMcpu: z.number().int().nonnegative(),
        pendingMcpu: z.number().int().nonnegative().default(0),
        avgUtilization1mPercent: z.number().min(0).max(100).nullable(),
      })
      .strict(),
    memory: z
      .object({
        totalMb: z.number().int().positive(),
        availableMb: z.number().int().nonnegative().nullable(),
        committedMb: z.number().int().nonnegative(),
        pendingMb: z.number().int().nonnegative().default(0),
      })
      .strict(),
    filesystems: z.array(FleetMemberReportFilesystemSchema).max(16),
    pressure: ServerPressureSnapshotSchema.strict().optional(),
  })
  .strict();
export type FleetMemberReportPayload = z.infer<
  typeof FleetMemberReportPayloadSchema
>;

export const FleetEnvelopeSchema = z
  .object({
    v: z.literal(FLEET_PROTOCOL_VERSION),
    hubServerId: FleetServerIdSchema,
    memberServerId: FleetServerIdSchema,
    pairingGeneration: z.number().int().min(1),
    direction: FleetDirectionSchema,
    operation: FleetOperationSchema,
    seq: z.number().int().min(1),
    instanceBootNonce: z
      .string()
      .regex(/^[a-zA-Z0-9_-]{16,96}$/, "Invalid instanceBootNonce."),
    prevAckHash: z
      .string()
      .regex(/^[a-zA-Z0-9_-]{32,128}$/, "Invalid prevAckHash."),
    issuedAtMs: z.number().int().positive(),
    expiresAtMs: z.number().int().positive(),
    bodyDigest: z
      .string()
      .regex(/^[a-zA-Z0-9_-]{32,128}$/, "Invalid bodyDigest."),
  })
  .strict();
export type FleetEnvelope = z.infer<typeof FleetEnvelopeSchema>;

export const FleetSignedMessageSchema = z
  .object({
    envelope: FleetEnvelopeSchema,
    signature: z.string().min(40).max(256),
    body: z.unknown(),
  })
  .strict();
export type FleetSignedMessage = z.infer<typeof FleetSignedMessageSchema>;

export const FleetResponseEnvelopeSchema = z
  .object({
    v: z.literal(FLEET_PROTOCOL_VERSION),
    hubServerId: FleetServerIdSchema,
    memberServerId: FleetServerIdSchema,
    pairingGeneration: z.number().int().min(1),
    operation: FleetOperationSchema,
    requestSeq: z.number().int().min(1),
    requestBodyDigest: z.string().min(32).max(128),
    responseBodyDigest: z.string().min(32).max(128).optional(),
    status: z.enum(["ok", "rotated", "revoked"]),
    nextAckToken: z.string().min(24).max(128),
    issuedAtMs: z.number().int().positive(),
  })
  .strict();
export type FleetResponseEnvelope = z.infer<typeof FleetResponseEnvelopeSchema>;

export const FleetSignedResponseSchema = z
  .object({
    response: FleetResponseEnvelopeSchema,
    signature: z.string().min(40).max(256),
    body: z.unknown().optional(),
  })
  .strict();
export type FleetSignedResponse = z.infer<typeof FleetSignedResponseSchema>;

export const FleetRotateKeyBodySchema = z
  .object({
    newPublicKey: z.string().min(40).max(256),
    newKeyProofSignature: z.string().min(40).max(256),
  })
  .strict();
export type FleetRotateKeyBody = z.infer<typeof FleetRotateKeyBodySchema>;

export const FleetPairingHelloSchema = z
  .object({
    v: z.literal(FLEET_PROTOCOL_VERSION),
    inviteId: z.string().regex(/^[a-zA-Z0-9_-]{8,64}$/),
    inviteCode: z.string().min(16).max(128),
    memberServerId: FleetServerIdSchema,
    memberPublicKey: z.string().min(40).max(256),
    memberNonce: z.string().regex(/^[a-zA-Z0-9_-]{16,96}$/),
    memberProofSignature: z.string().min(40).max(256),
  })
  .strict();
export type FleetPairingHello = z.infer<typeof FleetPairingHelloSchema>;

export interface FleetKeypair {
  publicKeyB64: string;
  privateKeyB64: string;
}

/**
 * Deterministic canonical JSON serialization (recursively sorted object keys).
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
    .join(",")}}`;
}

export function sha256Base64Url(input: string | Buffer): string {
  return crypto.createHash("sha256").update(input).digest("base64url");
}

export function generateServerId(): string {
  return `srv_${crypto.randomBytes(12).toString("hex")}`;
}

export function generateRandomNonce(bytes = 24): string {
  return crypto.randomBytes(bytes).toString("base64url");
}

/**
 * Generates a single-use pairing invite code with 160 bits of CSPRNG entropy,
 * formatted in readable 4-character hex groups.
 */
export function generateFleetInviteCode(): string {
  const hex = crypto.randomBytes(20).toString("hex").toUpperCase();
  const groups: string[] = [];
  for (let i = 0; i < hex.length; i += 4) {
    groups.push(hex.slice(i, i + 4));
  }
  return groups.join("-");
}

export function normalizeInviteCode(raw: string): string {
  return raw.trim().toUpperCase().replace(/[\s-]+/g, "");
}

export function hashInviteCode(
  rawCode: string,
  saltB64: string,
): string {
  const normalized = normalizeInviteCode(rawCode);
  return crypto
    .createHash("sha256")
    .update(`vpsagent-fleet-invite-v1\0${saltB64}\0${normalized}`, "utf8")
    .digest("base64url");
}

export function verifyInviteCodeHash(
  rawCode: string,
  saltB64: string,
  expectedHashB64: string,
): boolean {
  const actual = Buffer.from(hashInviteCode(rawCode, saltB64), "utf8");
  const expected = Buffer.from(expectedHashB64, "utf8");
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

/**
 * Signs the pairing hello payload with the member's newly generated Ed25519 private key,
 * proving possession of the key and binding it to the invite ID, confirmed hub origin,
 * member server ID, and fresh member nonce.
 */
export function signPairingHelloProof(
  params: {
    inviteId: string;
    hubOrigin: string;
    memberServerId: string;
    memberPublicKey: string;
    memberNonce: string;
  },
  memberPrivateKeyB64: string,
): string {
  const key = importEd25519PrivateKey(memberPrivateKeyB64);
  const msg = Buffer.from(
    `vpsagent-pair-hello-v1\0${canonicalJson(params)}`,
    "utf8",
  );
  return crypto.sign(null, msg, key).toString("base64url");
}

export function verifyPairingHelloProof(
  params: {
    inviteId: string;
    hubOrigin: string;
    memberServerId: string;
    memberPublicKey: string;
    memberNonce: string;
  },
  signatureB64: string,
): boolean {
  try {
    const key = importEd25519PublicKey(params.memberPublicKey);
    const msg = Buffer.from(
      `vpsagent-pair-hello-v1\0${canonicalJson(params)}`,
      "utf8",
    );
    return crypto.verify(
      null,
      msg,
      key,
      Buffer.from(signatureB64, "base64url"),
    );
  } catch {
    return false;
  }
}

/**
 * Computes the short human-verifiable authentication string (SAS) shown in BOTH dashboards
 * during pairing before either owner activates the link.
 */
export function computePairingSas(params: {
  hubServerId: string;
  hubPublicKey: string;
  memberServerId: string;
  memberPublicKey: string;
  hubOrigin: string;
  hubNonce: string;
  memberNonce: string;
}): string {
  const material = [
    "vpsagent-pair-v1",
    params.hubServerId,
    params.hubPublicKey,
    params.memberServerId,
    params.memberPublicKey,
    params.hubOrigin,
    params.hubNonce,
    params.memberNonce,
  ].join("\0");
  const digest = crypto.createHash("sha256").update(material, "utf8").digest();
  const numeric = digest.readUInt32BE(0) % 1_000_000;
  const digits = String(numeric).padStart(6, "0");
  const fp = digest.subarray(4, 8).toString("hex").toUpperCase();
  return `${digits.slice(0, 3)}-${digits.slice(3)} (${fp.slice(0, 4)}-${fp.slice(4)})`;
}

export function generateFleetKeypair(): FleetKeypair {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "der" },
    privateKeyEncoding: { type: "pkcs8", format: "der" },
  });
  return {
    publicKeyB64: publicKey.toString("base64url"),
    privateKeyB64: privateKey.toString("base64url"),
  };
}

function importEd25519PublicKey(publicKeyB64: string): crypto.KeyObject {
  return crypto.createPublicKey({
    key: Buffer.from(publicKeyB64, "base64url"),
    format: "der",
    type: "spki",
  });
}

function importEd25519PrivateKey(privateKeyB64: string): crypto.KeyObject {
  return crypto.createPrivateKey({
    key: Buffer.from(privateKeyB64, "base64url"),
    format: "der",
    type: "pkcs8",
  });
}

export function isValidEd25519PublicKey(publicKeyB64: string): boolean {
  try {
    const key = importEd25519PublicKey(publicKeyB64);
    return key.asymmetricKeyType === "ed25519";
  } catch {
    return false;
  }
}

export function signFleetEnvelope(
  envelope: FleetEnvelope,
  privateKeyB64: string,
): string {
  const key = importEd25519PrivateKey(privateKeyB64);
  const message = Buffer.from(
    `vpsagent-fleet-env-v1\0${canonicalJson(envelope)}`,
    "utf8",
  );
  return crypto.sign(null, message, key).toString("base64url");
}

export function verifyFleetEnvelope(
  envelope: FleetEnvelope,
  signatureB64: string,
  publicKeyB64: string,
): boolean {
  try {
    const key = importEd25519PublicKey(publicKeyB64);
    const message = Buffer.from(
      `vpsagent-fleet-env-v1\0${canonicalJson(envelope)}`,
      "utf8",
    );
    const sig = Buffer.from(signatureB64, "base64url");
    return crypto.verify(null, message, key, sig);
  } catch {
    return false;
  }
}

export function signFleetResponse(
  response: FleetResponseEnvelope,
  privateKeyB64: string,
): string {
  const key = importEd25519PrivateKey(privateKeyB64);
  const message = Buffer.from(
    `vpsagent-fleet-res-v1\0${canonicalJson(response)}`,
    "utf8",
  );
  return crypto.sign(null, message, key).toString("base64url");
}

export function verifyFleetResponse(
  response: FleetResponseEnvelope,
  signatureB64: string,
  publicKeyB64: string,
): boolean {
  try {
    const key = importEd25519PublicKey(publicKeyB64);
    const message = Buffer.from(
      `vpsagent-fleet-res-v1\0${canonicalJson(response)}`,
      "utf8",
    );
    const sig = Buffer.from(signatureB64, "base64url");
    return crypto.verify(null, message, key, sig);
  } catch {
    return false;
  }
}

/**
 * Signs proof-of-possession for a new Ed25519 key during link key rotation.
 */
export function signKeyRotationProof(
  params: {
    hubServerId: string;
    memberServerId: string;
    pairingGeneration: number;
    seq: number;
    oldPublicKey: string;
    newPublicKey: string;
  },
  newPrivateKeyB64: string,
): string {
  const key = importEd25519PrivateKey(newPrivateKeyB64);
  const msg = Buffer.from(
    `vpsagent-fleet-rotate-v1\0${canonicalJson(params)}`,
    "utf8",
  );
  return crypto.sign(null, msg, key).toString("base64url");
}

export function verifyKeyRotationProof(
  params: {
    hubServerId: string;
    memberServerId: string;
    pairingGeneration: number;
    seq: number;
    oldPublicKey: string;
    newPublicKey: string;
  },
  proofSignatureB64: string,
): boolean {
  try {
    const key = importEd25519PublicKey(params.newPublicKey);
    const msg = Buffer.from(
      `vpsagent-fleet-rotate-v1\0${canonicalJson(params)}`,
      "utf8",
    );
    return crypto.verify(
      null,
      msg,
      key,
      Buffer.from(proofSignatureB64, "base64url"),
    );
  } catch {
    return false;
  }
}

export function isTailscaleDomain(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase().replace(/\.+$/, "");
  return clean.endsWith(".ts.net") && clean.length > ".ts.net".length;
}

function isTailscaleCgnatIp(ip: string): boolean {
  const clean = ip.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  // IPv4 100.64.0.0/10 (RFC 6598, Tailscale CGNAT) — exclude 100.100.100.200 Alibaba metadata!
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(clean);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    const c = Number(v4[3]);
    const d = Number(v4[4]);
    if (a === 100 && b === 100 && c === 100 && d === 200) return false;
    return a === 100 && b >= 64 && b <= 127;
  }
  // Tailscale IPv6 ULA range fd7a:115c:a1e0::/48
  return clean.startsWith("fd7a:115c:a1e0:");
}

function isLoopbackIp(ip: string): boolean {
  const clean = ip.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  if (clean === "::1" || clean === "0:0:0:0:0:0:0:1" || clean === "::") return true;
  if (clean.startsWith("127.") || clean.startsWith("0.")) return true;
  if (clean.startsWith("::ffff:127.")) return true;
  return false;
}

export interface ValidateFleetOriginOptions {
  /** Allow owner-approved Tailscale `*.ts.net` (`100.64.0.0/10`) private transport. Default: true. */
  allowTailscaleCgnat?: boolean;
  /** Allow an explicitly owner-approved private RFC1918/ULA endpoint. Default: false. */
  allowApprovedPrivateEndpoint?: boolean;
  lookupFn?: HostLookupFn;
}

/**
 * Validates an owner-configured fleet HTTPS origin (hub or dashboard link).
 * Enforces exact `https://host[:port]` origin syntax (no userinfo, path, query, or fragment),
 * blocks loopback, cloud metadata, and unapproved internal destinations.
 */
export function validateFleetOrigin(
  rawOrigin: string,
  options?: Pick<
    ValidateFleetOriginOptions,
    "allowTailscaleCgnat" | "allowApprovedPrivateEndpoint"
  >,
): string {
  const trimmed = rawOrigin.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid fleet HTTPS origin "${rawOrigin}".`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Fleet origins must use https://.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Fleet origins must not contain embedded credentials.");
  }
  if (
    (parsed.pathname && parsed.pathname !== "/") ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error("Fleet origins must not include a path, query, or fragment.");
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "metadata.google.internal" ||
    host === "metadata" ||
    host === "instance-data"
  ) {
    throw new Error(`Blocked fleet host "${parsed.hostname}".`);
  }
  if (net.isIP(host) === 0 && !host.includes(".")) {
    throw new Error(`Blocked single-label internal host "${parsed.hostname}".`);
  }

  if (net.isIP(host) !== 0 || host.includes(":")) {
    assertFleetIpAllowed(host, parsed.hostname, {
      isTailscaleHost: false,
      allowTailscaleCgnat: options?.allowTailscaleCgnat ?? true,
      allowApprovedPrivateEndpoint: options?.allowApprovedPrivateEndpoint ?? false,
    });
  }

  return parsed.origin;
}

function assertFleetIpAllowed(
  ip: string,
  rawHost: string,
  opts: {
    isTailscaleHost: boolean;
    allowTailscaleCgnat: boolean;
    allowApprovedPrivateEndpoint: boolean;
  },
): void {
  // Unconditionally block cloud metadata, link-local, and loopback — even for approved private endpoints.
  if (isLoopbackIp(ip)) {
    throw new Error(`Blocked loopback host "${rawHost}".`);
  }
  assertAllowedIpAddress(ip, rawHost, { allowPrivateNetwork: true });

  if (opts.allowApprovedPrivateEndpoint) {
    return;
  }
  if (opts.allowTailscaleCgnat && opts.isTailscaleHost && isTailscaleCgnatIp(ip)) {
    return;
  }
  // Otherwise enforce public-only IP check
  assertAllowedIpAddress(ip, rawHost, { allowPrivateNetwork: false });
}

/**
 * Validates a fleet HTTPS origin AND resolves its DNS records at connection time,
 * returning pinned validated IP addresses so callers can bind the TLS socket directly
 * (preventing DNS-rebinding attacks while preserving hostname SNI & certificate checks).
 */
export async function resolveAndValidateFleetOrigin(
  rawOrigin: string,
  options?: ValidateFleetOriginOptions,
): Promise<{
  origin: string;
  hostname: string;
  port: number;
  addresses: Array<{ address: string; family: number }>;
}> {
  const origin = validateFleetOrigin(rawOrigin, options);
  const parsed = new URL(origin);
  const hostname = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : 443;
  const allowTailscaleCgnat = options?.allowTailscaleCgnat ?? true;
  const allowApprovedPrivateEndpoint = options?.allowApprovedPrivateEndpoint ?? false;
  const tailscaleHost = isTailscaleDomain(hostname);

  const ipFamily = net.isIP(hostname);
  if (ipFamily !== 0 || hostname.includes(":")) {
    assertFleetIpAllowed(hostname, parsed.hostname, {
      isTailscaleHost: false,
      allowTailscaleCgnat,
      allowApprovedPrivateEndpoint,
    });
    return {
      origin,
      hostname,
      port,
      addresses: [{ address: hostname, family: ipFamily || 6 }],
    };
  }

  const records = options?.lookupFn
    ? await options.lookupFn(hostname)
    : await dns.promises.lookup(hostname, { all: true, verbatim: true });

  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`Could not resolve fleet host "${parsed.hostname}".`);
  }

  for (const record of records) {
    assertFleetIpAllowed(record.address, parsed.hostname, {
      isTailscaleHost: tailscaleHost,
      allowTailscaleCgnat,
      allowApprovedPrivateEndpoint,
    });
  }

  return {
    origin,
    hostname,
    port,
    addresses: records.map((r) => ({ address: r.address, family: r.family })),
  };
}

/**
 * Out-of-database encrypted storage for fleet Ed25519 private keys (`fleet-link.key`, mode `0600`).
 * Never stored inside `registry.db`, and explicitly excluded from backups by `runtime-bridge.py`.
 */
export interface FleetKeyRingData {
  hub?: {
    serverId: string;
    publicKeyB64: string;
    privateKeyB64: string;
  } | null;
  member?: {
    serverId: string;
    publicKeyB64: string;
    privateKeyB64: string;
  } | null;
  pendingMember?: {
    serverId: string;
    publicKeyB64: string;
    privateKeyB64: string;
  } | null;
}

const FleetKeyRingSchema = z.object({
  hub: z
    .object({
      serverId: FleetServerIdSchema,
      publicKeyB64: z.string().min(40),
      privateKeyB64: z.string().min(40),
    })
    .nullable()
    .optional(),
  member: z
    .object({
      serverId: FleetServerIdSchema,
      publicKeyB64: z.string().min(40),
      privateKeyB64: z.string().min(40),
    })
    .nullable()
    .optional(),
  pendingMember: z
    .object({
      serverId: FleetServerIdSchema,
      publicKeyB64: z.string().min(40),
      privateKeyB64: z.string().min(40),
    })
    .nullable()
    .optional(),
});

export class FleetKeyFileStore {
  private readonly filePath: string | null;
  private readonly encKey: Buffer;
  private readonly fallbackEncKeys: Buffer[];
  private memoryRing: FleetKeyRingData = {};

  constructor(options: {
    filePath: string | null;
    encryptionSecret: string;
    fallbackEncryptionSecrets?: readonly string[];
  }) {
    if (!options.encryptionSecret || options.encryptionSecret.trim().length < 16) {
      throw new Error("FleetKeyFileStore requires an encryption secret (>= 16 chars).");
    }
    this.filePath = options.filePath;
    const derive = (secret: string) =>
      crypto
        .createHash("sha256")
        .update(`vpsagent-fleet-keyfile-v1\0${secret}`, "utf8")
        .digest();
    this.encKey = derive(options.encryptionSecret);
    this.fallbackEncKeys = (options.fallbackEncryptionSecrets ?? [])
      .filter(
        (s) =>
          typeof s === "string" &&
          s.trim().length >= 16 &&
          s !== options.encryptionSecret,
      )
      .map(derive);
  }

  getPath(): string | null {
    return this.filePath;
  }

  private decryptWithKey(
    key: Buffer,
    iv: Buffer,
    tag: Buffer,
    ciphertext: Buffer,
  ): string {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString("utf8");
  }

  read(): FleetKeyRingData {
    if (this.filePath === null) {
      return structuredClone(this.memoryRing);
    }
    if (!fs.existsSync(this.filePath)) {
      return {};
    }
    const raw = fs.readFileSync(this.filePath, "utf8").trim();
    if (!raw) return {};
    const parts = raw.split(":");
    if (parts.length !== 4 || parts[0] !== "fk1") {
      throw new Error("Invalid fleet-link.key format.");
    }
    const iv = Buffer.from(parts[1]!, "base64");
    const tag = Buffer.from(parts[2]!, "base64");
    const ciphertext = Buffer.from(parts[3]!, "base64");

    let plaintext: string | null = null;
    let migratedFromFallback = false;
    try {
      plaintext = this.decryptWithKey(this.encKey, iv, tag, ciphertext);
    } catch (primaryErr) {
      for (const fallbackKey of this.fallbackEncKeys) {
        try {
          plaintext = this.decryptWithKey(fallbackKey, iv, tag, ciphertext);
          migratedFromFallback = true;
          break;
        } catch {
          // try next fallback key
        }
      }
      if (plaintext === null) {
        throw primaryErr;
      }
    }

    const parsed = FleetKeyRingSchema.parse(JSON.parse(plaintext));
    const result: FleetKeyRingData = {
      hub: parsed.hub ?? null,
      member: parsed.member ?? null,
      pendingMember: parsed.pendingMember ?? null,
    };
    if (migratedFromFallback) {
      // Seamlessly re-encrypt legacy session-secret keyfile with stable data-encryption key
      try {
        this.write(result);
      } catch {
        // Non-fatal: still return decrypted ring
      }
    }
    return result;
  }

  write(data: FleetKeyRingData): void {
    const validated = FleetKeyRingSchema.parse(data);
    const normalized: FleetKeyRingData = {
      hub: validated.hub ?? null,
      member: validated.member ?? null,
      pendingMember: validated.pendingMember ?? null,
    };
    if (this.filePath === null) {
      this.memoryRing = structuredClone(normalized);
      return;
    }
    const dir = path.dirname(path.resolve(this.filePath));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", this.encKey, iv);
    const plaintext = Buffer.from(JSON.stringify(normalized), "utf8");
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    const encoded = `fk1:${iv.toString("base64")}:${tag.toString("base64")}:${encrypted.toString("base64")}\n`;
    const tmpPath = `${this.filePath}.tmp`;
    fs.writeFileSync(tmpPath, encoded, { mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, this.filePath);
    fs.chmodSync(this.filePath, 0o600);
  }

  clearMemberKey(): void {
    const current = this.read();
    this.write({ ...current, member: null, pendingMember: null });
  }

  clearHubKey(): void {
    const current = this.read();
    this.write({ ...current, hub: null });
  }
}

// ---------------------------------------------------------------------------
// Fleet AI Grants (PR 6: strict isolation, mandatory expiry, explicit targeting)
// ---------------------------------------------------------------------------

export const FleetGrantAppTargetSchema = z
  .object({
    serverId: FleetServerIdSchema,
    slug: z
      .string()
      .trim()
      .min(1)
      .max(63)
      .transform((value) => validateAppSlug(value)),
  })
  .strict();
export type FleetGrantAppTarget = z.infer<typeof FleetGrantAppTargetSchema>;

export const FleetGrantCreateInputSchema = z
  .object({
    tokenId: z.string().trim().min(1).max(128),
    label: z.string().trim().min(1).max(80).default("Fleet access grant"),
    serverReadIds: z
      .array(FleetServerIdSchema)
      .max(FLEET_GRANT_MAX_SERVERS)
      .default([]),
    appTargets: z
      .array(FleetGrantAppTargetSchema)
      .max(FLEET_GRANT_MAX_APP_TARGETS)
      .default([]),
    canProposeRestarts: z.boolean().optional(),
    expiresInHours: z
      .number()
      .finite()
      .min(FLEET_GRANT_MIN_TTL_HOURS)
      .max(FLEET_GRANT_MAX_TTL_HOURS)
      .default(24),
  })
  .strict()
  .refine(
    (data) => data.serverReadIds.length > 0 || data.appTargets.length > 0,
    {
      message:
        "A fleet grant must include at least one serverReadId or explicit (serverId, slug) app target.",
    },
  );
export type FleetGrantCreateInput = z.infer<typeof FleetGrantCreateInputSchema>;

export interface FleetGrantRecord {
  id: string;
  tokenId: string;
  label: string;
  serverReadIds: string[];
  appTargets: FleetGrantAppTarget[];
  canProposeRestarts: boolean;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
}

export interface EffectiveFleetGrants {
  activeGrantIds: string[];
  hasAnyGrant: boolean;
  hasServerRead: boolean;
  serverReadIds: Set<string>;
  appTargetsByServer: Map<string, Set<string>>;
  restartTargetsByServer: Map<string, Set<string>>;
  grantIdsByServerRead: Map<string, string[]>;
  grantIdsByAppServer: Map<string, string[]>;
  /** Keyed by `${serverId}\0${slug}` for exact per-app usage tracking. */
  grantIdsByAppTarget: Map<string, string[]>;
}

/**
 * Evaluates a set of fleet grants strictly at `nowMs`.
 * Revoked or expired grants are ignored immediately.
 */
export function evaluateEffectiveFleetGrants(
  grants: readonly FleetGrantRecord[],
  nowMs: number,
): EffectiveFleetGrants {
  const activeGrantIds: string[] = [];
  const serverReadIds = new Set<string>();
  const appTargetsByServer = new Map<string, Set<string>>();
  const restartTargetsByServer = new Map<string, Set<string>>();
  const grantIdsByServerRead = new Map<string, string[]>();
  const grantIdsByAppServer = new Map<string, string[]>();
  const grantIdsByAppTarget = new Map<string, string[]>();

  for (const grant of grants) {
    if (grant.revokedAt !== null) continue;
    const expiresAtMs = Date.parse(grant.expiresAt);
    if (!Number.isFinite(expiresAtMs) || nowMs >= expiresAtMs) continue;

    let contributed = false;

    for (const serverId of grant.serverReadIds) {
      serverReadIds.add(serverId);
      const list = grantIdsByServerRead.get(serverId) ?? [];
      list.push(grant.id);
      grantIdsByServerRead.set(serverId, list);
      contributed = true;
    }

    for (const target of grant.appTargets) {
      let slugSet = appTargetsByServer.get(target.serverId);
      if (!slugSet) {
        slugSet = new Set<string>();
        appTargetsByServer.set(target.serverId, slugSet);
      }
      slugSet.add(target.slug);
      if (grant.canProposeRestarts !== false) {
        let restartSet = restartTargetsByServer.get(target.serverId);
        if (!restartSet) {
          restartSet = new Set<string>();
          restartTargetsByServer.set(target.serverId, restartSet);
        }
        restartSet.add(target.slug);
      }
      const list = grantIdsByAppServer.get(target.serverId) ?? [];
      if (!list.includes(grant.id)) list.push(grant.id);
      grantIdsByAppServer.set(target.serverId, list);
      const targetKey = `${target.serverId}\0${target.slug}`;
      const targetList = grantIdsByAppTarget.get(targetKey) ?? [];
      if (!targetList.includes(grant.id)) targetList.push(grant.id);
      grantIdsByAppTarget.set(targetKey, targetList);
      contributed = true;
    }

    if (contributed) {
      activeGrantIds.push(grant.id);
    }
  }

  return {
    activeGrantIds,
    hasAnyGrant: activeGrantIds.length > 0,
    hasServerRead: serverReadIds.size > 0,
    serverReadIds,
    appTargetsByServer,
    restartTargetsByServer,
    grantIdsByServerRead,
    grantIdsByAppServer,
    grantIdsByAppTarget,
  };
}

// ---------------------------------------------------------------------------
// PR 7: Member-opt-in, locally approved restart proposals & correlated status
// ---------------------------------------------------------------------------

/** Strictly ONLY `restart_app` is allowed in the remote proposal protocol. */
export const FleetProposalActionSchema = z.literal("restart_app");
export type FleetProposalAction = z.infer<typeof FleetProposalActionSchema>;

export const FleetProposalStatusSchema = z.enum([
  "requested",
  "awaiting_approval",
  "running",
  "succeeded",
  "failed",
  "rejected",
  "expired",
  "cancelled",
  "unknown",
]);
export type FleetProposalStatus = z.infer<typeof FleetProposalStatusSchema>;

export const FLEET_PROPOSAL_OPEN_STATUSES: ReadonlySet<FleetProposalStatus> =
  new Set(["requested", "awaiting_approval", "running"]);

export const FLEET_PROPOSAL_TERMINAL_STATUSES: ReadonlySet<FleetProposalStatus> =
  new Set(["succeeded", "failed", "rejected", "expired", "cancelled"]);

export const FleetProposalReasonCodeSchema = z.enum([
  "none",
  "member_disabled",
  "app_not_allowlisted",
  "protected_target",
  "app_not_found",
  "rate_limited",
  "rejection_cooldown",
  "queue_full",
  "digest_mismatch",
  "app_revision_changed",
  "expired",
  "owner_rejected",
  "grant_revoked_or_expired",
  "link_revoked",
  "hub_unreachable",
  "confirm_expired",
  "challenge_mismatch",
  "execution_failed",
  "duplicate_ignored",
  "hub_contact_lost",
]);
export type FleetProposalReasonCode = z.infer<
  typeof FleetProposalReasonCodeSchema
>;

export const FleetOperationIdSchema = z
  .string()
  .regex(/^fop_[a-zA-Z0-9_-]{16,48}$/, "Invalid operationId format.");

export function generateProposalOperationId(): string {
  return `fop_${crypto.randomBytes(16).toString("hex")}`;
}

export function isProtectedProposalSlug(slug: string): boolean {
  const normalized = slug.trim().toLowerCase();
  return (
    FLEET_PROTECTED_PROPOSAL_SLUGS.has(normalized) ||
    normalized.startsWith("vpsagent-")
  );
}

/**
 * Immutable digest binding a remote restart proposal to its exact parameters,
 * pairing generation, target server, app slug, and expiry.
 */
export function computeProposalRequestDigest(params: {
  operationId: string;
  pairingGeneration: number;
  hubServerId: string;
  memberServerId: string;
  action: FleetProposalAction;
  slug: string;
  expiresAtMs: number;
}): string {
  return sha256Base64Url(
    canonicalJson({
      domain: "vpsagent-fleet-proposal-v1",
      operationId: params.operationId,
      pairingGeneration: params.pairingGeneration,
      hubServerId: params.hubServerId,
      memberServerId: params.memberServerId,
      action: params.action,
      slug: params.slug,
      expiresAtMs: params.expiresAtMs,
    }),
  );
}

/**
 * Deterministic fingerprint of a local app's spec & revision on the member.
 * If the app is updated/redeployed/changed between proposal receipt and approval,
 * the revision changes and the restart is refused.
 */
export function computeAppRevisionFingerprint(app: {
  slug: string;
  updatedAt: string;
  image: string | null;
  gitRepoUrl: string | null;
  gitBranch: string | null;
  dockerfilePath: string | null;
  internalPort: number;
  cpuLimit: string;
  memoryLimitMb: number;
  domain: string | null;
}): string {
  const digest = crypto
    .createHash("sha256")
    .update(
      canonicalJson({
        slug: app.slug,
        updatedAt: app.updatedAt,
        image: app.image,
        gitRepoUrl: app.gitRepoUrl,
        gitBranch: app.gitBranch,
        dockerfilePath: app.dockerfilePath,
        internalPort: app.internalPort,
        cpuLimit: app.cpuLimit,
        memoryLimitMb: app.memoryLimitMb,
        domain: app.domain,
      }),
      "utf8",
    )
    .digest("hex")
    .slice(0, 24);
  return `rev_${digest}`;
}

/**
 * Sanitizes a hub-claimed initiator label for display on the member (always shown
 * with an "unverified by this server" banner — never trusted for authorization).
 */
export function sanitizeUnverifiedInitiatorLabel(raw: string): string {
  const cleaned = raw.replace(/[\r\n\t\x00-\x1f\x7f]/g, " ").trim();
  return (cleaned || "Hub request").slice(0, 64);
}

export const FleetWireProposalSchema = z
  .object({
    operationId: FleetOperationIdSchema,
    pairingGeneration: z.number().int().min(1),
    action: FleetProposalActionSchema,
    slug: z
      .string()
      .trim()
      .min(1)
      .max(63)
      .transform((value) => validateAppSlug(value)),
    requestDigest: z.string().min(32).max(128),
    createdAtMs: z.number().int().positive(),
    expiresAtMs: z.number().int().positive(),
    unverifiedInitiatorLabel: z.string().min(1).max(64),
  })
  .strict();
export type FleetWireProposal = z.infer<typeof FleetWireProposalSchema>;

export const FleetPollProposalsRequestBodySchema = z.object({}).strict();
export const FleetPollProposalsResponseBodySchema = z
  .object({
    proposal: FleetWireProposalSchema.nullable(),
  })
  .strict();

export const FleetProposalConfirmationPayloadSchema = z
  .object({
    v: z.literal(FLEET_PROTOCOL_VERSION),
    hubServerId: FleetServerIdSchema,
    memberServerId: FleetServerIdSchema,
    pairingGeneration: z.number().int().min(1),
    operationId: FleetOperationIdSchema,
    requestDigest: z.string().min(32).max(128),
    memberChallenge: z.string().regex(/^[a-zA-Z0-9_-]{16,96}$/),
    issuedAtMs: z.number().int().positive(),
    expiresAtMs: z.number().int().positive(),
  })
  .strict();
export type FleetProposalConfirmationPayload = z.infer<
  typeof FleetProposalConfirmationPayloadSchema
>;

export function signProposalConfirmation(
  payload: FleetProposalConfirmationPayload,
  hubPrivateKeyB64: string,
): string {
  const msg = Buffer.from(
    `vpsagent-fleet-confirm-v1\n${canonicalJson(payload)}`,
    "utf8",
  );
  const key = crypto.createPrivateKey({
    key: Buffer.from(hubPrivateKeyB64, "base64"),
    format: "der",
    type: "pkcs8",
  });
  return crypto.sign(null, msg, key).toString("base64");
}

export function verifyProposalConfirmation(
  payload: FleetProposalConfirmationPayload,
  signatureB64: string,
  hubPublicKeyB64: string,
): boolean {
  try {
    const msg = Buffer.from(
      `vpsagent-fleet-confirm-v1\n${canonicalJson(payload)}`,
      "utf8",
    );
    const key = crypto.createPublicKey({
      key: Buffer.from(hubPublicKeyB64, "base64"),
      format: "der",
      type: "spki",
    });
    return crypto.verify(null, msg, key, Buffer.from(signatureB64, "base64"));
  } catch {
    return false;
  }
}

export const FleetConfirmProposalRequestBodySchema = z
  .object({
    operationId: FleetOperationIdSchema,
    requestDigest: z.string().min(32).max(128),
    memberChallenge: z.string().regex(/^[a-zA-Z0-9_-]{16,96}$/),
  })
  .strict();

export const FleetConfirmProposalResponseBodySchema = z.discriminatedUnion(
  "confirmed",
  [
    z
      .object({
        confirmed: z.literal(true),
        confirmation: FleetProposalConfirmationPayloadSchema,
        confirmationSignature: z.string().min(40).max(256),
      })
      .strict(),
    z
      .object({
        confirmed: z.literal(false),
        reasonCode: FleetProposalReasonCodeSchema,
      })
      .strict(),
  ],
);

export const FleetProposalStatusReportBodySchema = z
  .object({
    operationId: FleetOperationIdSchema,
    pairingGeneration: z.number().int().min(1),
    requestDigest: z.string().min(32).max(128),
    status: FleetProposalStatusSchema,
    reasonCode: FleetProposalReasonCodeSchema,
    updatedAtMs: z.number().int().positive(),
  })
  .strict();
export type FleetProposalStatusReportBody = z.infer<
  typeof FleetProposalStatusReportBodySchema
>;

export interface FleetHubProposalRecord {
  operationId: string;
  serverId: string;
  pairingGeneration: number;
  action: FleetProposalAction;
  slug: string;
  requestDigest: string;
  initiatorKind: "owner" | "ai_pass";
  initiatorTokenId: string | null;
  initiatorLabel: string;
  status: FleetProposalStatus;
  reasonCode: FleetProposalReasonCode;
  deliveredAt: string | null;
  confirmedAt: string | null;
  createdAt: string;
  expiresAt: string;
  updatedAt: string;
}

export interface FleetMemberProposalRecord {
  pairingGeneration: number;
  operationId: string;
  hubServerId: string;
  hubOrigin: string;
  action: FleetProposalAction;
  slug: string;
  requestDigest: string;
  capturedAppRevision: string;
  unverifiedInitiatorLabel: string;
  status: FleetProposalStatus;
  reasonCode: FleetProposalReasonCode;
  claimedForExecution: boolean;
  statusSyncedToHub: boolean;
  createdAt: string;
  expiresAt: string;
  decidedAt: string | null;
  executedAt: string | null;
  updatedAt: string;
}

export interface FleetMemberProposalPolicy {
  allowRemoteProposals: boolean;
  allowedSlugs: string[];
}

export function computeRejectionCooldownMs(consecutiveRejections: number): number {
  if (consecutiveRejections <= 0) return 0;
  const exponent = Math.min(10, consecutiveRejections - 1);
  return Math.min(
    FLEET_MEMBER_REJECTION_MAX_COOLDOWN_MS,
    FLEET_MEMBER_REJECTION_BASE_COOLDOWN_MS * 2 ** exponent,
  );
}
