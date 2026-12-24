import type http from "node:http";
import { z } from "zod";
import { redactSecrets, validateAppSlug } from "./safety.js";
import { RuntimeBridgeError } from "./runtime-bridge.js";

/**
 * Backups of any size: limits, the shapes that the dashboard, the Control API and the Runtime
 * Bridge share, and the client for the bridge's streams.
 */

/** Files plus database of one app, before compression. The bridge has the same limit. */
export const MAX_BIG_BACKUP_BYTES = 50 * 1024 ** 3;

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const shortText = z.string().transform((text) => redactSecrets(text).slice(0, 300));

/** Saved with a recovery point in the current format; older recovery points have none. */
export const RecoveryPointDetailsSchema = z.object({
  format: z.literal(3),
  /** What a restore writes to the disk. */
  unpackedBytes: count,
  entries: count,
  databaseBytes: count,
  folders: z.array(z.enum(["data", "workspace"])).max(2),
  /** Files that never stopped changing while they were read. */
  changed: count.default(0),
  changedNames: z.array(z.string().max(300)).max(20).default([]),
  /** Secret files such as `.env`, which a backup never contains. */
  leftOut: count.default(0),
  /** SQLite databases that kept changing while copied and could not be snapshotted cleanly. */
  unsettledDatabases: z.array(z.string().max(300)).max(20).default([]),
});
export type RecoveryPointDetails = z.infer<typeof RecoveryPointDetailsSchema>;

const FolderSizeSchema = z.object({ bytes: count, files: count, complete: z.boolean() });
export const BigBackupSizeSchema = z.object({
  folders: z.object({ data: FolderSizeSchema.optional(), workspace: FolderSizeSchema.optional() }),
  leftOut: count,
  hasDatabase: z.boolean(),
  databaseBytes: count.nullable(),
  freeBytes: count,
});
export type BigBackupSize = z.infer<typeof BigBackupSizeSchema>;

export const BackupJobSchema = z.object({
  id: z.string().max(64),
  kind: z.enum(["backup", "check", "restore"]),
  slug: z.string().max(64),
  trigger: z.enum(["scheduled", "manual"]),
  status: z.enum(["running", "succeeded", "failed", "cancelled"]),
  phase: z.enum(["starting", "database", "uploading", "checking", "cleaning", "downloading", "swapping", "finished"]),
  /** Counts for the current phase; a total is null while nobody can know it. */
  doneBytes: count,
  totalBytes: count.nullable(),
  startedAt: z.string().max(40),
  finishedAt: z.string().max(40).nullable(),
  pointId: z.string().max(64).nullable(),
  canCancel: z.boolean(),
  message: z.string().max(400).nullable(),
});
export type BackupJob = z.infer<typeof BackupJobSchema>;

const FinishedBackupSchema = z.object({
  files: count,
  entries: count,
  bytes: count,
  archiveBytes: count,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  folders: z.array(z.enum(["data", "workspace"])).max(2),
  databaseBytes: count.optional(),
  leftOut: count,
  changed: count,
  changedNames: z.array(z.string()).max(1000).default([]),
  unsettledDatabases: z.array(z.string().max(300)).max(20).default([]),
  unsettledDatabaseCount: count.default(0),
});
export type FinishedBackup = z.infer<typeof FinishedBackupSchema>;

/** In this order: data and progress, `snapshot` once the database is copied, `finished` at the end. */
export type BackupStreamPart =
  | { kind: "data"; data: Buffer }
  | { kind: "progress"; phase: string | null; bytes: number }
  | { kind: "snapshot" }
  | { kind: "finished"; result: FinishedBackup };

export interface RestoreDetails {
  slug: string;
  transfer: string;
  folders: Array<"data" | "workspace">;
  sha256: string;
  length: number;
  unpackedBytes: number;
  entries: number;
  databaseBytes: number;
}

export interface RestoreOutcome {
  state: "unknown" | "ready" | "running" | "done" | "failed";
  error: string | null;
}

/** An S3 multipart upload in flight, stored in SQLite so a crash or restart still aborts or deletes it. */
export interface PendingMultipartUpload {
  uploadId: string;
  destinationId: string;
  objectKey: string;
  slug: string;
  createdAt: string;
  completedAt?: string | null | undefined;
}

/** Present on a client; whether the bridge itself can do it is in its `health()`. */
export interface BigBackupBridge {
  measure(slug: string, options?: { seconds?: number }): Promise<BigBackupSize>;
  /** Resolves when the app was checked and reading starts. Aborting ends the work on the host too. */
  openBackup(
    slug: string,
    options: { workspace: boolean; signal?: AbortSignal | undefined },
  ): Promise<AsyncIterable<BackupStreamPart>>;
  /** Refuses with the reason (disk space, folders) before anything is downloaded. */
  checkRestore(details: RestoreDetails): Promise<{ neededBytes: number }>;
  /** Unpacks and checks an archive next to the live data, which stays untouched. */
  prepareRestore(
    details: RestoreDetails,
    archive: AsyncIterable<Uint8Array>,
    options?: { signal?: AbortSignal | undefined },
  ): Promise<void>;
  /** Swaps a prepared restore in, or puts everything back and says why. Cannot be cancelled. */
  applyRestore(slug: string, transfer: string): Promise<void>;
  restoreOutcome(transfer: string): Promise<RestoreOutcome>;
  discardRestore(slug: string, transfer: string): Promise<void>;
}

export type OpenBridgeRequest = (
  routePath: string,
  headers: Record<string, string>,
) => http.ClientRequest;

const FRAME_HEADER_BYTES = 5;
const MAX_CONTROL_BYTES = 256 * 1024;
const MAX_DATA_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_ANSWER_BYTES = 256 * 1024;

export interface BigBackupTimeouts {
  /** Checks before the first byte, including the wait for a rebuild that is going on. */
  start: number;
  /** The bridge sends a sign of life every few seconds. */
  silence: number;
  /** After the last byte of an upload everything is written to the disk for certain. */
  finish: number;
  /** One write; the disk may be busy with other apps. */
  write: number;
  poll: number;
  /** A swap with a big database, when the connection was lost. */
  outcome: number;
}

const TIMEOUTS: BigBackupTimeouts = {
  start: 11 * 60_000,
  silence: 3 * 60_000,
  finish: 60 * 60_000,
  write: 15 * 60_000,
  poll: 5_000,
  outcome: 8 * 60 * 60_000,
};

const cancelled = () => new RuntimeBridgeError(499, "Cancelled.");
const lost = (error: unknown) =>
  new RuntimeBridgeError(503, `The connection to the Runtime Bridge was lost: ${error instanceof Error ? error.message : "closed"}`);

async function within<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new RuntimeBridgeError(504, message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Splits the bridge's answer into frames. A cut-off answer is always an error, never an end. */
export async function* readBackupFrames(
  source: AsyncIterable<Buffer>,
): AsyncGenerator<{ kind: string; body: Buffer }> {
  let rest: Buffer = Buffer.alloc(0);
  let kind = "";
  let left = 0;
  let pieces: Buffer[] = [];
  let isDone = false;
  for await (const chunk of source) {
    rest = rest.length ? Buffer.concat([rest, chunk]) : chunk;
    for (;;) {
      if (!kind) {
        if (rest.length < FRAME_HEADER_BYTES) break;
        if (isDone) throw new RuntimeBridgeError(502, "The Runtime Bridge sent more than expected.");
        kind = String.fromCharCode(rest[0]!);
        left = rest.readUInt32BE(1);
        rest = rest.subarray(FRAME_HEADER_BYTES);
        if (!"DPSZE".includes(kind) || left > (kind === "D" ? MAX_DATA_FRAME_BYTES : MAX_CONTROL_BYTES)) {
          throw new RuntimeBridgeError(502, "The Runtime Bridge gave an unexpected answer.");
        }
      }
      const piece = rest.subarray(0, left);
      rest = rest.subarray(piece.length);
      left -= piece.length;
      // Data goes on at once; it does not matter where one frame ends.
      if (kind === "D") {
        if (piece.length) yield { kind, body: piece };
      } else if (piece.length) {
        pieces.push(piece);
      }
      if (left) break;
      if (kind !== "D") {
        yield { kind, body: Buffer.concat(pieces) };
        isDone = kind === "Z" || kind === "E";
        pieces = [];
      }
      kind = "";
    }
  }
  if (!isDone || rest.length || kind) {
    throw new RuntimeBridgeError(502, "The Runtime Bridge stopped before the end.");
  }
}

function parseFrame(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString("utf8") || "{}");
  } catch {
    throw new RuntimeBridgeError(502, "The Runtime Bridge gave an unexpected answer.");
  }
}

function frameError(body: Buffer): RuntimeBridgeError {
  const failure = z
    .object({ status: z.number().int().min(400).max(599), error: shortText })
    .safeParse(parseFrame(body));
  return failure.success
    ? new RuntimeBridgeError(failure.data.status, failure.data.error)
    : new RuntimeBridgeError(502, "The Runtime Bridge failed.");
}

export class HttpBigBackupBridge implements BigBackupBridge {
  private readonly timeouts: BigBackupTimeouts;

  constructor(
    private readonly open: OpenBridgeRequest,
    timeouts: Partial<BigBackupTimeouts> = {},
  ) {
    this.timeouts = { ...TIMEOUTS, ...timeouts };
  }

  async measure(slug: string, options?: { seconds?: number }): Promise<BigBackupSize> {
    const seconds = options?.seconds ?? 20;
    return BigBackupSizeSchema.parse(
      await this.call("/v1/apps/backup-size", { slug: validateAppSlug(slug), seconds }, (seconds + 90) * 1000),
    );
  }

  async openBackup(
    slug: string,
    options: { workspace: boolean; signal?: AbortSignal | undefined },
  ): Promise<AsyncIterable<BackupStreamPart>> {
    const { signal } = options;
    const answer = await this.stream(
      "/v1/apps/backup-stream",
      { slug: validateAppSlug(slug), workspace: options.workspace },
      signal,
    );
    async function* parts(): AsyncGenerator<BackupStreamPart> {
      for await (const { kind, body } of answer) {
        if (kind === "D") {
          yield { kind: "data", data: body };
        } else if (kind === "P") {
          const progress = parseFrame(body) as { phase?: unknown; bytes?: unknown };
          yield {
            kind: "progress",
            phase: typeof progress.phase === "string" ? progress.phase : null,
            bytes: Number.isSafeInteger(progress.bytes) ? Math.max(0, progress.bytes as number) : 0,
          };
        } else if (kind === "S") {
          yield { kind: "snapshot" };
        } else if (kind === "Z") {
          yield { kind: "finished", result: FinishedBackupSchema.parse(parseFrame(body)) };
        } else {
          throw frameError(body);
        }
      }
    }
    return parts();
  }

  async checkRestore(details: RestoreDetails): Promise<{ neededBytes: number }> {
    return z
      .object({ neededBytes: count })
      .parse(await this.call("/v1/apps/restore-check", { ...details }, 60_000));
  }

  async prepareRestore(
    details: RestoreDetails,
    archive: AsyncIterable<Uint8Array>,
    options?: { signal?: AbortSignal | undefined },
  ): Promise<void> {
    const signal = options?.signal;
    if (signal?.aborted) throw cancelled();
    const request = this.open("/v1/apps/restore-stream", {
      "content-type": "application/gzip",
      "content-length": String(details.length),
      "x-vpsagent-restore": Buffer.from(JSON.stringify(details)).toString("base64"),
    });
    let answered: { status: number; body: unknown } | undefined;
    let failure: unknown;
    const answer = this.answer(request).then(
      (value) => { answered = value; },
      (error: unknown) => { failure = error; },
    );
    const onAbort = () => request.destroy(cancelled());
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      let sent = 0;
      for await (const chunk of archive) {
        if (signal?.aborted) throw cancelled();
        // The bridge found a problem and answered early, or it is gone.
        if (answered || failure) break;
        sent += chunk.byteLength;
        if (!request.write(chunk)) {
          await within(
            Promise.race([new Promise<void>((resolve) => { request.once("drain", resolve); }), answer]),
            this.timeouts.write, "The Runtime Bridge stopped reading the recovery point.",
          );
        }
      }
      if (!answered && !failure) {
        if (sent !== details.length) throw new RuntimeBridgeError(502, "The recovery point has an unexpected size.");
        request.end();
        await within(answer, this.timeouts.finish, "The Runtime Bridge did not finish unpacking the recovery point.");
      }
      if (signal?.aborted) throw cancelled();
      if (!answered) {
        // It may have hung up before its reason could be read.
        const known = await this.restoreOutcome(details.transfer).catch(() => null);
        if (known?.state === "ready") return;
        throw known?.error ? new RuntimeBridgeError(502, known.error) : lost(failure);
      }
      if (answered.status !== 200) {
        const { error } = z.object({ error: shortText.optional() }).catch({}).parse(answered.body);
        throw new RuntimeBridgeError(answered.status, error ?? "The Runtime Bridge could not prepare the restore.");
      }
      z.object({ ready: z.literal(true) }).parse(answered.body);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      request.destroy();
      await answer;
    }
  }

  async applyRestore(slug: string, transfer: string): Promise<void> {
    try {
      for await (const { kind, body } of await this.stream(
        "/v1/apps/restore-apply", { slug: validateAppSlug(slug), transfer },
      )) {
        if (kind === "Z") return;
        if (kind === "E") throw new KnownOutcome(frameError(body));
      }
    } catch (error) {
      if (error instanceof KnownOutcome) throw error.reason;
      if (error instanceof RuntimeBridgeError && error.statusCode < 500) throw error;
      // The bridge goes on without us, so only it knows how this ended.
      await this.waitForOutcome(transfer, error);
    }
  }

  private async waitForOutcome(transfer: string, error: unknown): Promise<void> {
    const until = Date.now() + this.timeouts.outcome;
    let unknown = 0;
    while (Date.now() < until) {
      const outcome = await this.restoreOutcome(transfer).catch(() => null);
      if (outcome?.state === "done") return;
      if (outcome?.state === "failed") throw new RuntimeBridgeError(502, outcome.error ?? "The restore failed.");
      if (outcome?.state === "ready") throw error;
      // A bridge that was just restarted needs a moment to look at what it finds.
      if (outcome?.state === "unknown" && ++unknown >= 3) break;
      await new Promise((resolve) => setTimeout(resolve, this.timeouts.poll));
    }
    throw new RuntimeBridgeError(
      504,
      "The connection to the Runtime Bridge was lost during the restore, and it no longer knows how it ended. Open the app and check its data.",
    );
  }

  async restoreOutcome(transfer: string): Promise<RestoreOutcome> {
    return z
      .object({
        state: z.enum(["unknown", "ready", "running", "done", "failed"]),
        error: shortText.nullable().default(null),
      })
      .parse(await this.call("/v1/apps/restore-outcome", { transfer }, 30_000));
  }

  async discardRestore(slug: string, transfer: string): Promise<void> {
    await this.call("/v1/apps/restore-discard", { slug: validateAppSlug(slug), transfer }, 30_000);
  }

  private async call(route: string, body: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const request = this.send(route, body);
    try {
      const answer = await within(this.answer(request), timeoutMs, "The Runtime Bridge did not answer in time.");
      if (answer.status === 200) return answer.body;
      const { error } = z.object({ error: shortText.optional() }).catch({}).parse(answer.body);
      throw new RuntimeBridgeError(answer.status, error ?? `Runtime bridge failed with HTTP ${answer.status}.`);
    } finally {
      request.destroy();
    }
  }

  private send(route: string, body: Record<string, unknown>): http.ClientRequest {
    const payload = JSON.stringify(body);
    const request = this.open(route, {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(payload)),
    });
    request.end(payload);
    return request;
  }

  private answer(request: http.ClientRequest): Promise<{ status: number; body: unknown }> {
    return this.response(request).then(async (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        for await (const chunk of response as AsyncIterable<Buffer>) {
          size += chunk.length;
          if (size > MAX_ANSWER_BYTES) throw new Error("answer too long");
          chunks.push(chunk);
        }
      } catch (error) {
        throw lost(error);
      }
      try {
        return { status: response.statusCode ?? 502, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
      } catch {
        return { status: 502, body: { error: "The Runtime Bridge gave an unexpected answer." } };
      }
    });
  }

  private response(request: http.ClientRequest): Promise<http.IncomingMessage> {
    return new Promise((resolve, reject) => {
      request.on("response", resolve);
      request.on("error", (error) => reject(error instanceof RuntimeBridgeError ? error : lost(error)));
      request.on("close", () => reject(lost(new Error("closed"))));
    });
  }

  /** Frames of a long answer. Leaving the loop, an abort or silence closes the connection. */
  private async stream(
    route: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<AsyncGenerator<{ kind: string; body: Buffer }>> {
    if (signal?.aborted) throw cancelled();
    const request = this.send(route, body);
    const onAbort = () => request.destroy(cancelled());
    signal?.addEventListener("abort", onAbort, { once: true });
    const close = () => {
      signal?.removeEventListener("abort", onAbort);
      request.destroy();
    };
    try {
      const response = await within(this.response(request), this.timeouts.start, "The Runtime Bridge did not start in time.");
      if (response.statusCode !== 200) {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of response as AsyncIterable<Buffer>) {
          if ((size += chunk.length) > MAX_ANSWER_BYTES) break;
          chunks.push(chunk);
        }
        let message = `Runtime bridge failed with HTTP ${response.statusCode}.`;
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { error?: unknown };
          if (typeof parsed.error === "string" && parsed.error) message = parsed.error.slice(0, 300);
        } catch {
          // Keep the general message.
        }
        throw new RuntimeBridgeError(response.statusCode ?? 502, message);
      }
      return this.frames(response, close, signal);
    } catch (error) {
      close();
      throw signal?.aborted ? cancelled() : error;
    }
  }

  private async *frames(
    response: http.IncomingMessage,
    close: () => void,
    signal: AbortSignal | undefined,
  ): AsyncGenerator<{ kind: string; body: Buffer }> {
    const { silence } = this.timeouts;
    async function* chunks(): AsyncGenerator<Buffer> {
      const source = (response as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
      for (;;) {
        const next = await within(source.next(), silence, "The Runtime Bridge went silent.");
        if (next.done) return;
        yield next.value;
      }
    }
    try {
      yield* readBackupFrames(chunks());
    } catch (error) {
      if (signal?.aborted) throw cancelled();
      throw error instanceof RuntimeBridgeError || error instanceof z.ZodError ? error : lost(error);
    } finally {
      close();
    }
  }
}

class KnownOutcome extends Error {
  constructor(readonly reason: RuntimeBridgeError) {
    super(reason.message);
  }
}
