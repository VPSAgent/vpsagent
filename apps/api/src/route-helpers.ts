import { promisify } from "node:util";
import zlib from "node:zlib";
import {
  ApprovalExpiredError,
  ApprovalPayloadMismatchError,
  ApprovalTokenRevokedError,
  redactSecrets,
  RuntimeBridgeError,
  type RuntimeStreamedBinaryDownloadResult,
} from "@vpsagent/shared";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { CapacityAdmissionError } from "./admission-controller.js";
import { BackupBusyError, BackupCancelledError } from "./big-backup-runner.js";

// Hoisted once instead of re-allocating promisified wrappers per request.
export const gzipAsync = promisify(zlib.gzip);
export const zstdAsync =
  typeof zlib.zstdCompress === "function"
    ? promisify(zlib.zstdCompress)
    : null;

export interface CachedStaticAsset {
  signature: string;
  etag: string;
  contentType: string;
  /** Stored uncompressed ONLY when asset is not compressible; otherwise decompressed on rare non-compressed requests. */
  raw: Buffer | null;
  gzip: Buffer | null;
  /** Pre-compressed Brotli (q=11) for compressible assets; served when the client prefers it. */
  br: Buffer | null;
}

export const MAX_GITHUB_WEBHOOK_BYTES = 1024 * 1024;

export function toStatusCode(code: number): ContentfulStatusCode {
  if (code >= 400 && code <= 599) {
    return code as ContentfulStatusCode;
  }
  return 500;
}

export function handleError(err: unknown): {
  status: ContentfulStatusCode;
  error: string;
} {
  if (err instanceof RuntimeBridgeError) {
    return { status: toStatusCode(err.statusCode), error: err.message };
  }
  if (err instanceof BackupBusyError || err instanceof BackupCancelledError) {
    return { status: toStatusCode(err.statusCode), error: err.message };
  }
  if (err instanceof CapacityAdmissionError) {
    return { status: toStatusCode(err.statusCode), error: err.message };
  }
  if (
    err instanceof ApprovalExpiredError ||
    err instanceof ApprovalPayloadMismatchError ||
    err instanceof ApprovalTokenRevokedError
  ) {
    return { status: 409, error: err.message };
  }
  if (err instanceof z.ZodError) {
    const first = err.issues[0];
    return {
      status: 400,
      error: first
        ? `${first.path.join(".") || "input"}: ${first.message}`
        : "Invalid request payload.",
    };
  }
  const message = redactSecrets(
    err instanceof Error ? err.message : String(err),
  );
  const status: ContentfulStatusCode = /not found/i.test(message)
    ? 404
    : /invalid|reserved|blocked|cannot|must|required|duplicate|exceeds/i.test(
          message,
        )
      ? 400
      : 500;
  return { status, error: message };
}

/**
 * Builds the `200` download Response for a streamed bridge backup WITHOUT ever
 * emitting a misleading `200` + `Content-Length: 0`: `@hono/node-server` reads
 * the first chunks of a ReadableStream body before writing headers, so we
 * pre-read the first chunk here. A stream that errors before producing data
 * throws to the route's `catch` (which returns a proper error status, e.g.
 * 502), and a known `contentLength` is set explicitly so any mid-stream
 * truncation surfaces as a content-length mismatch rather than a
 * complete-looking HTTP 200.
 */
export async function createSafeStreamedBackupResponse(
  result: RuntimeStreamedBinaryDownloadResult,
  signal?: AbortSignal,
  onFinish?: () => void,
): Promise<Response> {
  const reader = result.stream.getReader();
  let finishCalled = false;
  const finishOnce = () => {
    if (!finishCalled) {
      finishCalled = true;
      onFinish?.();
    }
  };
  let firstDone = false;
  let firstValue: Uint8Array | undefined;
  try {
    if (signal?.aborted) {
      throw new RuntimeBridgeError(
        499,
        "Backup download was cancelled by the client.",
      );
    }
    const first = await reader.read();
    if (signal?.aborted) {
      throw new RuntimeBridgeError(
        499,
        "Backup download was cancelled by the client.",
      );
    }
    firstDone = first.done;
    firstValue = first.value;
  } catch (err) {
    // Clean up the bridge transfer, then let the route's catch return the
    // error status — never a fake empty 200.
    try {
      await reader.cancel(err);
    } catch {
      // The bridge stream is already dead; nothing to do.
    } finally {
      finishOnce();
    }
    throw err;
  }

  const headers = new Headers({
    "Content-Type": result.contentType,
    "Content-Disposition": `attachment; filename="${result.filename}"`,
    "X-VPSAgent-Backup-Filename": result.filename,
    "Cache-Control": "no-store",
  });
  if (result.contentLength !== undefined) {
    headers.set("content-length", String(result.contentLength));
  }

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (firstDone) {
        controller.close();
        finishOnce();
        return;
      }
      // Not done implies a chunk was produced by the pre-read above.
      controller.enqueue(firstValue as Uint8Array);
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          finishOnce();
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        // Mid-stream failure: error the Web stream so the client observes a
        // truncated transfer (content-length mismatch), never a clean EOF.
        finishOnce();
        controller.error(err);
      }
    },
    cancel(reason) {
      finishOnce();
      return reader.cancel(reason);
    },
  });

  return new Response(body, { status: 200, headers });
}

export interface AcceptEncodingQualities {
  gzip: number | null;
  brotli: number | null;
  zstd: number | null;
  wildcard: number | null;
}

/** Parses Accept-Encoding into per-coding quality weights (q-values). */
export function parseAcceptEncodingQualities(
  acceptEncoding: string | undefined,
): AcceptEncodingQualities {
  const qualities: AcceptEncodingQualities = {
    gzip: null,
    brotli: null,
    zstd: null,
    wildcard: null,
  };
  if (!acceptEncoding) {
    return qualities;
  }
  for (const part of acceptEncoding.split(",")) {
    const segments = part.trim().split(";");
    const coding = segments[0]?.trim().toLowerCase();
    if (!coding) {
      continue;
    }
    let quality = 1;
    for (let i = 1; i < segments.length; i += 1) {
      const param = segments[i]?.trim();
      if (!param) continue;
      const eq = param.indexOf("=");
      if (eq === -1) continue;
      if (param.slice(0, eq).trim().toLowerCase() === "q") {
        const parsed = Number(param.slice(eq + 1).trim());
        quality = Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
        break;
      }
    }
    if (coding === "gzip" || coding === "x-gzip") {
      qualities.gzip =
        qualities.gzip === null ? quality : Math.max(qualities.gzip, quality);
    } else if (coding === "br") {
      qualities.brotli =
        qualities.brotli === null
          ? quality
          : Math.max(qualities.brotli, quality);
    } else if (coding === "zstd") {
      qualities.zstd =
        qualities.zstd === null ? quality : Math.max(qualities.zstd, quality);
    } else if (coding === "*") {
      qualities.wildcard =
        qualities.wildcard === null
          ? quality
          : Math.max(qualities.wildcard, quality);
    }
  }
  return qualities;
}
