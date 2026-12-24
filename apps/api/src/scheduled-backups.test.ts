import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { RegistryStore, type HostLookupFn, type RuntimeBridge } from "@vpsagent/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createVpsAgentApp } from "./app.js";
import { MCP_TOOLS } from "./mcp-tools.js";
import { Readable } from "node:stream";
import {
  S3CompatibleClient,
  decryptBackupBlob,
  decryptStreamToFile,
  encryptBackupBlob,
  encryptStreamToFile,
  signAwsV4Request,
} from "./s3-client.js";

function createMockS3Server() {
  const objects = new Map<string, Buffer>();
  const pending = new Map<string, Promise<void>>();
  const faults = {
    truncateUpload: false, dropUploadResponse: false,
    denyRead: false, denyDelete: false, protectedKey: "", deleteDelayMs: 0,
    download: "normal" as "normal" | "silent" | "trickle",
  };
  const requests: Array<{ method: string; url: string; auth: string | undefined }> = [];
  const server = http.createServer((req, res) => {
    const key = req.url ?? "/";
    requests.push({
      method: req.method ?? "GET",
      url: key,
      auth: req.headers.authorization,
    });
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      await pending.get(key);
      const body = Buffer.concat(chunks);
      if (req.method === "PUT") {
        objects.set(key, faults.truncateUpload ? body.subarray(0, -1) : body);
        if (faults.dropUploadResponse) {
          res.destroy();
          return;
        }
        res.writeHead(200);
        res.end();
      } else if (req.method === "GET") {
        const hit = objects.get(key);
        if (faults.denyRead) {
          res.writeHead(403);
          res.end("provider-only error details");
        } else if (!hit) {
          res.writeHead(404);
          res.end();
        } else {
          res.writeHead(200, { "Content-Length": String(hit.length) });
          if (faults.download !== "normal") {
            res.flushHeaders();
            let offset = 0;
            const timer = setInterval(() => {
              if (faults.download === "trickle") {
                res.write(hit.subarray(offset, ++offset));
                if (offset === hit.length) res.end();
              }
            }, 30);
            res.on("close", () => clearInterval(timer));
            return;
          }
          res.end(hit);
        }
      } else if (req.method === "DELETE") {
        if (faults.denyDelete || key === faults.protectedKey) {
          res.writeHead(403);
          res.end();
          return;
        }
        objects.delete(key);
        if (faults.deleteDelayMs) await new Promise((resolve) => setTimeout(resolve, faults.deleteDelayMs));
        res.writeHead(204);
        res.end();
      } else {
        res.writeHead(405);
        res.end();
      }
    });
  });

  return new Promise<{
    endpoint: string;
    objects: Map<string, Buffer>;
    pending: Map<string, Promise<void>>;
    faults: typeof faults;
    requests: Array<{ method: string; url: string; auth: string | undefined }>;
    close: () => Promise<void>;
  }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        endpoint: `http://127.0.0.1:${port}`,
        objects,
        pending,
        faults,
        requests,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

describe("Scheduled backups & one-click restore (Features 2 & 3)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()?.();
    }
  });

  it("encrypts and decrypts backup blobs with AES-256-GCM and rejects wrong key, tampering, or AAD swap", () => {
    const key = crypto.randomBytes(32);
    const plaintext = Buffer.from("super-secret-app-data-and-postgres-dump", "utf8");
    const encrypted = encryptBackupBlob(plaintext, key, "vpsagent-recovery-v1:blog:rp_1");

    expect(encrypted.includes(plaintext)).toBe(false);
    expect(
      decryptBackupBlob(encrypted, key, "vpsagent-recovery-v1:blog:rp_1").equals(plaintext),
    ).toBe(true);

    // Tampered byte
    const tampered = Buffer.from(encrypted);
    tampered[tampered.length - 1]! ^= 0xff;
    expect(() =>
      decryptBackupBlob(tampered, key, "vpsagent-recovery-v1:blog:rp_1"),
    ).toThrow(/decrypt/i);

    // Wrong AAD (cross-app substitution)
    expect(() =>
      decryptBackupBlob(encrypted, key, "vpsagent-recovery-v1:other:rp_1"),
    ).toThrow(/decrypt/i);

    // Wrong key
    expect(() =>
      decryptBackupBlob(encrypted, crypto.randomBytes(32), "vpsagent-recovery-v1:blog:rp_1"),
    ).toThrow(/decrypt/i);
  });

  it("streams multi-chunk encryption and decryption to disk with flat memory and cleans up on tamper", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-stream-enc-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const key = crypto.randomBytes(32);
    const aad = "vpsagent-recovery-v1:blog:rp_stream";
    const original = crypto.randomBytes(200_000);
    const encPath = path.join(tmp, "out.vpb");
    const decPath = path.join(tmp, "plain.tar.gz");

    // Feed in uneven tiny/medium chunks
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        let offset = 0;
        const sizes = [3, 17, 1024, 65_537, 133_419];
        for (const sz of sizes) {
          if (offset >= original.length) break;
          controller.enqueue(new Uint8Array(original.subarray(offset, offset + sz)));
          offset += sz;
        }
        controller.close();
      },
    });

    const enc = await encryptStreamToFile({
      source,
      destPath: encPath,
      key,
      aad,
      maxPlaintextBytes: 1_000_000,
    });
    expect(enc.plaintextBytes).toBe(original.length);
    expect(enc.ciphertextBytes).toBe(original.length + 4 + 12 + 16);

    // Decrypt in 7-byte chunks to stress header + sliding 16-byte auth-tag boundary
    const encryptedBytes = fs.readFileSync(encPath);
    const tinyChunks: Buffer[] = [];
    for (let i = 0; i < encryptedBytes.length; i += 7) {
      tinyChunks.push(encryptedBytes.subarray(i, i + 7));
    }
    const dec = await decryptStreamToFile({
      source: Readable.from(tinyChunks),
      destPath: decPath,
      key,
      aad,
    });
    expect(dec.plaintextSha256).toBe(enc.plaintextSha256);
    expect(fs.readFileSync(decPath).equals(original)).toBe(true);

    // Tampering with auth tag deletes partial output file and throws
    const tampered = Buffer.from(encryptedBytes);
    tampered[tampered.length - 1]! ^= 0x01;
    const badPath = path.join(tmp, "bad.tar.gz");
    await expect(
      decryptStreamToFile({
        source: Readable.from([tampered]),
        destPath: badPath,
        key,
        aad,
      }),
    ).rejects.toThrow(/decrypt/i);
    expect(fs.existsSync(badPath)).toBe(false);
  });

  it("signs AWS Signature V4 requests deterministically", () => {
    const headers = signAwsV4Request({
      method: "PUT",
      hostHeader: "s3.example.com",
      canonicalUri: "/my-bucket/vpsagent/test.vpb",
      region: "auto",
      accessKeyId: "AKIA_TEST",
      secretAccessKey: "secret-key",
      payloadSha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      now: new Date("2026-06-01T03:00:00.000Z"),
    });
    expect(headers.Authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIA_TEST\/20260601\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[a-f0-9]{64}$/,
    );
    expect(headers["x-amz-date"]).toBe("20260601T030000Z");
  });

  async function setupBackups(
    timeoutMs?: number,
    lookupFn?: HostLookupFn,
    seedBeforeUpgrade?: (store: RegistryStore, endpoint: string) => void,
  ) {
    const s3Server = await createMockS3Server();
    cleanups.push(() => s3Server.close());

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-backups-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const endpoint = lookupFn ? s3Server.endpoint.replace("127.0.0.1", "storage.example.com") : s3Server.endpoint;
    const dbPath = seedBeforeUpgrade ? path.join(tmp, "registry.db") : ":memory:";
    const options = { encryptionSecret: crypto.randomUUID() };
    if (seedBeforeUpgrade) {
      const previous = new RegistryStore(dbPath, options);
      try {
        seedBeforeUpgrade(previous, endpoint);
      } finally {
        previous.close();
      }
    }
    const store = new RegistryStore(dbPath, options);
    store.updateSetupState({ claimed: true });
    cleanups.push(() => store.close());

    const archiveContent = Buffer.from("FAKE-RECOVERY-TAR-GZ-CONTENT-V1", "utf8");
    const restoredTransfers: Array<{
      slug: string;
      transfer: string;
      sha256: string;
      bytesSeen: Buffer;
    }> = [];

    const bridge = {
      async downloadRecoveryPointStream(slug: string) {
        return {
          filename: `${slug}.tar.gz`,
          contentType: "application/gzip",
          stream: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(archiveContent));
              controller.close();
            },
          }),
        };
      },
      async restoreRecoveryPoint(input: {
        slug: string;
        transfer: string;
        sha256: string;
      }) {
        const filePath = path.join(tmp, `.restore-${input.transfer}`);
        const bytesSeen = fs.readFileSync(filePath);
        restoredTransfers.push({ ...input, bytesSeen });
        return { restored: true as const };
      },
    } as unknown as RuntimeBridge;

    const s3Client = new S3CompatibleClient({
      allowPrivateNetworkForTest: true,
      timeoutMs,
      lookupFn,
    });

    const { app, sessions, backupScheduler, healthAlerter } = createVpsAgentApp({
      store,
      bridge,
      appsRoot: tmp,
      sessionSecret: crypto.randomUUID(),
      s3Client,
      trustProxy: true,
      defaultPeerIp: "172.18.0.2",
    });
    cleanups.push(() => {
      backupScheduler.stop();
      healthAlerter.stop();
    });
    store.upsertApp({
      slug: "notes",
      name: "Notes",
      sourceType: "image",
      image: "nginx:alpine",
      gitRepoUrl: null,
      gitBranch: null,
      dockerfilePath: "Dockerfile",
      domain: null,
      folderPath: path.join(tmp, "notes"),
      internalPort: 8080,
      probeHttp: true,
      probePath: "/",
      status: "running",
      cpuLimit: "0.5",
      memoryLimitMb: 256,
      companions: [{ type: "postgres", version: "16" }],
    });

    // Save storage config directly (local HTTP endpoint for test)
    store.updateBackupStorageSettings({
      enabled: true,
      endpoint,
      region: "auto",
      bucket: "test-bucket",
      prefix: "vpsagent",
      accessKeyId: "AKIA_DEMO",
      secretAccessKey: "super-secret-s3-key",
      scheduleHourUtc: 3,
      retentionCount: 2,
    });

    return {
      app, sessions, backupScheduler, healthAlerter, store, s3Server,
      bridge, tmp, archiveContent, restoredTransfers,
    };
  }

  it("tests read access and cleans up the connection probe even if readback fails", async () => {
    const { backupScheduler, s3Server } = await setupBackups();
    s3Server.faults.denyRead = true;
    await expect(backupScheduler.testConnection()).rejects.toThrow(/403/);
    expect(s3Server.requests.map((r) => r.method)).toEqual(["PUT", "GET", "DELETE"]);
    expect(s3Server.objects.size).toBe(0);
    s3Server.faults.denyRead = false;
    s3Server.faults.truncateUpload = true;
    await expect(backupScheduler.testConnection()).rejects.toThrow(/incomplete/);
    expect(s3Server.objects.size).toBe(0);
    s3Server.faults.denyDelete = true;
    await expect(backupScheduler.testConnection()).rejects.toThrow(/incomplete.*rejected delete.*403/i);
    s3Server.faults.truncateUpload = false;
    await expect(backupScheduler.testConnection()).rejects.toThrow(/rejected delete/);
  });

  it.each(["silent", "trickle"] as const)(
    "ends a %s download, keeps the old point and unlocks the app",
    async (mode) => {
      const { backupScheduler, s3Server, store } = await setupBackups(400);
      store.updateBackupStorageSettings({ retentionCount: 1 });
      const good = await backupScheduler.backupApp("notes", "manual");
      s3Server.faults.download = mode;
      await expect(backupScheduler.backupApp("notes", "scheduled")).rejects.toThrow(/could not verify/i);
      expect(store.listRecoveryPoints()).toEqual([good]);
      expect(s3Server.objects.size).toBe(1);
      expect((await backupScheduler.verifyRecoveryPoint("notes", good.id)).checkResult).toBe("failed");
      s3Server.faults.download = "normal";
      expect((await backupScheduler.verifyRecoveryPoint("notes", good.id)).checkResult).toBe("verified");
    },
  );

  it("releases the app when DNS stalls and never sends a late verification request", async () => {
    const addresses = [{ address: "127.0.0.1", family: 4 }];
    const lookup = vi.fn(async () => addresses);
    const { backupScheduler, s3Server } = await setupBackups(400, lookup);
    const point = await backupScheduler.backupApp("notes", "manual");
    const late = Promise.withResolvers<typeof addresses>();
    lookup.mockReturnValueOnce(late.promise);
    expect((await backupScheduler.verifyRecoveryPoint("notes", point.id)).checkResult).toBe("failed");
    late.resolve(addresses);
    expect((await backupScheduler.verifyRecoveryPoint("notes", point.id)).checkResult).toBe("verified");
    expect(s3Server.requests.map((r) => r.method)).toEqual(["PUT", "GET", "GET"]);
  });

  it("does not delete or queue backups or probes when hostname lookup fails", async () => {
    const lookup = vi.fn(async () => [{ address: "127.0.0.1", family: 4 }]);
    const { backupScheduler, s3Server } = await setupBackups(400, lookup);
    lookup.mockRejectedValueOnce(new Error("Cannot resolve storage"))
      .mockRejectedValueOnce(new Error("Cannot resolve storage"));
    await expect(backupScheduler.backupApp("notes", "manual")).rejects.toThrow(/could not upload/i);
    await expect(backupScheduler.testConnection()).rejects.toThrow(/cannot resolve storage/i);
    expect(lookup).toHaveBeenCalledTimes(2);
    await backupScheduler.backupApp("notes", "manual");
    expect(s3Server.requests.map((r) => r.method)).toEqual(["PUT", "GET"]);
  });

  it.each(["backup", "probe"] as const)(
    "remembers the new %s object when its upload response is lost and cleanup fails",
    async (kind) => {
      const { backupScheduler, s3Server, store } = await setupBackups();
      const good = await backupScheduler.backupApp("notes", "manual");
      s3Server.faults.dropUploadResponse = s3Server.faults.denyDelete = true;
      const request = kind === "backup"
        ? backupScheduler.backupApp("notes", "manual")
        : backupScheduler.testConnection();
      await expect(request).rejects.toThrow(/cleanup failed|rejected delete/i);
      const [put, cleanup] = s3Server.requests.slice(-2);
      expect(put!.method).toBe("PUT");
      expect(cleanup).toMatchObject({ method: "DELETE", url: put!.url });
      expect(s3Server.objects.has(put!.url)).toBe(true);
      expect(store.listRecoveryPoints()).toEqual([good]);

      s3Server.faults.dropUploadResponse = s3Server.faults.denyDelete = false;
      await backupScheduler.backupApp("notes", "scheduled");
      expect(s3Server.objects.has(put!.url)).toBe(false);
      expect(s3Server.objects.has(`/test-bucket/${good.objectKey}`)).toBe(true);
    },
  );

  it.each(["truncateUpload", "denyRead"] as const)(
    "keeps the last good backup when storage accepts an upload but fails verification (%s)",
    async (fault) => {
      const { backupScheduler, s3Server, store } = await setupBackups();
      store.updateBackupStorageSettings({ retentionCount: 1 });
      const good = await backupScheduler.backupApp("notes", "manual");
      expect(good.checkResult).toBe("verified");
      expect(good.checkedAt).toBeTruthy();
      const original = new Map(s3Server.objects);
      s3Server.faults[fault] = true;
      const run = await backupScheduler.runAllAppsBackup("scheduled");
      expect(run).toMatchObject({ status: "failed", appsFailed: 1, appsSucceeded: 0 });
      expect(run.summary).toMatch(/could not verify/i);
      expect(run.summary).not.toContain("provider-only");
      expect(store.listRecoveryPoints()).toEqual([good]);
      expect(s3Server.objects).toEqual(original);
      expect(store.listAuditEvents().some((e) => e.action === "backup.verification_failed")).toBe(true);
      expect(backupScheduler.isRunning()).toBe(false);
    },
  );

  it.each(["verify", "delete"] as const)(
    "retries only the busy app when a daily backup overlaps a %s request",
    async (operation) => {
      const { backupScheduler, s3Server, store } = await setupBackups();
      let now = new Date("2026-06-01T03:00:00Z");
      vi.spyOn(backupScheduler as unknown as { nowFn: () => Date }, "nowFn")
        .mockImplementation(() => now);
      store.upsertApp({ ...store.getApp("notes")!, slug: "other" });
      const point = await backupScheduler.backupApp("notes", "manual");
      let release!: () => void;
      s3Server.pending.set(`/test-bucket/${point.objectKey}`, new Promise<void>((resolve) => {
        release = resolve;
      }));
      const busy = operation === "verify"
        ? backupScheduler.verifyRecoveryPoint("notes", point.id)
        : backupScheduler.deleteRecoveryPoint("notes", point.id);
      try {
        await backupScheduler.tick();
        expect(store.getBackupStorageSettings().lastScheduledDateUtc).toBeNull();
        expect(store.getSetting("scheduled_backup_deferred_slugs")).toEqual({
          dateUtc: "2026-06-01", slugs: ["notes"],
        });
        expect(store.listRecoveryPoints({ slug: "other" })).toHaveLength(1);
      } finally {
        release();
        await busy;
      }

      now = new Date("2026-06-01T03:15:00Z");
      expect(await backupScheduler.tick()).toMatchObject({ appsAttempted: 1, appsSucceeded: 1 });
      expect(store.listRecoveryPoints({ slug: "notes" })[0]?.trigger).toBe("scheduled");
      expect(store.listRecoveryPoints({ slug: "other" })).toHaveLength(1);
      expect(store.getBackupStorageSettings().lastScheduledDateUtc).toBe("2026-06-01");
      expect(await backupScheduler.tick()).toBeNull();
    },
  );

  it("retries unverified upload cleanup only against its original storage location", async () => {
    const { backupScheduler, s3Server, store } = await setupBackups();
    const good = await backupScheduler.backupApp("notes", "manual");
    s3Server.faults.denyRead = s3Server.faults.denyDelete = true;
    await expect(backupScheduler.backupApp("notes", "manual")).rejects.toThrow(/cleanup failed/i);
    expect(store.listRecoveryPoints()).toEqual([good]);
    const orphan = s3Server.requests.at(-1)!.url;
    expect(s3Server.objects.has(orphan)).toBe(true);

    s3Server.faults.denyRead = s3Server.faults.denyDelete = false;
    store.updateBackupStorageSettings({ prefix: "different" });
    await backupScheduler.backupApp("notes", "scheduled");
    expect(s3Server.objects.has(orphan)).toBe(true);
    store.updateBackupStorageSettings({ prefix: "vpsagent" });
    await backupScheduler.backupApp("notes", "scheduled");
    expect(s3Server.objects.has(orphan)).toBe(false);
    await backupScheduler.backupApp("notes", "scheduled");
    expect(s3Server.requests.filter((r) => r.method === "DELETE" && r.url === orphan)).toHaveLength(2);
  });

  it("keeps retention, verification, restore and deletion scoped to the original destination", async () => {
    const { backupScheduler, s3Server, store } = await setupBackups();
    store.updateBackupStorageSettings({ retentionCount: 1 });
    const original = await backupScheduler.backupApp("notes", "manual");
    store.updateBackupStorageSettings({ bucket: "second" });
    const second = await backupScheduler.backupApp("notes", "scheduled");
    expect(backupScheduler.listAppRecoveryPoints("notes")).toEqual([second]);
    expect(store.getRecoveryPoint(original.id)).toEqual(original);
    const before = s3Server.requests.length;
    await expect(backupScheduler.verifyRecoveryPoint("notes", original.id)).rejects.toThrow(/different endpoint/i);
    await expect(backupScheduler.restoreRecoveryPoint("notes", original.id)).rejects.toThrow(/different endpoint/i);
    await expect(backupScheduler.deleteRecoveryPoint("notes", original.id)).rejects.toThrow(/different endpoint/i);
    store.updateBackupStorageSettings({ endpoint: "https://second.example.com" });
    await expect(backupScheduler.deleteRecoveryPoint("notes", second.id)).rejects.toThrow(/different endpoint/i);
    expect(s3Server.requests).toHaveLength(before);

    store.updateBackupStorageSettings({ endpoint: s3Server.endpoint, bucket: "test-bucket" });
    expect(backupScheduler.listAppRecoveryPoints("notes")).toEqual([original]);
    await backupScheduler.restoreRecoveryPoint("notes", original.id);
    await backupScheduler.deleteRecoveryPoint("notes", original.id);
    expect(s3Server.objects.has(`/second/${second.objectKey}`)).toBe(true);
  });

  it("keeps hidden backups recoverable after deletion and protects them from a reused slug's retention", async () => {
    const { backupScheduler, store, s3Server, restoredTransfers } = await setupBackups();
    const app = store.getApp("notes")!;
    const original = await backupScheduler.backupApp("notes", "manual");
    store.updateBackupStorageSettings({ bucket: "second", retentionCount: 1 });
    expect(backupScheduler.listAppRecoveryPoints("notes")).toEqual([]);
    const other = await backupScheduler.backupApp("notes", "manual");
    store.deleteApp("notes");
    store.upsertApp(app);
    expect(store.getRecoveryPoint(other.id)).toMatchObject({ archived: true });
    store.updateBackupStorageSettings({ bucket: "test-bucket" });
    await backupScheduler.backupApp("notes", "scheduled");
    expect(backupScheduler.listAppRecoveryPoints("notes")).toContainEqual({ ...original, archived: true });
    expect(s3Server.requests.some((r) => r.method === "DELETE")).toBe(false);
    await backupScheduler.restoreRecoveryPoint("notes", original.id);
    expect(restoredTransfers).toHaveLength(1);
    expect(store.getRecoveryPoint(original.id)).toMatchObject({ archived: false, checkResult: "verified" });
  });

  it("keeps a verified archive protected if the recreated app rejects the restore", async () => {
    const { backupScheduler, store, s3Server, bridge } = await setupBackups();
    store.updateBackupStorageSettings({ retentionCount: 1 });
    const app = store.getApp("notes")!;
    const original = await backupScheduler.backupApp("notes", "manual");
    store.deleteApp("notes");
    store.upsertApp({ ...app, companions: [] });
    vi.spyOn(bridge as Required<RuntimeBridge>, "restoreRecoveryPoint").mockRejectedValueOnce(new Error("Postgres missing"));
    await expect(backupScheduler.restoreRecoveryPoint("notes", original.id)).rejects.toThrow(/Postgres missing/);
    expect(store.getRecoveryPoint(original.id)).toMatchObject({
      archived: true, checkResult: "verified", destinationId: original.destinationId,
    });
    await backupScheduler.backupApp("notes", "scheduled");
    expect(store.getRecoveryPoint(original.id)?.archived).toBe(true);
    expect(s3Server.objects.has(`/test-bucket/${original.objectKey}`)).toBe(true);
    expect((await backupScheduler.verifyRecoveryPoint("notes", original.id)).archived).toBe(false);
  });

  it("recovers records and queued deletes saved before endpoint normalization", async () => {
    const hash = (...parts: (string | null)[]) =>
      crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
    const content = Buffer.from("archive before upgrade");
    const { backupScheduler, store, s3Server } = await setupBackups(
      undefined, async () => [{ address: "127.0.0.1", family: 4 }],
      (previous, endpoint) => {
        const raw = endpoint.replace("storage.example.com", "Storage.Example.COM");
        previous.updateBackupStorageSettings({ endpoint: raw, bucket: "test-bucket", prefix: "vpsagent" });
        previous.createRecoveryPoint({
          id: "rp_saved", slug: "notes", objectKey: "saved.vpb", trigger: "manual",
          plaintextSha256: crypto.createHash("sha256").update(content).digest("hex"),
          sizeBytes: content.length, includesPostgres: false,
          verifiedDestinationId: hash(raw, "test-bucket"),
        });
        const queue = (url: string, slug: string | null) =>
          `backup_cleanup_${hash(url, "test-bucket", "vpsagent", slug)}`;
        previous.setSetting(queue(raw, "notes"), ["old.vpb"]);
        previous.setSetting(queue(endpoint, "notes"), ["new.vpb"]);
        previous.setSetting(queue(raw, null), ["probe.tmp"]);
        previous.setSetting(queue(`${raw}/other`, "notes"), ["unrelated.vpb"]);
      },
    );
    const { encryptionKey } = store.getBackupStorageSecrets();
    s3Server.objects.set("/test-bucket/saved.vpb", encryptBackupBlob(
      content, encryptionKey!, "vpsagent-recovery-v1:notes:rp_saved",
    ));
    expect(backupScheduler.listAppRecoveryPoints("notes").map((p) => p.id)).toEqual(["rp_saved"]);
    expect((await backupScheduler.verifyRecoveryPoint("notes", "rp_saved")).checkResult).toBe("verified");
    store.updateBackupStorageSettings({ bucket: "second" });
    await backupScheduler.backupApp("notes", "scheduled");
    expect(s3Server.requests.some((r) => r.method === "DELETE")).toBe(false);
    store.updateBackupStorageSettings({ bucket: "test-bucket", retentionCount: 4 });
    for (let i = 0; i < 3; i++) await backupScheduler.backupApp("notes", "scheduled");
    expect(s3Server.requests.filter((r) => r.method === "DELETE").map((r) => r.url).sort()).toEqual([
      "/test-bucket/new.vpb", "/test-bucket/old.vpb", "/test-bucket/probe.tmp",
    ]);
  });

  it("shares destination identity for equivalent origins but not distinct routing paths", async () => {
    const { backupScheduler, store, s3Server } = await setupBackups();
    const saved = store.createRecoveryPoint({
      slug: "notes", objectKey: "saved.vpb", trigger: "manual", includesPostgres: false,
      sizeBytes: 20, plaintextSha256: "a".repeat(64),
      verifiedDestinationId: crypto.createHash("sha256")
        .update(JSON.stringify(["https://storage.example.com", "test-bucket"])).digest("hex"),
    });
    store.updateBackupStorageSettings({ endpoint: "https://STORAGE.example.com:443/" });
    expect(backupScheduler.listAppRecoveryPoints("notes")).toEqual([saved]);
    store.updateBackupStorageSettings({ endpoint: "https://storage.example.com:8443" });
    expect(backupScheduler.listAppRecoveryPoints("notes")).toEqual([]);
    const explicitPort = store.createRecoveryPoint({
      ...saved, id: "rp_explicit", objectKey: "explicit.vpb",
      verifiedDestinationId: crypto.createHash("sha256")
        .update(JSON.stringify(["https://storage.example.com:443/archive", "test-bucket"])).digest("hex"),
    });
    store.updateBackupStorageSettings({ endpoint: "https://storage.example.com/archive" });
    expect(backupScheduler.listAppRecoveryPoints("notes").map((p) => p.id)).toEqual([explicitPort.id]);
    store.updateBackupStorageSettings({ endpoint: `${s3Server.endpoint}/s3`, retentionCount: 1 });
    const point = await backupScheduler.backupApp("notes", "manual");
    store.updateBackupStorageSettings({ endpoint: `${s3Server.endpoint}/S3` });
    expect(backupScheduler.listAppRecoveryPoints("notes")).toEqual([]);
    store.updateBackupStorageSettings({ endpoint: `${s3Server.endpoint}/a/../s3/` });
    expect(backupScheduler.listAppRecoveryPoints("notes")).toEqual([point]);
    expect((await backupScheduler.verifyRecoveryPoint("notes", point.id)).checkResult).toBe("verified");
    await backupScheduler.backupApp("notes", "manual");
    expect(s3Server.objects.has(`/s3/test-bucket/${point.objectKey}`)).toBe(false);
  });

  it("lets owners reconnect legacy points only after checking the selected archive", async () => {
    const { backupScheduler, s3Server, store, archiveContent } = await setupBackups();
    const { encryptionKey } = store.getBackupStorageSecrets();
    const makeLegacy = (objectKey: string) => store.createRecoveryPoint({
      slug: "notes", objectKey, trigger: "manual", includesPostgres: false,
      sizeBytes: archiveContent.length,
      plaintextSha256: crypto.createHash("sha256").update(archiveContent).digest("hex"),
    });
    const first = makeLegacy("first.vpb");
    const other = makeLegacy("other.vpb");
    s3Server.objects.set(`/test-bucket/${first.objectKey}`, encryptBackupBlob(
      archiveContent, encryptionKey!, `vpsagent-recovery-v1:notes:${first.id}`,
    ));

    store.updateBackupStorageSettings({ bucket: "second", retentionCount: 1 });
    await backupScheduler.backupApp("notes", "scheduled");
    const failed = await backupScheduler.verifyRecoveryPoint("notes", first.id);
    expect(failed).toMatchObject({ checkResult: "failed", destinationId: null });
    await expect(backupScheduler.deleteRecoveryPoint("notes", first.id)).rejects.toThrow(/verify/i);
    expect(s3Server.requests.some((r) => r.method === "DELETE")).toBe(false);

    store.updateBackupStorageSettings({ bucket: "test-bucket" });
    const checked = await backupScheduler.verifyRecoveryPoint("notes", first.id);
    expect(checked.checkResult).toBe("verified");
    expect(checked.destinationId).toBeTruthy();
    expect(store.getRecoveryPoint(other.id)).toEqual(other);
    await backupScheduler.restoreRecoveryPoint("notes", first.id);
    store.updateBackupStorageSettings({ bucket: "second" });
    await expect(backupScheduler.deleteRecoveryPoint("notes", first.id)).rejects.toThrow(/different endpoint/i);
  });

  it("continues pruning other expired points when one object is protected", async () => {
    const { backupScheduler, s3Server, store } = await setupBackups();
    const oldest = await backupScheduler.backupApp("notes", "manual");
    const protectedPoint = await backupScheduler.backupApp("notes", "manual");
    s3Server.faults.protectedKey = `/test-bucket/${protectedPoint.objectKey}`;
    store.updateBackupStorageSettings({ retentionCount: 1 });
    const latest = await backupScheduler.backupApp("notes", "scheduled");
    expect(store.listRecoveryPoints()).toEqual([latest, protectedPoint]);
    expect(s3Server.objects.has(`/test-bucket/${oldest.objectKey}`)).toBe(false);
  });

  it("accepts slow delete confirmations within the overall budget for both retention and retries", async () => {
    const { backupScheduler, store, s3Server } = await setupBackups(800);
    store.updateBackupStorageSettings({ retentionCount: 1 });
    await backupScheduler.backupApp("notes", "manual");
    s3Server.faults.denyDelete = true;
    await expect(backupScheduler.testConnection()).rejects.toThrow(/rejected delete/i);
    const probe = s3Server.requests.at(-1)!.url;
    s3Server.faults.denyDelete = false;
    s3Server.faults.deleteDelayMs = 450;
    const latest = await backupScheduler.backupApp("notes", "scheduled");
    expect(store.listRecoveryPoints()).toEqual([latest]);
    expect(s3Server.objects.size).toBe(1);
    s3Server.faults.deleteDelayMs = 0;
    await backupScheduler.backupApp("notes", "scheduled");
    expect(s3Server.requests.filter((r) => r.method === "DELETE" && r.url === probe)).toHaveLength(2);
  });

  it("prunes expired backups on consecutive runs despite a stalled probe and a stalled backup", async () => {
    const { backupScheduler, store, s3Server } = await setupBackups(800);
    const stuck = await backupScheduler.backupApp("notes", "manual");
    await backupScheduler.backupApp("notes", "manual");
    s3Server.faults.denyDelete = true;
    await expect(backupScheduler.testConnection()).rejects.toThrow(/rejected delete/i);
    const probe = s3Server.requests.at(-1)!.url;
    s3Server.faults.denyDelete = false;
    s3Server.pending.set(probe, new Promise<void>(() => {}));
    s3Server.pending.set(`/test-bucket/${stuck.objectKey}`, new Promise<void>(() => {}));
    store.updateBackupStorageSettings({ retentionCount: 1 });
    for (let run = 0; run < 2; run++) {
      const latest = await backupScheduler.backupApp("notes", "scheduled");
      expect(store.listRecoveryPoints()).toEqual([latest, stuck]);
      expect(s3Server.objects.size).toBe(3);
    }
    s3Server.pending.clear();
    const latest = await backupScheduler.backupApp("notes", "scheduled");
    expect(store.listRecoveryPoints()).toEqual([latest]);
    expect(s3Server.objects.size).toBe(1);
  });

  it("bounds stalled retention deletes as a group and rotates past them next time", async () => {
    const { backupScheduler, store, s3Server } = await setupBackups(400);
    store.updateBackupStorageSettings({ retentionCount: 7 });
    for (let i = 0; i < 7; i++) {
      const point = await backupScheduler.backupApp("notes", "manual");
      s3Server.pending.set(`/test-bucket/${point.objectKey}`, new Promise<void>(() => {}));
    }
    store.updateBackupStorageSettings({ retentionCount: 1 });
    await backupScheduler.backupApp("notes", "scheduled");
    const attempted = s3Server.requests.filter((r) => r.method === "DELETE").map((r) => r.url);
    expect(attempted.length).toBeGreaterThan(0);
    expect(attempted.length).toBeLessThan(7);
    expect(store.listRecoveryPoints()).toHaveLength(8);
    const before = s3Server.requests.length;
    await backupScheduler.backupApp("notes", "scheduled");
    const next = s3Server.requests.slice(before).find((r) => r.method === "DELETE")!;
    expect(attempted).not.toContain(next.url);
    s3Server.pending.clear();
    const latest = await backupScheduler.backupApp("notes", "scheduled");
    expect(store.listRecoveryPoints()).toEqual([latest]);
    expect(s3Server.objects.size).toBe(1);
  });

  it("retains the local record when deletion is denied and retries after a verified upload", async () => {
    const { backupScheduler, s3Server, store } = await setupBackups();
    store.updateBackupStorageSettings({ retentionCount: 1 });
    const first = await backupScheduler.backupApp("notes", "manual");
    s3Server.faults.denyDelete = true;
    await backupScheduler.backupApp("notes", "scheduled");
    await expect(backupScheduler.deleteRecoveryPoint("notes", first.id)).rejects.toThrow(/403/);
    expect(store.getRecoveryPoint(first.id)).toEqual(first);
    s3Server.faults.denyDelete = false;
    const newest = await backupScheduler.backupApp("notes", "manual");
    expect(store.listRecoveryPoints()).toEqual([newest]);
    expect(s3Server.objects.size).toBe(1);
  });

  it("rechecks only the owner's chosen app, persists failures and allows retry without restore", async () => {
    const { app, sessions, backupScheduler, s3Server, store, restoredTransfers, tmp } = await setupBackups();
    const rp = await backupScheduler.backupApp("notes", "manual");
    store.upsertApp({ ...store.getApp("notes")!, slug: "other" });
    const headers = {
      cookie: `vpsagent_session=${sessions.createSessionToken()}`,
      "content-type": "application/json",
      host: "vps.example.com",
      origin: "https://vps.example.com",
      "x-forwarded-proto": "https",
    };
    const verify = (slug: string, overrides = {}) => app.request(
      `https://vps.example.com/api/apps/${slug}/recovery-points/${rp.id}/verify`,
      { method: "POST", headers: { ...headers, ...overrides }, body: "{}" },
    );
    const before = s3Server.requests.length;
    expect((await verify("notes", { cookie: "" })).status).toBe(401);
    expect((await verify("notes", { origin: "https://other.example.com" })).status).toBe(403);
    expect((await verify("other")).status).toBe(404);
    expect(s3Server.requests).toHaveLength(before);

    const key = `/test-bucket/${rp.objectKey}`;
    const saved = s3Server.objects.get(key)!;
    s3Server.objects.set(key, saved.subarray(0, -2));
    expect(await (await verify("notes")).json()).toMatchObject({
      verified: false, recoveryPoint: { checkResult: "failed" },
    });
    expect(store.getRecoveryPoint(rp.id)?.checkResult).toBe("failed");
    s3Server.objects.set(key, saved);
    expect(await (await verify("notes")).json()).toMatchObject({
      verified: true, recoveryPoint: { checkResult: "verified" },
    });
    expect(store.getRecoveryPoint(rp.id)?.checkResult).toBe("verified");
    expect(s3Server.requests.slice(before).map((r) => r.method)).toEqual(["GET", "GET"]);
    expect(restoredTransfers).toEqual([]);
    expect(fs.readdirSync(tmp).filter((f) => f.startsWith(".restore-"))).toEqual([]);
  });

  it("checks legacy points against their recorded size and checksum even with valid encryption", async () => {
    const { backupScheduler, store, s3Server, archiveContent } = await setupBackups();
    const { encryptionKey } = store.getBackupStorageSecrets();
    for (const wrong of ["size", "hash"]) {
      const legacy = store.createRecoveryPoint({
        slug: "notes", objectKey: `legacy-${wrong}.vpb`, trigger: "manual", includesPostgres: false,
        sizeBytes: archiveContent.length + (wrong === "size" ? 1 : 0),
        plaintextSha256: wrong === "hash" ? "0".repeat(64) : crypto.createHash("sha256").update(archiveContent).digest("hex"),
      });
      expect(legacy).toMatchObject({ checkedAt: null, checkResult: null });
      s3Server.objects.set(`/test-bucket/${legacy.objectKey}`, encryptBackupBlob(
        archiveContent, encryptionKey!, `vpsagent-recovery-v1:notes:${legacy.id}`,
      ));
      await expect(backupScheduler.restoreRecoveryPoint("notes", legacy.id)).rejects.toThrow(/mismatch/);
      expect(store.getRecoveryPoint(legacy.id)).toMatchObject({ checkResult: "failed", destinationId: null });
      const checking = backupScheduler.verifyRecoveryPoint("notes", legacy.id);
      await expect(backupScheduler.deleteRecoveryPoint("notes", legacy.id)).rejects.toThrow(/already running/);
      expect((await checking).checkResult).toBe("failed");
    }
  });

  it("runs daily scheduled backups, encrypts before upload, prunes retention, and performs owner-only one-click restore", async () => {
    const {
      app, sessions, backupScheduler, healthAlerter, store, s3Server,
      bridge, tmp, archiveContent, restoredTransfers,
    } = await setupBackups();
    let currentNow = new Date("2026-06-01T02:30:00.000Z");
    (backupScheduler as unknown as { nowFn: () => Date }).nowFn = () => currentNow;

    await backupScheduler.testConnection();
    expect(s3Server.requests.some((r) => r.method === "PUT" && r.auth?.startsWith("AWS4-HMAC-SHA256"))).toBe(true);
    expect(s3Server.requests.some((r) => r.method === "DELETE")).toBe(true);

    // Before 03:00 UTC, tick() does nothing
    expect(await backupScheduler.tick()).toBeNull();

    // At 03:05 UTC, tick() runs daily backup
    currentNow = new Date("2026-06-01T03:05:00.000Z");
    const scheduledRun = await backupScheduler.tick();
    expect(scheduledRun?.status).toBe("succeeded");
    expect(scheduledRun?.appsSucceeded).toBe(1);

    // Same day at 04:00 UTC, tick() does NOT double-run
    currentNow = new Date("2026-06-01T04:00:00.000Z");
    expect(await backupScheduler.tick()).toBeNull();

    // Verify encrypted object in S3 never contains plaintext
    expect(s3Server.objects.size).toBe(1);
    const [storedBlob] = Array.from(s3Server.objects.values());
    expect(storedBlob!.includes(archiveContent)).toBe(false);

    // Create 2 more manual recovery points -> retentionCount=2 prunes the oldest from S3 & DB!
    currentNow = new Date("2026-06-01T04:01:00.000Z");
    await backupScheduler.backupApp("notes", "manual");
    currentNow = new Date("2026-06-01T04:02:00.000Z");
    const newest = await backupScheduler.backupApp("notes", "manual");

    const points = store.listRecoveryPoints({ slug: "notes" });
    expect(points).toHaveLength(2);
    expect(s3Server.objects.size).toBe(2);
    expect(points[0]!.includesPostgres).toBe(true);

    // Owner-only REST restore endpoint works and cleans up transfer file
    const cookie = `vpsagent_session=${sessions.createSessionToken()}`;
    const restoreRes = await app.request(
      `https://vps.example.com/api/apps/notes/recovery-points/${newest.id}/restore`,
      {
        method: "POST",
        headers: {
          cookie,
          "content-type": "application/json",
          host: "vps.example.com",
          origin: "https://vps.example.com",
          "x-forwarded-proto": "https",
        },
        body: "{}",
      },
    );
    expect(restoreRes.status).toBe(200);
    expect(restoredTransfers).toHaveLength(1);
    expect(restoredTransfers[0]!.bytesSeen.equals(archiveContent)).toBe(true);
    // Transfer file MUST be cleaned up after restore
    const leftovers = fs.readdirSync(tmp).filter((f) => f.startsWith(".restore-"));
    expect(leftovers).toHaveLength(0);

    // Tampering with S3 object blocks restore BEFORE calling bridge
    const keyPath = `/test-bucket/${newest.objectKey}`;
    const rawStored = s3Server.objects.get(keyPath)!;
    const corrupted = Buffer.from(rawStored);
    corrupted[corrupted.length - 1]! ^= 0xaa;
    s3Server.objects.set(keyPath, corrupted);
    await expect(
      backupScheduler.restoreRecoveryPoint("notes", newest.id),
    ).rejects.toThrow(/decrypt/i);
    expect(backupScheduler.listAppRecoveryPoints("notes").find((p) => p.id === newest.id)?.checkResult).toBe("failed");
    expect(restoredTransfers).toHaveLength(1);

    // REST settings endpoint enforces HTTPS + same-origin CSRF and blocks private endpoints
    const badOriginRes = await app.request(
      "https://vps.example.com/api/system/backups/settings",
      {
        method: "PUT",
        headers: {
          cookie,
          "content-type": "application/json",
          host: "vps.example.com",
          origin: "https://evil.example.com",
          "x-forwarded-proto": "https",
        },
        body: JSON.stringify({ bucket: "my-bucket" }),
      },
    );
    expect(badOriginRes.status).toBe(403);

    const insecureSettingsRes = await app.request(
      "http://vps.example.com/api/system/backups/settings",
      {
        method: "PUT",
        headers: {
          cookie,
          "content-type": "application/json",
          host: "vps.example.com",
          origin: "http://vps.example.com",
        },
        body: JSON.stringify({ bucket: "my-bucket" }),
      },
    );
    expect(insecureSettingsRes.status).toBe(403);

    const insecureTestRes = await app.request(
      "http://vps.example.com/api/system/backups/test",
      {
        method: "POST",
        headers: {
          cookie,
          "content-type": "application/json",
          host: "vps.example.com",
          origin: "http://vps.example.com",
        },
        body: "{}",
      },
    );
    expect(insecureTestRes.status).toBe(403);

    const badRes = await app.request(
      "https://vps.example.com/api/system/backups/settings",
      {
        method: "PUT",
        headers: {
          cookie,
          "content-type": "application/json",
          host: "vps.example.com",
          origin: "https://vps.example.com",
          "x-forwarded-proto": "https",
        },
        body: JSON.stringify({ endpoint: "http://127.0.0.1:9000" }),
      },
    );
    expect(badRes.status).toBe(400);

    // Failed restore re-enables crash alerts when the app was running prior to restore
    const goodRp = await backupScheduler.backupApp("notes", "manual");
    const clearSpy = vi.spyOn(healthAlerter, "clearIntentionalStop");
    const restoreBridge = bridge as unknown as {
      restoreRecoveryPoint: (input: { slug: string; transfer: string; sha256: string }) => Promise<{ restored: true }>;
    };
    const origRestore = restoreBridge.restoreRecoveryPoint;
    restoreBridge.restoreRecoveryPoint = async () => {
      throw new Error("Simulated restore startup failure");
    };
    try {
      await expect(
        backupScheduler.restoreRecoveryPoint("notes", goodRp.id),
      ).rejects.toThrow(/Simulated restore startup failure/);
      expect(store.getRecoveryPoint(goodRp.id)?.checkResult).toBe("verified");
      expect(clearSpy).toHaveBeenCalledWith("notes");
    } finally {
      restoreBridge.restoreRecoveryPoint = origRestore;
    }

    // Restores are strictly owner-only (never exposed as an MCP tool)
    expect(MCP_TOOLS.some((t) => /restore/i.test(t.name))).toBe(false);
  });
});
