import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  type BigBackupBridge,
  RegistryStore,
  type RuntimeBridge,
  RuntimeBridgeError,
} from "@vpsagent/shared";
import { createVpsAgentApp } from "./app.js";
import {
  VPB3_AUTH_TAG_BYTES,
  VPB3_CHUNK_HEADER_BYTES,
  VPB3_HEADER_BYTES,
  Vpb3Encryptor,
  buildVpb3Aad,
  decryptVpb3Chunks,
  verifyAnyBackupStream,
} from "./backup-crypto.js";
import { isRelayAllowed } from "./relay-policy.js";
import { BackupIntegrityError, S3CompatibleClient } from "./s3-client.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

interface FakeS3Faults {
  failPartOnce?: { partNumber: number; status: number; body?: string } | null;
  cutNetworkOnPart?: number | null;
  refuseAbort?: boolean;
  corruptGetOnce?: boolean;
  completeXmlErrorOnce?: boolean;
}

async function startFakeMultipartS3(faults: FakeS3Faults = {}) {
  const objects = new Map<string, Buffer>();
  const uploads = new Map<
    string,
    { key: string; parts: Map<number, { body: Buffer; etag: string }> }
  >();
  const abortedUploads: string[] = [];
  const partSignatures: Array<{ partNumber: number; auth: string; date: string }> = [];
  let getCount = 0;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const key = url.pathname;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const uploadId = url.searchParams.get("uploadId");
      const partNumberRaw = url.searchParams.get("partNumber");

      // Initiate multipart upload: POST /bucket/key?uploads=
      if (req.method === "POST" && url.searchParams.has("uploads")) {
        const uid = `up_${crypto.randomBytes(6).toString("hex")}`;
        uploads.set(uid, { key, parts: new Map() });
        res.writeHead(200, { "content-type": "application/xml" });
        res.end(`<InitiateMultipartUploadResult><UploadId>${uid}</UploadId></InitiateMultipartUploadResult>`);
        return;
      }

      // UploadPart: PUT /bucket/key?partNumber=N&uploadId=ID
      if (req.method === "PUT" && uploadId && partNumberRaw) {
        const pn = Number.parseInt(partNumberRaw, 10);
        partSignatures.push({
          partNumber: pn,
          auth: String(req.headers.authorization ?? ""),
          date: String(req.headers["x-amz-date"] ?? ""),
        });

        // Verify Content-MD5 matches body
        const expectedMd5 = crypto.createHash("md5").update(body).digest("base64");
        if (req.headers["content-md5"] && req.headers["content-md5"] !== expectedMd5) {
          res.writeHead(400, { "content-type": "application/xml" });
          res.end("<Error><Code>BadDigest</Code></Error>");
          return;
        }

        if (faults.cutNetworkOnPart === pn) {
          req.socket.destroy();
          return;
        }
        if (faults.failPartOnce && faults.failPartOnce.partNumber === pn) {
          const f = faults.failPartOnce;
          faults.failPartOnce = null;
          res.writeHead(f.status, { "content-type": "application/xml" });
          res.end(f.body ?? "<Error><Code>InternalError</Code></Error>");
          return;
        }

        const up = uploads.get(uploadId);
        if (!up) {
          res.writeHead(404, { "content-type": "application/xml" });
          res.end("<Error><Code>NoSuchUpload</Code></Error>");
          return;
        }
        const etag = `"${crypto.createHash("md5").update(body).digest("hex")}"`;
        up.parts.set(pn, { body, etag });
        res.writeHead(200, { etag });
        res.end();
        return;
      }

      // CompleteMultipartUpload: POST /bucket/key?uploadId=ID
      if (req.method === "POST" && uploadId) {
        if (faults.completeXmlErrorOnce) {
          faults.completeXmlErrorOnce = false;
          res.writeHead(200, { "content-type": "application/xml" });
          res.end("<Error><Code>InternalError</Code><Message>Try again</Message></Error>");
          return;
        }
        const up = uploads.get(uploadId);
        if (!up) {
          res.writeHead(404, { "content-type": "application/xml" });
          res.end("<Error><Code>NoSuchUpload</Code></Error>");
          return;
        }
        const merged = Buffer.concat(
          [...up.parts.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([, p]) => p.body),
        );
        objects.set(up.key, merged);
        uploads.delete(uploadId);
        res.writeHead(200, { "content-type": "application/xml" });
        res.end(`<CompleteMultipartUploadResult><ETag>"done"</ETag></CompleteMultipartUploadResult>`);
        return;
      }

      // AbortMultipartUpload: DELETE /bucket/key?uploadId=ID
      if (req.method === "DELETE" && uploadId) {
        if (faults.refuseAbort) {
          res.writeHead(500);
          res.end("<Error><Code>InternalError</Code></Error>");
          return;
        }
        uploads.delete(uploadId);
        abortedUploads.push(uploadId);
        res.writeHead(204);
        res.end();
        return;
      }

      // Single PUT
      if (req.method === "PUT") {
        objects.set(key, body);
        res.writeHead(200);
        res.end();
        return;
      }

      // GET
      if (req.method === "GET") {
        getCount += 1;
        const obj = objects.get(key);
        if (!obj) {
          res.writeHead(404);
          res.end();
          return;
        }
        const out = Buffer.from(obj);
        if (faults.corruptGetOnce && out.length > 30) {
          faults.corruptGetOnce = false;
          out[out.length - 5] = out[out.length - 5]! ^ 0xff;
        }
        res.writeHead(200, { "content-length": String(out.length) });
        res.end(out);
        return;
      }

      // DELETE object
      if (req.method === "DELETE") {
        objects.delete(key);
        res.writeHead(204);
        res.end();
        return;
      }

      res.writeHead(405);
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

  return {
    endpoint: `http://127.0.0.1:${port}`,
    objects,
    uploads,
    abortedUploads,
    partSignatures,
    getGetCount: () => getCount,
    faults,
  };
}

function makeTestEncryptFrames(
  key: Buffer,
  aad: string,
  plaintext: Buffer,
  chunkSize = 4096,
): { header: Buffer; frames: Buffer[]; full: Buffer } {
  const enc = new Vpb3Encryptor(key, aad, chunkSize);
  const parts = enc.push(plaintext);
  const { chunks: tail } = enc.finish();
  const all = [...parts, ...tail];
  const header = all[0]!;
  const frames = all.slice(1);
  return { header, frames, full: Buffer.concat(all) };
}

async function collectDecrypted(
  source: Buffer,
  key: Buffer,
  aad: string,
): Promise<{ data: Buffer; plaintextBytes: number; plaintextSha256: string }> {
  let stats: { plaintextBytes: number; plaintextSha256: string } | null = null;
  const out: Buffer[] = [];
  async function* feed() {
    // Feed in awkward small slices to test framing across chunk boundaries.
    for (let i = 0; i < source.length; i += 777) {
      yield source.subarray(i, Math.min(source.length, i + 777));
    }
  }
  for await (const chunk of decryptVpb3Chunks({
    source: feed(),
    key,
    aad,
    onStats: (s) => {
      stats = s;
    },
  })) {
    out.push(chunk);
  }
  return { data: Buffer.concat(out), ...stats! };
}

describe("VPB3 chunked authenticated encryption", () => {
  const key = crypto.randomBytes(32);
  const aad = buildVpb3Aad("notes", "rp_1234567890abcdef");
  const plaintext = crypto.randomBytes(4096 * 3 + 512);

  it("round-trips multi-chunk streams and exact chunk boundaries", async () => {
    const { full } = makeTestEncryptFrames(key, aad, plaintext, 4096);
    const dec = await collectDecrypted(full, key, aad);
    expect(dec.data.equals(plaintext)).toBe(true);
    expect(dec.plaintextBytes).toBe(plaintext.length);
    expect(dec.plaintextSha256).toBe(
      crypto.createHash("sha256").update(plaintext).digest("hex"),
    );

    // Exact multiple of chunk size (empty final chunk with FINAL flag)
    const exact = crypto.randomBytes(4096 * 2);
    const exactEnc = makeTestEncryptFrames(key, aad, exact, 4096);
    const exactDec = await collectDecrypted(exactEnc.full, key, aad);
    expect(exactDec.data.equals(exact)).toBe(true);
  });

  it("rejects corrupted, truncated, reordered, duplicated, removed, appended, and swapped chunks", async () => {
    const { header, frames, full } = makeTestEncryptFrames(key, aad, plaintext, 4096);
    expect(frames.length).toBe(4);

    // 1. Corrupted ciphertext byte
    const corrupted = Buffer.from(full);
    corrupted[VPB3_HEADER_BYTES + VPB3_CHUNK_HEADER_BYTES + 10] ^= 0x01;
    await expect(collectDecrypted(corrupted, key, aad)).rejects.toThrow(BackupIntegrityError);

    // 2. Truncated before final chunk
    const truncated = Buffer.concat([header, frames[0]!, frames[1]!]);
    await expect(collectDecrypted(truncated, key, aad)).rejects.toThrow(BackupIntegrityError);

    // 3. Truncated inside a chunk
    const halfChunk = full.subarray(0, full.length - 10);
    await expect(collectDecrypted(halfChunk, key, aad)).rejects.toThrow(BackupIntegrityError);

    // 4. Extra trailing byte after final chunk
    const appended = Buffer.concat([full, Buffer.from([0x00])]);
    await expect(collectDecrypted(appended, key, aad)).rejects.toThrow(BackupIntegrityError);

    // 5. Reordered chunks (swap 0 and 1)
    const reordered = Buffer.concat([header, frames[1]!, frames[0]!, frames[2]!, frames[3]!]);
    await expect(collectDecrypted(reordered, key, aad)).rejects.toThrow(BackupIntegrityError);

    // 6. Duplicated chunk (repeat chunk 0)
    const duplicated = Buffer.concat([header, frames[0]!, frames[0]!, frames[1]!, frames[2]!, frames[3]!]);
    await expect(collectDecrypted(duplicated, key, aad)).rejects.toThrow(BackupIntegrityError);

    // 7. Removed middle chunk (drop chunk 1)
    const removed = Buffer.concat([header, frames[0]!, frames[2]!, frames[3]!]);
    await expect(collectDecrypted(removed, key, aad)).rejects.toThrow(BackupIntegrityError);

    // 8. Swapped chunk from another app/recovery point
    const other = makeTestEncryptFrames(key, buildVpb3Aad("other", "rp_other"), plaintext, 4096);
    const swapped = Buffer.concat([header, frames[0]!, other.frames[1]!, frames[2]!, frames[3]!]);
    await expect(collectDecrypted(swapped, key, aad)).rejects.toThrow(BackupIntegrityError);

    // 9. Wrong key or wrong AAD
    await expect(collectDecrypted(full, crypto.randomBytes(32), aad)).rejects.toThrow(BackupIntegrityError);
    await expect(collectDecrypted(full, key, buildVpb3Aad("notes", "rp_wrong"))).rejects.toThrow(BackupIntegrityError);

    // 10. Tampered header
    const badHeader = Buffer.from(full);
    badHeader[10] ^= 0x80;
    await expect(collectDecrypted(badHeader, key, aad)).rejects.toThrow(BackupIntegrityError);
    expect(VPB3_AUTH_TAG_BYTES).toBe(16);
  });

  it("verifies legacy VPB2 recovery points from VPSAgent 0.2.1 (bootstrap/testdata/old-recovery-point.json)", async () => {
    const fixturePath = path.resolve(
      process.cwd(),
      "../../bootstrap/testdata/old-recovery-point.json",
    );
    const fixture = JSON.parse(fs.readFileSync(fixturePath, "utf8")) as {
      id: string;
      slug: string;
      keyHex: string;
      plaintextBytes: number;
      plaintextSha256: string;
      encryptedBase64: string;
    };
    const encrypted = Buffer.from(fixture.encryptedBase64, "base64");
    const verified = await verifyAnyBackupStream({
      source: Readable.from([encrypted]),
      key: Buffer.from(fixture.keyHex, "hex"),
      slug: fixture.slug,
      id: fixture.id,
    });
    expect(verified).toEqual({
      format: 2,
      plaintextBytes: fixture.plaintextBytes,
      plaintextSha256: fixture.plaintextSha256,
    });
  });
});

describe("Big backups end-to-end streaming, multipart retries, crash cleanup, and restore", () => {
  async function setup(options: {
    faults?: FakeS3Faults;
    bridgeSupportsBig?: boolean;
    archiveBytes?: Buffer;
    checkRestoreError?: Error | null;
    applyRestoreGate?: { wait: () => Promise<void> } | null;
    delayStreamMs?: number;
  } = {}) {
    const s3Server = await startFakeMultipartS3(options.faults);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vps-bigbak-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const store = new RegistryStore(path.join(tmpDir, "registry.db"), {
      encryptionSecret: "big-backups-test-secret-32-bytes!!",
    });
    cleanups.push(() => store.close());

    store.updateSetupState({ setupCompleted: true, domain: null });
    store.updateBackupStorageSettings({
      enabled: true,
      endpoint: s3Server.endpoint,
      region: "auto",
      bucket: "test-bucket",
      prefix: "vpsagent",
      accessKeyId: "test-key",
      secretAccessKey: "test-secret",
      encryptionPassphrase: "big-backup-test-passphrase-2026",
    });
    store.upsertApp({
      slug: "bigapp",
      name: "Big App",
      sourceType: "image",
      image: "nginx:alpine",
      gitRepoUrl: null,
      gitBranch: null,
      dockerfilePath: "Dockerfile",
      domain: null,
      folderPath: path.join(tmpDir, "bigapp"),
      internalPort: 8080,
      status: "running",
      cpuLimit: "1",
      memoryLimitMb: 512,
      companions: [],
    });

    const archive = options.archiveBytes ?? crypto.randomBytes(200 * 1024);
    const archiveSha = crypto.createHash("sha256").update(archive).digest("hex");
    let preparedArchive: Buffer | null = null;
    let appliedTransfers: string[] = [];
    let discardedTransfers: string[] = [];

    const bigBridge: BigBackupBridge = {
      measure: async () => ({
        folders: {
          data: { bytes: archive.length, files: 12, complete: true },
          workspace: { bytes: 500_000, files: 40, complete: true },
        },
        leftOut: 1,
        hasDatabase: false,
        databaseBytes: null,
        freeBytes: 10 * 1024 ** 3,
      }),
      openBackup: async (_slug, opts) => {
        async function* gen() {
          yield { kind: "progress" as const, phase: "files", bytes: 0 };
          for (let i = 0; i < archive.length; i += 32 * 1024) {
            if (opts.signal?.aborted) throw new RuntimeBridgeError(499, "Cancelled.");
            if (options.delayStreamMs) {
              await new Promise((r) => setTimeout(r, options.delayStreamMs));
            }
            const slice = archive.subarray(i, Math.min(archive.length, i + 32 * 1024));
            yield { kind: "data" as const, data: slice };
            yield { kind: "progress" as const, phase: "files", bytes: i + slice.length };
          }
          yield {
            kind: "finished" as const,
            result: {
              files: 12,
              entries: 15,
              bytes: archive.length * 2,
              archiveBytes: archive.length,
              sha256: archiveSha,
              folders: opts.workspace
                ? (["data", "workspace"] as Array<"data" | "workspace">)
                : (["data"] as Array<"data" | "workspace">),
              leftOut: 1,
              changed: 0,
              changedNames: [],
              unsettledDatabases: [],
              unsettledDatabaseCount: 0,
            },
          };
        }
        return gen();
      },
      checkRestore: async () => {
        if (options.checkRestoreError) throw options.checkRestoreError;
        return { neededBytes: archive.length * 3 };
      },
      prepareRestore: async (_details, stream, opts) => {
        const received: Buffer[] = [];
        for await (const chunk of stream) {
          if (opts?.signal?.aborted) throw new RuntimeBridgeError(499, "Cancelled.");
          received.push(Buffer.from(chunk));
        }
        preparedArchive = Buffer.concat(received);
      },
      applyRestore: async (_slug, transfer) => {
        if (options.applyRestoreGate) await options.applyRestoreGate.wait();
        appliedTransfers.push(transfer);
      },
      restoreOutcome: async () => ({ state: "done", error: null }),
      discardRestore: async (_slug, transfer) => {
        discardedTransfers.push(transfer);
      },
    };

    const bridge: RuntimeBridge = {
      health: async () => ({
        ok: true,
        service: "mock",
        hostAdminEnabled: false,
        ...(options.bridgeSupportsBig === false ? {} : { bigBackups: 2 }),
      }),
      getHostStats: async () => ({
        metrics: {
          hostname: "test",
          platform: "linux",
          uptimeSeconds: 100,
          cpuCount: 2,
          loadAverage1m: 0.1,
          memoryTotalMb: 2048,
          memoryUsedMb: 512,
          memoryUsagePercent: 25,
          collectedAt: new Date().toISOString(),
        },
      }),
      getStatuses: async () => ({ bigapp: "running" }),
      lifecycle: async () => ({ slug: "bigapp", status: "running" }),
      getLogs: async () => [],
      inspectWorkload: async () => ({ slug: "bigapp", status: "running", containers: [] }),
      deployCompose: async () => ({ slug: "bigapp", status: "running" }),
      removeApp: async () => ({ ok: true }),
      routeCaddy: async () => ({ ok: true, slug: "bigapp", domain: null, routed: false }),
      downloadRecoveryPointStream: async () => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue(archive);
            controller.close();
          },
        }),
        filename: "bigapp.tar.gz",
      }),
      ...(options.bridgeSupportsBig === false ? {} : { bigBackups: bigBridge }),
    } as unknown as RuntimeBridge;

    const s3Client = new S3CompatibleClient({
      allowPrivateNetworkForTest: true,
      timeoutMs: 10_000,
    });
    const built = createVpsAgentApp({
      store,
      bridge,
      appsRoot: tmpDir,
      sessionSecret: "big-backups-session-secret-32-bytes!",
      isLocalListener: true,
      s3Client,
    });
    // Use smaller part/chunk sizes for fast multi-part tests
    (built.backupScheduler.bigRunner as unknown as { partSizeBytes: number }).partSizeBytes = 64 * 1024;
    (built.backupScheduler.bigRunner as unknown as { chunkSizeBytes: number }).chunkSizeBytes = 32 * 1024;
    (built.backupScheduler.bigRunner as unknown as { opts: { retryOptions: unknown } }).opts.retryOptions = {
      maxAttempts: 3,
      baseDelayMs: 15,
    };
    cleanups.push(() => built.backupScheduler.stop());

    return {
      ...built,
      store,
      bridge,
      s3Client,
      s3Server,
      archive,
      archiveSha,
      getPreparedArchive: () => preparedArchive,
      appliedTransfers,
      discardedTransfers,
    };
  }

  it("streams multipart VPB3 backup, retries transient 500/expired-signature with fresh SigV4, verifies read-back, and restores cleanly", async () => {
    const env = await setup({
      faults: {
        failPartOnce: {
          partNumber: 2,
          status: 403,
          body: "<Error><Code>RequestTimeTooSkewed</Code></Error>",
        },
        completeXmlErrorOnce: true,
      },
    });

    const created = await env.backupScheduler.backupApp("bigapp", "manual", {
      includeWorkspace: true,
    });
    expect(created.details?.format).toBe(3);
    expect(created.details?.folders).toEqual(["data", "workspace"]);
    expect(created.plaintextSha256).toBe(env.archiveSha);
    expect(created.sizeBytes).toBe(env.archive.length);
    expect(env.store.listPendingMultipartUploads()).toEqual([]);

    // Confirm part 2 was retried and every attempt had a valid Authorization header
    const part2Attempts = env.s3Server.partSignatures.filter((p) => p.partNumber === 2);
    expect(part2Attempts.length).toBe(2);
    expect(part2Attempts[0]!.auth).toContain("AWS4-HMAC-SHA256");
    expect(part2Attempts[1]!.auth).toContain("AWS4-HMAC-SHA256");

    // Restore streams decrypted bytes straight to prepareRestore and applies
    const restored = await env.backupScheduler.restoreRecoveryPoint("bigapp", created.id);
    expect(restored.restored).toBe(true);
    expect(env.getPreparedArchive()?.equals(env.archive)).toBe(true);
    expect(env.appliedTransfers.length).toBe(1);
  });

  it("aborts unfinished multipart upload on network cut, and cleans up after crash/restart when abort was refused", async () => {
    const env = await setup({
      faults: {
        cutNetworkOnPart: 2,
        refuseAbort: true,
      },
    });

    await expect(env.backupScheduler.backupApp("bigapp", "manual")).rejects.toThrow(
      /could not upload/i,
    );
    // Abort was refused (500), so the upload ID is persisted in SQLite!
    const pending = env.store.listPendingMultipartUploads();
    expect(pending.length).toBe(1);
    expect(env.s3Server.uploads.size).toBe(1);

    // Simulate VPSAgent restart once S3 recovers: cleanupPendingMultipartUploads aborts it
    env.s3Server.faults.refuseAbort = false;
    await env.backupScheduler.bigRunner.cleanupPendingMultipartUploads();
    expect(env.store.listPendingMultipartUploads()).toEqual([]);
    expect(env.s3Server.uploads.size).toBe(0);
    expect(env.s3Server.abortedUploads).toContain(pending[0]!.uploadId);
  });

  it("deletes unverified upload and keeps previous points when read-back verification detects corruption", async () => {
    const env = await setup();
    const good = await env.backupScheduler.backupApp("bigapp", "manual");

    env.s3Server.faults.corruptGetOnce = true;
    await expect(env.backupScheduler.backupApp("bigapp", "manual")).rejects.toThrow(
      /could not verify/i,
    );
    // Only the original good point remains both in DB and S3
    expect(env.backupScheduler.listAppRecoveryPoints("bigapp").map((p) => p.id)).toEqual([good.id]);
    expect(env.s3Server.objects.size).toBe(1);
  });

  it("refuses restore before downloading when disk space is insufficient", async () => {
    const env = await setup({
      checkRestoreError: new RuntimeBridgeError(
        507,
        "Not enough free disk space for this restore. Nothing was changed.",
      ),
    });
    const created = await env.backupScheduler.backupApp("bigapp", "manual");
    const getsBefore = env.s3Server.getGetCount();

    await expect(
      env.backupScheduler.restoreRecoveryPoint("bigapp", created.id),
    ).rejects.toThrow(/Not enough free disk space/);
    // Zero GET requests were made to S3!
    expect(env.s3Server.getGetCount()).toBe(getsBefore);
    expect(env.appliedTransfers.length).toBe(0);
  });

  it("discards staging and marks point failed when restore encounters corrupted data", async () => {
    const env = await setup();
    const created = await env.backupScheduler.backupApp("bigapp", "manual");

    env.s3Server.faults.corruptGetOnce = true;
    await expect(
      env.backupScheduler.restoreRecoveryPoint("bigapp", created.id),
    ).rejects.toThrow(BackupIntegrityError);
    expect(env.appliedTransfers.length).toBe(0);
    expect(env.discardedTransfers.length).toBe(1);
    expect(env.store.getRecoveryPoint(created.id)?.checkResult).toBe("failed");
  });

  it("supports cancelling a running backup and refuses cancellation during restore swap", async () => {
    let releaseSwap!: () => void;
    const swapGate = new Promise<void>((r) => {
      releaseSwap = r;
    });
    const env = await setup({
      delayStreamMs: 30,
      applyRestoreGate: { wait: () => swapGate },
    });

    const { job, done } = await env.backupScheduler.startBackupAppJob("bigapp", "manual");
    expect(job.status).toBe("running");
    expect(job.canCancel).toBe(true);
    env.backupScheduler.cancelBackupJob("bigapp", job.id);
    await expect(done).rejects.toThrow(/cancelled/i);
    expect(env.backupScheduler.getBackupJob(job.id)?.status).toBe("cancelled");
    expect(env.s3Server.uploads.size).toBe(0);

    // Create a completed point (without delay) and test swap non-cancellability
    const env2 = await setup({
      applyRestoreGate: { wait: () => swapGate },
    });
    const point = await env2.backupScheduler.backupApp("bigapp", "manual");
    const restore = await env2.backupScheduler.startRestoreRecoveryPointJob("bigapp", point.id);
    // Wait until phase becomes "swapping"
    for (let i = 0; i < 50; i++) {
      if (env2.backupScheduler.getBackupJob(restore.job.id)?.phase === "swapping") break;
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(env2.backupScheduler.getBackupJob(restore.job.id)?.canCancel).toBe(false);
    expect(() => env2.backupScheduler.cancelBackupJob("bigapp", restore.job.id)).toThrow(
      /cannot be cancelled/i,
    );
    releaseSwap();
    await restore.done;
  });

  it("handles an older Runtime Bridge cleanly while keeping small VPB2 backups working", async () => {
    const env = await setup({ bridgeSupportsBig: false });
    const size = await env.backupScheduler.measureAppBackup("bigapp");
    expect(size.supported).toBe(false);
    if (!size.supported) {
      expect(size.reason).toMatch(/Update the Runtime Bridge/i);
    }

    await expect(
      env.backupScheduler.backupApp("bigapp", "manual", { includeWorkspace: true }),
    ).rejects.toThrow(/Update the Runtime Bridge/i);

    // Legacy small backup still works!
    const small = await env.backupScheduler.backupApp("bigapp", "manual");
    expect(small.details).toBeNull();
    expect(small.checkResult).toBe("verified");
  });

  it("allows all big-backup API routes through the managed-server relay policy", () => {
    expect(isRelayAllowed("GET", "/api/apps/bigapp/backup-size")).toBe(true);
    expect(isRelayAllowed("PUT", "/api/apps/bigapp/recovery-points/settings")).toBe(true);
    expect(isRelayAllowed("GET", "/api/apps/bigapp/backup-jobs/bjob_123")).toBe(true);
    expect(isRelayAllowed("POST", "/api/apps/bigapp/backup-jobs/bjob_123/cancel")).toBe(true);
    // Direct download stays denied on the relay
    expect(isRelayAllowed("POST", "/api/apps/bigapp/backup")).toBe(false);
  });

  it("does not prune older verified backups when a SQLite database was unsettled", async () => {
    const env = await setup();
    const good1 = await env.backupScheduler.backupApp("bigapp", "manual");
    const good2 = await env.backupScheduler.backupApp("bigapp", "manual");
    expect(good1.checkResult).toBe("verified");
    expect(good2.checkResult).toBe("verified");
    env.store.updateBackupStorageSettings({ retentionCount: 1 });

    // Inject an unsettled SQLite database on the next backup.
    const origOpen = env.bridge.bigBackups!.openBackup;
    env.bridge.bigBackups!.openBackup = async (slug, opts) => {
      const inner = await origOpen(slug, opts);
      return (async function* () {
        for await (const frame of inner) {
          if (frame.kind === "finished") {
            yield {
              kind: "finished" as const,
              result: {
                ...frame.result,
                unsettledDatabases: ["data/app.db"],
                unsettledDatabaseCount: 1,
              },
            };
          } else {
            yield frame;
          }
        }
      })();
    };

    const unsettled = await env.backupScheduler.backupApp("bigapp", "manual");
    expect(unsettled.checkResult).toBeNull();
    expect(unsettled.details?.unsettledDatabases).toEqual(["data/app.db"]);
    // Older verified backups were NOT pruned!
    expect(env.store.getRecoveryPoint(good1.id)).not.toBeNull();
    expect(env.store.getRecoveryPoint(good2.id)).not.toBeNull();

    // Even if the user checks the unsettled backup (which verifies bytes match),
    // it must NOT consume a retention slot and prune a good backup under retentionCount = 2.
    env.store.updateBackupStorageSettings({ retentionCount: 2 });
    const checkedUnsettled = await env.backupScheduler.verifyRecoveryPoint("bigapp", unsettled.id);
    expect(checkedUnsettled.checkResult).toBe("verified");
    env.bridge.bigBackups!.openBackup = origOpen;
    const good3 = await env.backupScheduler.backupApp("bigapp", "manual");
    expect(good3.checkResult).toBe("verified");
    // good2 and good3 are the 2 kept consistent backups; good1 (older than 2 good) is pruned,
    // while good2 was NOT pushed out by checkedUnsettled!
    expect(env.store.getRecoveryPoint(good2.id)).not.toBeNull();
    expect(env.store.getRecoveryPoint(good3.id)).not.toBeNull();

    // A previously verified backup whose latest check FAILED must also NOT count toward
    // the retentionCount = 2 minimum and cause good2 to be deleted.
    env.store.recordRecoveryPointCheck(good3.id, "failed", good3.destinationId!);
    const good4 = await env.backupScheduler.backupApp("bigapp", "manual");
    expect(good4.checkResult).toBe("verified");
    expect(env.store.getRecoveryPoint(good2.id)).not.toBeNull();
    expect(env.store.getRecoveryPoint(good4.id)).not.toBeNull();
  });

  it("does not clear archive protection if an app is deleted while a verify check is running", async () => {
    const env = await setup();
    const point = await env.backupScheduler.backupApp("bigapp", "manual");
    expect(point.archived).toBe(false);

    // Pause S3 download mid-verify so we can simulate concurrent app deletion archiving the point.
    let releaseGet!: () => void;
    const gate = new Promise<void>((r) => {
      releaseGet = r;
    });
    const origGet = env.s3Client.getObjectStream.bind(env.s3Client);
    env.s3Client.getObjectStream = (async (...args: Parameters<typeof origGet>) => {
      await gate;
      return origGet(...args);
    }) as typeof origGet;

    const verify = await env.backupScheduler.startVerifyRecoveryPointJob("bigapp", point.id);
    // Simulate deletion completing and archiving recovery points while verify is in flight.
    env.store.deleteApp("bigapp");
    expect(env.store.getRecoveryPoint(point.id)?.archived).toBe(true);
    releaseGet();
    const checked = await verify.done;
    expect(checked.checkResult).toBe("verified");
    expect(checked.archived).toBe(true);
  });
});
