import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import type { Hono } from "hono";
import type { VpsAgentAppOptions } from "./app.js";
import {
  type CachedStaticAsset,
  gzipAsync,
  parseAcceptEncodingQualities,
} from "./route-helpers.js";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

const gunzipAsync = promisify(zlib.gunzip);

const brotliCompressAsync = promisify(zlib.brotliCompress);

const brotliDecompressAsync = promisify(zlib.brotliDecompress);

const COMPRESSIBLE_EXTS = new Set([".html", ".js", ".css", ".svg", ".json"]);

const STATIC_CACHE_MAX_ENTRIES = 128;

function toZeroCopyUint8Array(buf: Buffer): Uint8Array<ArrayBuffer> {
  return new Uint8Array(
    buf.buffer as ArrayBuffer,
    buf.byteOffset,
    buf.byteLength,
  );
}

/**
 * Picks the best available pre-compressed encoding for a static asset:
 * Brotli when the client explicitly accepts it (q > 0) with a quality at
 * least as high as gzip's, otherwise gzip, otherwise null (serve identity).
 * Wildcard `*` never triggers Brotli on its own — only an explicit `br`
 * counts — so clients that merely tolerate "any" coding keep the widely
 * understood gzip path.
 */
function selectStaticEncoding(
  acceptEncoding: string | undefined,
  asset: { gzip: Buffer | null; br: Buffer | null },
): "br" | "gzip" | null {
  const qualities = parseAcceptEncodingQualities(acceptEncoding);
  const gzipQuality =
    qualities.gzip !== null ? qualities.gzip : (qualities.wildcard ?? 0);
  const brotliQuality = qualities.brotli ?? 0;
  if (asset.br && brotliQuality > 0 && brotliQuality >= gzipQuality) {
    return "br";
  }
  if (asset.gzip && gzipQuality > 0) {
    return "gzip";
  }
  return null;
}

export interface StaticDashboardDeps {
  options: Pick<VpsAgentAppOptions, "webDistDir">;
  assetCache: Map<string, CachedStaticAsset>;
}

/** Serves the built dashboard. */
export function registerStaticDashboard(
  app: Hono,
  { options, assetCache }: StaticDashboardDeps,
): void {
  const inFlightAssets = new Map<string, Promise<CachedStaticAsset | null>>();

  const webDistDir = options.webDistDir
    ? path.resolve(options.webDistDir)
    : undefined;

  if (webDistDir && fs.existsSync(webDistDir)) {
    const realWebDistDir = fs.realpathSync(webDistDir);
    const indexPath = path.join(webDistDir, "index.html");

    const isInsideRealDist = (resolvedPath: string): boolean =>
      resolvedPath === realWebDistDir ||
      resolvedPath.startsWith(`${realWebDistDir}${path.sep}`);

    const touchCache = (key: string, entry: CachedStaticAsset): CachedStaticAsset => {
      assetCache.delete(key);
      assetCache.set(key, entry);
      if (assetCache.size > STATIC_CACHE_MAX_ENTRIES) {
        const oldestKey = assetCache.keys().next().value;
        if (oldestKey) assetCache.delete(oldestKey);
      }
      return entry;
    };

    const readSidecarIfFresh = async (
      sidecarPath: string,
      sourceMtimeMs: number,
    ): Promise<Buffer | null> => {
      try {
        const realSidecar = await fs.promises.realpath(sidecarPath);
        if (!isInsideRealDist(realSidecar)) {
          return null;
        }
        const sidecarStat = await fs.promises.stat(realSidecar);
        if (!sidecarStat.isFile() || sidecarStat.mtimeMs + 1000 < sourceMtimeMs) {
          return null;
        }
        return await fs.promises.readFile(realSidecar);
      } catch {
        return null;
      }
    };

    const loadStaticAsset = async (
      filePath: string,
      immutable = false,
    ): Promise<CachedStaticAsset | null> => {
      if (immutable) {
        const cached = assetCache.get(filePath);
        if (cached) {
          return touchCache(filePath, cached);
        }
      }
      const inFlight = inFlightAssets.get(filePath);
      if (inFlight) {
        return inFlight;
      }
      const loader = (async (): Promise<CachedStaticAsset | null> => {
        let realPath: string;
        let stat: fs.Stats;
        try {
          realPath = await fs.promises.realpath(filePath);
          if (!isInsideRealDist(realPath)) return null;
          stat = await fs.promises.stat(realPath);
          if (!stat.isFile()) return null;
        } catch {
          return null;
        }
        const signature = `${stat.size}:${Math.trunc(stat.mtimeMs)}`;
        const existing = assetCache.get(filePath);
        if (existing && existing.signature === signature) {
          return touchCache(filePath, existing);
        }
        const raw = await fs.promises.readFile(realPath);
        const ext = path.extname(filePath).toLowerCase();
        const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
        const compressible =
          COMPRESSIBLE_EXTS.has(ext) && raw.length >= 1024;
        let gzip: Buffer | null = null;
        let br: Buffer | null = null;
        if (compressible) {
          const [preGz, preBr] = await Promise.all([
            readSidecarIfFresh(`${filePath}.gz`, stat.mtimeMs),
            readSidecarIfFresh(`${filePath}.br`, stat.mtimeMs),
          ]);
          [gzip, br] = await Promise.all([
            preGz ? Promise.resolve(preGz) : gzipAsync(raw, { level: 6 }),
            preBr
              ? Promise.resolve(preBr)
              : brotliCompressAsync(raw, {
                  params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 },
                }),
          ]);
        }
        const entry: CachedStaticAsset = {
          signature,
          etag: `W/"${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"`,
          contentType,
          raw: compressible ? null : raw,
          gzip,
          br,
        };
        return touchCache(filePath, entry);
      })();
      inFlightAssets.set(filePath, loader);
      try {
        return await loader;
      } finally {
        if (inFlightAssets.get(filePath) === loader) {
          inFlightAssets.delete(filePath);
        }
      }
    };

    app.get("*", async (c) => {
      const reqPath = c.req.path;
      if (reqPath.startsWith("/api/") || reqPath === "/mcp") {
        return c.json({ error: "Not found." }, 404);
      }

      const rel = reqPath === "/" ? "index.html" : reqPath.replace(/^\/+/, "");
      const candidate = path.resolve(webDistDir, rel);
      const isInside =
        candidate === webDistDir ||
        candidate.startsWith(`${webDistDir}${path.sep}`);
      const candidateIsHashed =
        candidate !== indexPath && reqPath.startsWith("/assets/");

      let asset = isInside
        ? await loadStaticAsset(candidate, candidateIsHashed)
        : null;
      let servedPath = candidate;
      if (!asset) {
        servedPath = indexPath;
        asset = await loadStaticAsset(indexPath, false);
      }
      if (!asset) {
        return c.text("Dashboard build not found.", 404);
      }

      const isHashedAsset =
        servedPath !== indexPath && reqPath.startsWith("/assets/");
      const cacheControl =
        servedPath === indexPath
          ? "no-cache"
          : isHashedAsset
            ? "public, max-age=31536000, immutable"
            : "public, max-age=3600";

      const ifNoneMatch = c.req.header("if-none-match");
      if (ifNoneMatch && ifNoneMatch.includes(asset.etag)) {
        return c.body(null, 304, {
          ETag: asset.etag,
          "Cache-Control": cacheControl,
          Vary: "Accept-Encoding",
        });
      }

      const preferredEncoding = selectStaticEncoding(
        c.req.header("accept-encoding"),
        asset,
      );
      if (preferredEncoding === "br" && asset.br) {
        return c.body(toZeroCopyUint8Array(asset.br), 200, {
          "Content-Type": asset.contentType,
          "Content-Encoding": "br",
          "Cache-Control": cacheControl,
          ETag: asset.etag,
          Vary: "Accept-Encoding",
        });
      }
      if (preferredEncoding === "gzip" && asset.gzip) {
        return c.body(toZeroCopyUint8Array(asset.gzip), 200, {
          "Content-Type": asset.contentType,
          "Content-Encoding": "gzip",
          "Cache-Control": cacheControl,
          ETag: asset.etag,
          Vary: "Accept-Encoding",
        });
      }

      const plainBytes =
        asset.raw ??
        (asset.gzip
          ? await gunzipAsync(asset.gzip)
          : await brotliDecompressAsync(asset.br!));
      return c.body(toZeroCopyUint8Array(plainBytes), 200, {
        "Content-Type": asset.contentType,
        "Cache-Control": cacheControl,
        ETag: asset.etag,
        Vary: "Accept-Encoding",
      });
    });
  }
}
