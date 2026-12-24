import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  type HostLookupFn,
  parseS3Endpoint,
  redactSecrets,
  resolveAndValidateHttpTarget,
} from "@vpsagent/shared";

const ENVELOPE_MAGIC = Buffer.from("VPB2", "ascii");
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const HEADER_BYTES = ENVELOPE_MAGIC.length + IV_BYTES;
const MAX_DOWNLOAD_BYTES = 110 * 1024 * 1024; // 100 MB archive + framing headroom

export interface S3TargetConfig {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export interface S3TransportOptions {
  lookupFn?: HostLookupFn | undefined;
  /** Test-only escape hatch for loopback mock S3 servers. Never true in production. */
  allowPrivateNetworkForTest?: boolean | undefined;
  timeoutMs?: number | undefined;
}

export class BackupIntegrityError extends Error {}

/**
 * Single-pass AES-256-GCM envelope format (`VPB2`):
 *   [4B magic "VPB2"][12B random IV][ciphertext...][16B GCM auth tag]
 * Putting the auth tag at the end allows both encryption and decryption to
 * stream chunk-by-chunk with constant ~64 KB memory usage.
 */
export function encryptBackupBlob(
  plaintext: Buffer,
  key: Buffer,
  aad: string,
): Buffer {
  if (key.length !== 32) {
    throw new Error("Backup encryption key must be 32 bytes.");
  }
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([ENVELOPE_MAGIC, iv, encrypted, tag]);
}

export function decryptBackupBlob(
  blob: Buffer,
  key: Buffer,
  aad: string,
): Buffer {
  if (key.length !== 32) {
    throw new Error("Backup encryption key must be 32 bytes.");
  }
  if (
    blob.length < HEADER_BYTES + AUTH_TAG_BYTES ||
    !blob.subarray(0, ENVELOPE_MAGIC.length).equals(ENVELOPE_MAGIC)
  ) {
    throw new Error("Encrypted backup format is invalid or corrupted.");
  }
  const iv = blob.subarray(ENVELOPE_MAGIC.length, HEADER_BYTES);
  const ciphertext = blob.subarray(HEADER_BYTES, blob.length - AUTH_TAG_BYTES);
  const tag = blob.subarray(blob.length - AUTH_TAG_BYTES);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error(
      "Could not decrypt backup. The encryption key may have changed or the file was tampered with.",
    );
  }
}

/**
 * Streams a plaintext ReadableStream into an encrypted `VPB2` file on disk in
 * a single pass (~64 KB RAM), returning plaintext size/hash and ciphertext
 * size/hash (ready for AWS SigV4 streaming upload with zero re-reading).
 */
export async function encryptStreamToFile(params: {
  source: ReadableStream<Uint8Array>;
  destPath: string;
  key: Buffer;
  aad: string;
  maxPlaintextBytes: number;
}): Promise<{
  plaintextBytes: number;
  plaintextSha256: string;
  ciphertextBytes: number;
  ciphertextSha256: string;
}> {
  if (params.key.length !== 32) {
    throw new Error("Backup encryption key must be 32 bytes.");
  }
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv("aes-256-gcm", params.key, iv);
  cipher.setAAD(Buffer.from(params.aad, "utf8"));

  const plainHash = crypto.createHash("sha256");
  const cipherHash = crypto.createHash("sha256");
  const out = fs.createWriteStream(params.destPath, { mode: 0o600 });

  let plaintextBytes = 0;
  let ciphertextBytes = 0;

  const writeChunk = async (buf: Buffer): Promise<void> => {
    if (buf.length === 0) return;
    cipherHash.update(buf);
    ciphertextBytes += buf.length;
    if (!out.write(buf)) {
      await new Promise<void>((resolve, reject) => {
        const onDrain = () => {
          cleanup();
          resolve();
        };
        const onError = (err: Error) => {
          cleanup();
          reject(err);
        };
        const cleanup = () => {
          out.off("drain", onDrain);
          out.off("error", onError);
        };
        out.on("drain", onDrain);
        out.on("error", onError);
      });
    }
  };

  const reader = params.source.getReader();
  try {
    await writeChunk(ENVELOPE_MAGIC);
    await writeChunk(iv);

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      plaintextBytes += value.byteLength;
      if (plaintextBytes > params.maxPlaintextBytes) {
        await reader.cancel(new Error("Archive exceeds limit.")).catch(() => {});
        throw new Error("Recovery point archive exceeds the 100 MB limit.");
      }
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      plainHash.update(chunk);
      await writeChunk(cipher.update(chunk));
    }

    await writeChunk(cipher.final());
    await writeChunk(cipher.getAuthTag());

    await new Promise<void>((resolve, reject) => {
      out.end(() => resolve());
      out.on("error", reject);
    });

    return {
      plaintextBytes,
      plaintextSha256: plainHash.digest("hex"),
      ciphertextBytes,
      ciphertextSha256: cipherHash.digest("hex"),
    };
  } catch (err) {
    out.destroy();
    fs.rmSync(params.destPath, { force: true });
    throw err;
  } finally {
    reader.releaseLock();
  }
}

interface DecryptStreamOptions {
  source: NodeJS.ReadableStream;
  key: Buffer;
  aad: string;
  maxCiphertextBytes?: number;
}

export function decryptStreamToFile(params: DecryptStreamOptions & { destPath: string }) {
  return decryptStream(params, params.destPath);
}

/** Use the restore decoder, but never stage plaintext on disk during a check. */
export function verifyBackupStream(params: DecryptStreamOptions) {
  return decryptStream(params);
}

async function decryptStream(
  params: DecryptStreamOptions,
  destPath?: string,
): Promise<{ plaintextSha256: string; plaintextBytes: number }> {
  if (params.key.length !== 32) {
    throw new Error("Backup encryption key must be 32 bytes.");
  }
  const maxBytes = params.maxCiphertextBytes ?? MAX_DOWNLOAD_BYTES;
  const plainHash = crypto.createHash("sha256");
  let plaintextBytes = 0;
  let totalIn = 0;
  let headerBuf: Buffer = Buffer.alloc(0);
  let tailBuf: Buffer = Buffer.alloc(0);
  let decipher: crypto.DecipherGCM | null = null;

  const decryptTransform = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      totalIn += chunk.length;
      if (totalIn > maxBytes) {
        cb(new BackupIntegrityError("Backup object exceeds the 110 MB safety cap."));
        return;
      }
      let data: Buffer = chunk;

      if (!decipher) {
        headerBuf = headerBuf.length ? Buffer.concat([headerBuf, data]) : data;
        if (headerBuf.length < HEADER_BYTES) {
          cb();
          return;
        }
        if (!headerBuf.subarray(0, ENVELOPE_MAGIC.length).equals(ENVELOPE_MAGIC)) {
          cb(new BackupIntegrityError("Encrypted backup format is invalid or corrupted."));
          return;
        }
        const iv = headerBuf.subarray(ENVELOPE_MAGIC.length, HEADER_BYTES);
        decipher = crypto.createDecipheriv("aes-256-gcm", params.key, iv);
        decipher.setAAD(Buffer.from(params.aad, "utf8"));
        data = headerBuf.subarray(HEADER_BYTES);
        headerBuf = Buffer.alloc(0);
      }

      const combined: Buffer = tailBuf.length ? Buffer.concat([tailBuf, data]) : data;
      if (combined.length <= AUTH_TAG_BYTES) {
        tailBuf = combined;
        cb();
        return;
      }
      const bodyPart = combined.subarray(0, combined.length - AUTH_TAG_BYTES);
      tailBuf = Buffer.from(combined.subarray(combined.length - AUTH_TAG_BYTES));

      const plain = decipher.update(bodyPart);
      if (plain.length > 0) {
        plainHash.update(plain);
        plaintextBytes += plain.length;
        this.push(plain);
      }
      cb();
    },
    flush(cb) {
      if (!decipher || tailBuf.length !== AUTH_TAG_BYTES) {
        cb(new BackupIntegrityError("Encrypted backup format is invalid or corrupted."));
        return;
      }
      try {
        decipher.setAuthTag(tailBuf);
        const finalPlain = decipher.final();
        if (finalPlain.length > 0) {
          plainHash.update(finalPlain);
          plaintextBytes += finalPlain.length;
          this.push(finalPlain);
        }
        cb();
      } catch {
        cb(
          new BackupIntegrityError(
            "Could not decrypt backup. The encryption key may have changed or the file was tampered with.",
          ),
        );
      }
    },
  });

  const out = destPath === undefined
    ? new Writable({ write(_chunk, _enc, done) { done(); } })
    : fs.createWriteStream(destPath, { mode: 0o600 });
  try {
    await pipeline(params.source, decryptTransform, out);
    return { plaintextSha256: plainHash.digest("hex"), plaintextBytes };
  } catch (err) {
    if (destPath !== undefined) fs.rmSync(destPath, { force: true });
    throw err;
  }
}

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac("sha256", key).update(data, "utf8").digest();
}

function encodeUriPathSegment(segment: string): string {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodeObjectPath(bucket: string, objectKey: string): string {
  const cleanKey = objectKey.replace(/^\/+/, "");
  const keySegments = cleanKey
    .split("/")
    .filter((s) => s.length > 0)
    .map(encodeUriPathSegment);
  return `/${encodeUriPathSegment(bucket)}/${keySegments.join("/")}`;
}

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function encodeQueryParams(queryParams?: Record<string, string>): string {
  if (!queryParams) return "";
  const entries = Object.entries(queryParams)
    .map(([k, v]) => [encodeUriPathSegment(k), encodeUriPathSegment(v)] as const)
    .sort((a, b) => (a[0] === b[0] ? compareCodePoints(a[1], b[1]) : compareCodePoints(a[0], b[0])));
  return entries.map(([k, v]) => `${k}=${v}`).join("&");
}

export function signAwsV4Request(params: {
  method: "GET" | "PUT" | "POST" | "DELETE" | "HEAD";
  hostHeader: string;
  canonicalUri: string;
  queryParams?: Record<string, string> | undefined;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  payloadSha256: string;
  contentType?: string | undefined;
  contentMd5?: string | undefined;
  now?: Date | undefined;
}): Record<string, string> {
  const now = params.now ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const service = "s3";

  const headersToSign: Record<string, string> = {
    host: params.hostHeader.toLowerCase(),
    "x-amz-content-sha256": params.payloadSha256,
    "x-amz-date": amzDate,
  };
  if (params.contentType) {
    headersToSign["content-type"] = params.contentType;
  }
  if (params.contentMd5) {
    headersToSign["content-md5"] = params.contentMd5;
  }

  const sortedKeys = Object.keys(headersToSign).sort();
  const canonicalHeaders = sortedKeys
    .map((k) => `${k}:${headersToSign[k]!.trim()}\n`)
    .join("");
  const signedHeaders = sortedKeys.join(";");
  const canonicalQuery = encodeQueryParams(params.queryParams);

  const canonicalRequest = [
    params.method,
    params.canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    params.payloadSha256,
  ].join("\n");

  const credentialScope = `${dateStamp}/${params.region}/${service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${params.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, params.region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = hmacSha256(kSigning, stringToSign).toString("hex");

  const authorization = `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const outHeaders: Record<string, string> = {
    Host: params.hostHeader,
    "x-amz-content-sha256": params.payloadSha256,
    "x-amz-date": amzDate,
    Authorization: authorization,
  };
  if (params.contentType) {
    outHeaders["Content-Type"] = params.contentType;
  }
  if (params.contentMd5) {
    outHeaders["Content-MD5"] = params.contentMd5;
  }
  return outHeaders;
}

export class S3CompatibleClient {
  private readonly lookupFn?: HostLookupFn | undefined;
  private readonly allowPrivateNetworkForTest: boolean;
  readonly timeoutMs: number;
  private readonly resolvedHostCache = new Map<
    string,
    { expiresAt: number; resolved: Awaited<ReturnType<typeof resolveAndValidateHttpTarget>> }
  >();

  constructor(options?: S3TransportOptions) {
    this.lookupFn = options?.lookupFn;
    this.allowPrivateNetworkForTest = Boolean(
      options?.allowPrivateNetworkForTest,
    );
    this.timeoutMs = options?.timeoutMs ?? 120_000;
  }

  async openSignedRequest(params: {
    config: S3TargetConfig;
    method: "GET" | "PUT" | "POST" | "DELETE" | "HEAD";
    objectKey: string;
    queryParams?: Record<string, string> | undefined;
    payloadSha256: string;
    contentLength?: number | undefined;
    contentType?: string | undefined;
    contentMd5?: string | undefined;
    deadline?: number | undefined;
    timeoutMode?: "total" | "idle" | undefined;
    signal?: AbortSignal | undefined;
    onUploadConnected?: (() => void) | undefined;
  }): Promise<{ req: http.ClientRequest; response: Promise<http.IncomingMessage> }> {
    if (params.signal?.aborted) {
      throw new Error("Cancelled.");
    }
    const deadline = Math.min(params.deadline ?? Infinity, performance.now() + this.timeoutMs);
    const { url: parsed, basePath } = parseS3Endpoint(params.config.endpoint);
    if (
      parsed.protocol !== "https:" &&
      !(this.allowPrivateNetworkForTest && parsed.protocol === "http:")
    ) {
      throw new Error("Backup storage endpoint must use https://.");
    }

    // A late DNS result must never start a request after the caller has left.
    // Cache validated production DNS resolutions briefly (30s) so multi-GB
    // multipart uploads don't repeat hundreds of sequential DNS lookups.
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error("Backup storage request timed out.");
    const cacheKey = !this.lookupFn ? parsed.origin : null;
    const nowMs = Date.now();
    const cachedHost = cacheKey ? this.resolvedHostCache.get(cacheKey) : undefined;
    let resolved: Awaited<ReturnType<typeof resolveAndValidateHttpTarget>>;
    if (cachedHost && cachedHost.expiresAt > nowMs) {
      resolved = cachedHost.resolved;
    } else {
      let lookupTimer: NodeJS.Timeout | undefined;
      resolved = await Promise.race([
        resolveAndValidateHttpTarget(parsed.href, {
          allowPrivateNetwork: this.allowPrivateNetworkForTest,
          ...(this.lookupFn ? { lookupFn: this.lookupFn } : {}),
        }),
        new Promise<never>((_, reject) => {
          lookupTimer = setTimeout(() => reject(new Error("Backup storage hostname lookup timed out.")), Math.ceil(remaining));
        }),
      ]).finally(() => clearTimeout(lookupTimer));
      if (cacheKey) {
        if (this.resolvedHostCache.size >= 32) {
          this.resolvedHostCache.clear();
        }
        this.resolvedHostCache.set(cacheKey, {
          expiresAt: Date.now() + 30_000,
          resolved,
        });
      }
    }
    if (params.signal?.aborted) throw new Error("Cancelled.");
    if (performance.now() >= deadline) throw new Error("Backup storage request timed out.");
    const canonicalUri = `${basePath}${encodeObjectPath(params.config.bucket, params.objectKey)}`;
    const canonicalQuery = encodeQueryParams(params.queryParams);
    const requestPath = canonicalQuery ? `${canonicalUri}?${canonicalQuery}` : canonicalUri;
    const hostHeader = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;

    const headers = signAwsV4Request({
      method: params.method,
      hostHeader,
      canonicalUri,
      queryParams: params.queryParams,
      region: params.config.region || "auto",
      accessKeyId: params.config.accessKeyId,
      secretAccessKey: params.config.secretAccessKey,
      payloadSha256: params.payloadSha256,
      contentType: params.contentType,
      contentMd5: params.contentMd5,
    });
    if (params.contentLength !== undefined) {
      headers["Content-Length"] = String(params.contentLength);
    }

    const rawHost = parsed.hostname.replace(/^\[|\]$/g, "");
    const isIpLiteral = net.isIP(rawHost) !== 0;
    const addresses = resolved.addresses;
    const pinnedLookup = (
      _hostname: string,
      opts: unknown,
      cb: (...args: unknown[]) => void,
    ) => {
      const wantAll =
        typeof opts === "object" &&
        opts !== null &&
        (opts as { all?: boolean }).all === true;
      if (wantAll) {
        cb(null, addresses);
      } else {
        const first = addresses[0]!;
        cb(null, first.address, first.family);
      }
    };

    const transport = parsed.protocol === "http:" ? http : https;
    const defaultPort = parsed.protocol === "http:" ? 80 : 443;

    let req!: http.ClientRequest;
    const response = new Promise<http.IncomingMessage>((resolve, reject) => {
      req = transport.request(
        {
          protocol: parsed.protocol,
          hostname: rawHost,
          port: parsed.port ? Number.parseInt(parsed.port, 10) : defaultPort,
          path: requestPath,
          method: params.method,
          headers,
          lookup: pinnedLookup as never,
          ...(parsed.protocol === "https:" && !isIpLiteral
            ? { servername: rawHost }
            : {}),
        },
        (res) => resolve(res),
      );
      req.setTimeout(this.timeoutMs, () => {
        req.destroy(new Error("Backup storage request timed out."));
      });
      if (params.signal) {
        const onAbort = () => req.destroy(new Error("Cancelled."));
        if (params.signal.aborted) {
          onAbort();
        } else {
          params.signal.addEventListener("abort", onAbort, { once: true });
          req.once("close", () => params.signal?.removeEventListener("abort", onAbort));
        }
      }
      // Storage can receive Content-Length bytes and disconnect before a
      // streamed PUT emits 'finish'. Only rule out writes before connection.
      const connected = params.onUploadConnected;
      if (connected) {
        req.once("socket", (socket) => {
          if (!socket.connecting) connected();
          else socket.once(parsed.protocol === "https:" ? "secureConnect" : "connect", connected);
        });
      }
      if (
        params.timeoutMode !== "idle" &&
        (params.method === "GET" || params.method === "DELETE")
      ) {
        const timer = setTimeout(() => {
          req.destroy(new Error("Backup storage request timed out."));
        }, Math.ceil(deadline - performance.now()));
        timer.unref();
        req.once("close", () => clearTimeout(timer));
      }
      req.on("error", (err) => {
        if (cacheKey) {
          this.resolvedHostCache.delete(cacheKey);
        }
        reject(new Error(redactSecrets(err.message)));
      });
    });

    return { req, response };
  }

  async putObject(
    config: S3TargetConfig,
    objectKey: string,
    body: Buffer,
    contentType = "application/octet-stream",
    onUploadConnected?: () => void,
  ): Promise<void> {
    const { req, response } = await this.openSignedRequest({
      config,
      method: "PUT",
      objectKey,
      payloadSha256: sha256Hex(body),
      contentLength: body.length,
      contentType,
      onUploadConnected,
    });
    if (body.length > 0) req.write(body);
    req.end();
    const res = await response;
    res.resume();
    const status = res.statusCode ?? 0;
    if (status < 200 || status >= 300) {
      throw new Error(
        `External storage rejected upload (HTTP ${status}). Check your bucket, region, and access keys.`,
      );
    }
  }

  /** Streams a file from disk directly into S3 with constant ~64 KB RAM. */
  async putObjectFromFile(
    config: S3TargetConfig,
    objectKey: string,
    filePath: string,
    contentLength: number,
    payloadSha256: string,
    contentType = "application/octet-stream",
    onUploadConnected?: () => void,
  ): Promise<void> {
    const { req, response } = await this.openSignedRequest({
      config,
      method: "PUT",
      objectKey,
      payloadSha256,
      contentLength,
      contentType,
      onUploadConnected,
    });
    const fileStream = fs.createReadStream(filePath);
    await Promise.all([
      pipeline(fileStream, req),
      response.then((res) => {
        res.resume();
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          throw new Error(
            `External storage rejected upload (HTTP ${status}). Check your bucket, region, and access keys.`,
          );
        }
      }),
    ]);
  }

  /** Streams an S3 object directly through a consumer callback (constant ~64 KB RAM). */
  async getObjectStream<T>(
    config: S3TargetConfig,
    objectKey: string,
    consume: (stream: http.IncomingMessage) => Promise<T>,
    options?: { timeoutMode?: "total" | "idle" | undefined; signal?: AbortSignal | undefined },
  ): Promise<T> {
    const { req, response } = await this.openSignedRequest({
      config,
      method: "GET",
      objectKey,
      payloadSha256: sha256Hex(""),
      timeoutMode: options?.timeoutMode,
      signal: options?.signal,
    });
    req.end();
    const res = await response;
    const status = res.statusCode ?? 0;
    if (status === 404) {
      res.resume();
      throw new Error("Backup file was not found in external storage.");
    }
    if (status < 200 || status >= 300) {
      res.resume();
      throw new Error(
        `External storage rejected download (HTTP ${status}). Check your bucket and access keys.`,
      );
    }
    try {
      return await consume(res);
    } finally {
      res.destroy();
    }
  }

  async deleteObject(config: S3TargetConfig, objectKey: string, deadline?: number): Promise<void> {
    const { req, response } = await this.openSignedRequest({
      config,
      method: "DELETE",
      objectKey,
      deadline,
      payloadSha256: sha256Hex(""),
    });
    req.end();
    const res = await response;
    res.resume();
    const status = res.statusCode ?? 0;
    if (status !== 404 && (status < 200 || status >= 300)) {
      throw new Error(`External storage rejected delete (HTTP ${status}).`);
    }
  }

  async testConnection(
    config: S3TargetConfig,
    prefix: string,
    onCleanupFailure?: (probeKey: string) => void,
  ): Promise<void> {
    const probeKey = [
      prefix.replace(/^\/+|\/+$/g, ""),
      `.vpsagent-probe-${crypto.randomUUID()}.tmp`,
    ]
      .filter(Boolean)
      .join("/");
    const probe = crypto.randomBytes(32);
    let probeError: Error | undefined;
    let connected = false;
    try {
      // Storage may have committed the PUT even if its response never arrives.
      await this.putObject(config, probeKey, probe, undefined, () => { connected = true; });
      await this.getObjectStream(config, probeKey, async (stream) => {
        let offset = 0;
        for await (const chunk of stream) {
          if (!probe.subarray(offset, offset + chunk.length).equals(chunk)) {
            throw new Error("Storage returned different data for the test upload.");
          }
          offset += chunk.length;
        }
        if (offset !== probe.length) {
          throw new Error("Storage returned an incomplete test upload.");
        }
      });
    } catch (err) {
      if (!connected) throw err;
      probeError = err instanceof Error ? err : new Error("Storage test failed.");
    }
    try {
      await this.deleteObject(config, probeKey);
    } catch (err) {
      onCleanupFailure?.(probeKey);
      if (!probeError) throw err;
      const reason = err instanceof Error ? redactSecrets(err.message) : "Cleanup failed.";
      throw new Error(`${redactSecrets(probeError.message)} Could not delete the test upload: ${reason}`, {
        cause: probeError,
      });
    }
    if (probeError) throw probeError;
  }
}
