import crypto from "node:crypto";
import type http from "node:http";
import { redactSecrets } from "@vpsagent/shared";
import type { S3CompatibleClient, S3TargetConfig } from "./s3-client.js";

/**
 * S3-compatible multipart uploads built on top of `S3CompatibleClient.openSignedRequest`
 * so every single request keeps full SSRF validation, DNS pinning, HTTPS enforcement,
 * and fresh AWS SigV4 signatures on every retry.
 */

/** S3 minimum part size (except the final part) is 5 MiB; 8 MiB fits up to 80 GiB in 10,000 parts. */
export const DEFAULT_MULTIPART_PART_BYTES = 8 * 1024 * 1024;
export const MIN_S3_MULTIPART_PART_BYTES = 5 * 1024 * 1024;
export const MAX_S3_MULTIPART_PARTS = 10_000;

const MAX_XML_RESPONSE_BYTES = 256 * 1024;
const EMPTY_SHA256 = crypto.createHash("sha256").update("").digest("hex");

export interface CompletedPart {
  partNumber: number;
  etag: string;
}

export interface MultipartRetryOptions {
  maxAttempts?: number | undefined;
  baseDelayMs?: number | undefined;
}

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function md5Base64(data: Buffer): string {
  return crypto.createHash("md5").update(data).digest("base64");
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function extractXmlTag(xml: string, tag: string): string | null {
  const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([^<]+)</${tag}>`).exec(xml);
  return match?.[1]?.trim() ?? null;
}

async function readTextBody(res: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of res as AsyncIterable<Buffer>) {
    total += chunk.length;
    if (total > MAX_XML_RESPONSE_BYTES) {
      res.destroy();
      throw new Error("External storage returned an unexpectedly large response.");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

class RetryableS3Error extends Error {
  constructor(message: string) {
    super(message);
  }
}

function isRetryableStatus(status: number, body: string): boolean {
  if (status === 408 || status === 429 || (status >= 500 && status <= 599)) return true;
  // Clock drift or expired SigV4 signature during a long upload can be retried with a fresh signature.
  if (
    (status === 400 || status === 403) &&
    /RequestTimeTooSkewed|ExpiredToken|RequestTimeout|SlowDown|BadDigest/i.test(body)
  ) {
    return true;
  }
  return false;
}

async function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new Error("Cancelled.");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Cancelled."));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function withRetries<T>(
  fn: () => Promise<T>,
  options: MultipartRetryOptions | undefined,
  signal: AbortSignal | undefined,
): Promise<T> {
  const maxAttempts = Math.max(1, options?.maxAttempts ?? 4);
  const baseDelayMs = Math.max(10, options?.baseDelayMs ?? 500);
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal?.aborted) throw new Error("Cancelled.");
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (signal?.aborted) throw new Error("Cancelled.");
      const retryable =
        err instanceof RetryableS3Error ||
        (err instanceof Error &&
          !/External storage rejected|must use https|Invalid backup storage|Cancelled/i.test(err.message));
      if (!retryable || attempt >= maxAttempts) {
        throw err;
      }
      const jitter = Math.floor(Math.random() * baseDelayMs);
      await sleepWithSignal(baseDelayMs * 2 ** (attempt - 1) + jitter, signal);
    }
  }
  throw lastError;
}

export async function createMultipartUpload(
  s3: S3CompatibleClient,
  config: S3TargetConfig,
  objectKey: string,
  options?: {
    contentType?: string | undefined;
    signal?: AbortSignal | undefined;
    retry?: MultipartRetryOptions | undefined;
  },
): Promise<{ uploadId: string }> {
  return withRetries(
    async () => {
      const { req, response } = await s3.openSignedRequest({
        config,
        method: "POST",
        objectKey,
        queryParams: { uploads: "" },
        payloadSha256: EMPTY_SHA256,
        contentLength: 0,
        contentType: options?.contentType ?? "application/octet-stream",
        signal: options?.signal,
      });
      req.end();
      const res = await response;
      const body = await readTextBody(res);
      const status = res.statusCode ?? 0;
      if (status < 200 || status >= 300) {
        const msg = `External storage rejected multipart start (HTTP ${status}). Check your bucket, region, and access keys.`;
        if (isRetryableStatus(status, body)) throw new RetryableS3Error(msg);
        throw new Error(msg);
      }
      const uploadId = extractXmlTag(body, "UploadId");
      if (!uploadId) {
        throw new Error("External storage did not return a multipart upload ID.");
      }
      return { uploadId };
    },
    options?.retry,
    options?.signal,
  );
}

export async function uploadMultipartPart(
  s3: S3CompatibleClient,
  config: S3TargetConfig,
  objectKey: string,
  uploadId: string,
  partNumber: number,
  body: Buffer,
  options?: {
    signal?: AbortSignal | undefined;
    retry?: MultipartRetryOptions | undefined;
  },
): Promise<CompletedPart> {
  if (partNumber < 1 || partNumber > MAX_S3_MULTIPART_PARTS) {
    throw new Error(`Backup exceeded the ${MAX_S3_MULTIPART_PARTS}-part S3 upload limit.`);
  }
  const payloadSha256 = sha256Hex(body);
  const contentMd5 = md5Base64(body);

  return withRetries(
    async () => {
      const { req, response } = await s3.openSignedRequest({
        config,
        method: "PUT",
        objectKey,
        queryParams: {
          partNumber: String(partNumber),
          uploadId,
        },
        payloadSha256,
        contentLength: body.length,
        contentMd5,
        signal: options?.signal,
      });
      if (body.length > 0) req.write(body);
      req.end();
      const res = await response;
      const text = await readTextBody(res);
      const status = res.statusCode ?? 0;
      if (status < 200 || status >= 300) {
        const msg = `External storage rejected upload part ${partNumber} (HTTP ${status}).`;
        if (isRetryableStatus(status, text)) throw new RetryableS3Error(msg);
        throw new Error(msg);
      }
      const rawEtag = res.headers.etag;
      const etag = (Array.isArray(rawEtag) ? rawEtag[0] : rawEtag)?.trim();
      if (!etag) {
        throw new Error(`External storage did not return an ETag for part ${partNumber}.`);
      }
      return { partNumber, etag };
    },
    options?.retry,
    options?.signal,
  );
}

export async function completeMultipartUpload(
  s3: S3CompatibleClient,
  config: S3TargetConfig,
  objectKey: string,
  uploadId: string,
  parts: CompletedPart[],
  options?: {
    signal?: AbortSignal | undefined;
    retry?: MultipartRetryOptions | undefined;
  },
): Promise<void> {
  const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
  const xml =
    `<CompleteMultipartUpload>` +
    sorted
      .map(
        (p) =>
          `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${escapeXml(p.etag)}</ETag></Part>`,
      )
      .join("") +
    `</CompleteMultipartUpload>`;
  const payload = Buffer.from(xml, "utf8");
  const payloadSha256 = sha256Hex(payload);

  await withRetries(
    async () => {
      const { req, response } = await s3.openSignedRequest({
        config,
        method: "POST",
        objectKey,
        queryParams: { uploadId },
        payloadSha256,
        contentLength: payload.length,
        contentType: "application/xml",
        signal: options?.signal,
      });
      req.write(payload);
      req.end();
      const res = await response;
      const body = await readTextBody(res);
      const status = res.statusCode ?? 0;
      if (status < 200 || status >= 300) {
        const msg = `External storage rejected finishing the backup upload (HTTP ${status}).`;
        if (isRetryableStatus(status, body)) throw new RetryableS3Error(msg);
        throw new Error(msg);
      }
      // S3 can return HTTP 200 with an XML <Error> body on CompleteMultipartUpload.
      if (/<Error[\s>]/.test(body)) {
        const code = extractXmlTag(body, "Code") ?? "Error";
        const msg = `External storage reported an error finishing the upload (${redactSecrets(code)}).`;
        if (/InternalError|SlowDown|ServiceUnavailable/i.test(code)) {
          throw new RetryableS3Error(msg);
        }
        throw new Error(msg);
      }
    },
    options?.retry,
    options?.signal,
  );
}

export async function abortMultipartUpload(
  s3: S3CompatibleClient,
  config: S3TargetConfig,
  objectKey: string,
  uploadId: string,
  deadline?: number,
): Promise<"aborted" | "not_found"> {
  const { req, response } = await s3.openSignedRequest({
    config,
    method: "DELETE",
    objectKey,
    queryParams: { uploadId },
    payloadSha256: EMPTY_SHA256,
    deadline,
  });
  req.end();
  const res = await response;
  const body = await readTextBody(res);
  const status = res.statusCode ?? 0;
  // 404 / NoSuchUpload means the upload is already gone (either aborted or completed).
  if (status === 404 || /NoSuchUpload/i.test(body)) {
    return "not_found";
  }
  if (status < 200 || status >= 300) {
    throw new Error(`External storage rejected aborting an incomplete upload (HTTP ${status}).`);
  }
  return "aborted";
}
