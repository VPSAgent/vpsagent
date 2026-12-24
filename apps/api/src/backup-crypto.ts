import crypto from "node:crypto";
import { MAX_BIG_BACKUP_BYTES } from "@vpsagent/shared";
import { BackupIntegrityError, verifyBackupStream } from "./s3-client.js";

/**
 * Version 3 chunked authenticated encryption (`VPB3`) for streaming backups of any size.
 *
 * Wire format:
 *   Header (20 bytes):
 *     [0..4)   ASCII magic "VPB3"
 *     [4..8)   uint32 BE chunkSize (4 KiB .. 16 MiB, default 1 MiB)
 *     [8..20)  12-byte random baseNonce
 *   Sequence of chunk frames (index i = 0, 1, 2, ...):
 *     [0..4)   uint32 BE plaintextLen (0 <= len <= chunkSize; > 0 for non-final chunks)
 *     [4..5)   uint8 flags (0x00 = more chunks follow, 0x01 = final chunk)
 *     [5..5+len)         AES-256-GCM ciphertext
 *     [5+len..21+len)    16-byte GCM authentication tag
 *
 * Per-chunk IV:  baseNonce XOR (0x00000000 || uint64_be(i))
 * Per-chunk AAD: header (20B) || uint64_be(i) (8B) || flags (1B) || utf8(aad)
 *
 * Detects removed, reordered, duplicated, truncated, appended, or swapped chunks
 * across apps or recovery points using only Node's built-in `node:crypto`.
 */

export const VPB2_MAGIC = Buffer.from("VPB2", "ascii");
export const VPB3_MAGIC = Buffer.from("VPB3", "ascii");
export const VPB3_HEADER_BYTES = 20;
export const VPB3_CHUNK_HEADER_BYTES = 5;
export const VPB3_AUTH_TAG_BYTES = 16;
export const VPB3_MIN_CHUNK_BYTES = 4 * 1024;
export const VPB3_MAX_CHUNK_BYTES = 16 * 1024 * 1024;
export const DEFAULT_VPB3_CHUNK_BYTES = 1024 * 1024; // 1 MiB

const FLAG_MORE = 0x00;
const FLAG_FINAL = 0x01;

export function buildVpb2Aad(slug: string, id: string): string {
  return `vpsagent-recovery-v1:${slug}:${id}`;
}

export function buildVpb3Aad(slug: string, id: string): string {
  return `vpsagent-recovery-v3:${slug}:${id}`;
}

function assertKey(key: Buffer): void {
  if (key.length !== 32) {
    throw new Error("Backup encryption key must be 32 bytes.");
  }
}

function deriveChunkIv(baseNonce: Buffer, chunkIndex: bigint): Buffer {
  const iv = Buffer.from(baseNonce);
  const counter = Buffer.allocUnsafe(8);
  counter.writeBigUInt64BE(chunkIndex, 0);
  for (let i = 0; i < 8; i++) {
    iv[4 + i] = iv[4 + i]! ^ counter[i]!;
  }
  return iv;
}

function buildChunkAad(
  header: Buffer,
  chunkIndex: bigint,
  flags: number,
  aadBuf: Buffer,
): Buffer {
  const out = Buffer.allocUnsafe(header.length + 8 + 1 + aadBuf.length);
  header.copy(out, 0);
  out.writeBigUInt64BE(chunkIndex, header.length);
  out[header.length + 8] = flags;
  aadBuf.copy(out, header.length + 9);
  return out;
}

export class Vpb3Encryptor {
  private readonly key: Buffer;
  private readonly aadBuf: Buffer;
  private readonly chunkSize: number;
  private readonly baseNonce: Buffer;
  private readonly header: Buffer;
  private readonly plainHash = crypto.createHash("sha256");
  private headerEmitted = false;
  private finished = false;
  private chunkIndex = 0n;
  private plaintextBytes = 0;
  private pending: Buffer[] = [];
  private pendingBytes = 0;

  constructor(
    key: Buffer,
    aad: string,
    chunkSize = DEFAULT_VPB3_CHUNK_BYTES,
  ) {
    assertKey(key);
    if (
      !Number.isInteger(chunkSize) ||
      chunkSize < VPB3_MIN_CHUNK_BYTES ||
      chunkSize > VPB3_MAX_CHUNK_BYTES
    ) {
      throw new Error("Invalid VPB3 chunk size.");
    }
    this.key = key;
    this.aadBuf = Buffer.from(aad, "utf8");
    this.chunkSize = chunkSize;
    this.baseNonce = crypto.randomBytes(12);
    this.header = Buffer.allocUnsafe(VPB3_HEADER_BYTES);
    VPB3_MAGIC.copy(this.header, 0);
    this.header.writeUInt32BE(chunkSize, 4);
    this.baseNonce.copy(this.header, 8);
  }

  private encryptChunk(plaintext: Buffer, isFinal: boolean): Buffer {
    const flags = isFinal ? FLAG_FINAL : FLAG_MORE;
    const iv = deriveChunkIv(this.baseNonce, this.chunkIndex);
    const cipher = crypto.createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(buildChunkAad(this.header, this.chunkIndex, flags, this.aadBuf));
    const encrypted = cipher.update(plaintext);
    const finalPart = cipher.final();
    const tag = cipher.getAuthTag();
    this.chunkIndex += 1n;

    const frame = Buffer.allocUnsafe(
      VPB3_CHUNK_HEADER_BYTES + encrypted.length + finalPart.length + VPB3_AUTH_TAG_BYTES,
    );
    frame.writeUInt32BE(plaintext.length, 0);
    frame[4] = flags;
    encrypted.copy(frame, VPB3_CHUNK_HEADER_BYTES);
    if (finalPart.length > 0) {
      finalPart.copy(frame, VPB3_CHUNK_HEADER_BYTES + encrypted.length);
    }
    tag.copy(frame, VPB3_CHUNK_HEADER_BYTES + encrypted.length + finalPart.length);
    return frame;
  }

  private flushPendingExact(out: Buffer[]): void {
    if (this.pendingBytes < this.chunkSize) return;
    let combined: Buffer =
      this.pending.length === 1 ? this.pending[0]! : Buffer.concat(this.pending, this.pendingBytes);
    let offset = 0;
    while (combined.length - offset >= this.chunkSize) {
      const slice = combined.subarray(offset, offset + this.chunkSize);
      out.push(this.encryptChunk(slice, false));
      offset += this.chunkSize;
    }
    const leftover = combined.subarray(offset);
    if (leftover.length > 0) {
      this.pending = [Buffer.from(leftover)];
      this.pendingBytes = leftover.length;
    } else {
      this.pending = [];
      this.pendingBytes = 0;
    }
  }

  push(data: Uint8Array): Buffer[] {
    if (this.finished) throw new Error("VPB3 encryptor already finished.");
    const out: Buffer[] = [];
    if (!this.headerEmitted) {
      out.push(this.header);
      this.headerEmitted = true;
    }
    if (data.byteLength === 0) return out;
    const buf = Buffer.isBuffer(data)
      ? data
      : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    this.plainHash.update(buf);
    this.plaintextBytes += buf.length;
    this.pending.push(buf);
    this.pendingBytes += buf.length;
    if (this.pendingBytes >= this.chunkSize) {
      this.flushPendingExact(out);
    }
    return out;
  }

  finish(): {
    chunks: Buffer[];
    plaintextBytes: number;
    plaintextSha256: string;
  } {
    if (this.finished) throw new Error("VPB3 encryptor already finished.");
    this.finished = true;
    const out: Buffer[] = [];
    if (!this.headerEmitted) {
      out.push(this.header);
      this.headerEmitted = true;
    }
    const tail =
      this.pendingBytes === 0
        ? Buffer.alloc(0)
        : this.pending.length === 1
          ? this.pending[0]!
          : Buffer.concat(this.pending, this.pendingBytes);
    this.pending = [];
    this.pendingBytes = 0;
    out.push(this.encryptChunk(tail, true));
    return {
      chunks: out,
      plaintextBytes: this.plaintextBytes,
      plaintextSha256: this.plainHash.digest("hex"),
    };
  }
}

/**
 * Streams a VPB3 ciphertext source into verified plaintext chunks.
 * Every chunk's GCM tag, sequence number, and final flag are verified before yielding.
 */
export async function* decryptVpb3Chunks(params: {
  source: AsyncIterable<Buffer | Uint8Array>;
  key: Buffer;
  aad: string;
  maxPlaintextBytes?: number | undefined;
  onStats?: ((stats: { plaintextBytes: number; plaintextSha256: string }) => void) | undefined;
}): AsyncGenerator<Buffer> {
  assertKey(params.key);
  const maxPlaintext = params.maxPlaintextBytes ?? MAX_BIG_BACKUP_BYTES * 2;
  const aadBuf = Buffer.from(params.aad, "utf8");
  const plainHash = crypto.createHash("sha256");

  const pending: Buffer[] = [];
  let pendingBytes = 0;
  let header: Buffer | null = null;
  let chunkSize = 0;
  let baseNonce: Buffer | null = null;
  let chunkIndex = 0n;
  let plaintextBytes = 0;
  let sawFinal = false;

  const ensureHeadBytes = (minBytes: number): Buffer => {
    const first = pending[0]!;
    if (first.length >= minBytes) return first;
    const flat = Buffer.concat(pending, pendingBytes);
    pending.length = 1;
    pending[0] = flat;
    return flat;
  };

  const takeBytes = (n: number): Buffer => {
    if (pending.length === 1) {
      const only = pending[0]!;
      if (only.length === n) {
        pending.length = 0;
        pendingBytes = 0;
        return only;
      }
      const head = only.subarray(0, n);
      pending[0] = only.subarray(n);
      pendingBytes -= n;
      return head;
    }
    const flat = Buffer.concat(pending, pendingBytes);
    if (flat.length === n) {
      pending.length = 0;
      pendingBytes = 0;
      return flat;
    }
    pending.length = 1;
    pending[0] = flat.subarray(n);
    pendingBytes = flat.length - n;
    return flat.subarray(0, n);
  };

  for await (const raw of params.source) {
    const piece = Buffer.isBuffer(raw)
      ? raw
      : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    if (piece.length === 0) continue;
    if (sawFinal) {
      throw new BackupIntegrityError("Encrypted backup has unexpected trailing data.");
    }
    pending.push(piece);
    pendingBytes += piece.length;

    if (!header) {
      if (pendingBytes < VPB3_HEADER_BYTES) continue;
      const hdr = takeBytes(VPB3_HEADER_BYTES);
      if (!hdr.subarray(0, 4).equals(VPB3_MAGIC)) {
        throw new BackupIntegrityError("Encrypted backup format is invalid or corrupted.");
      }
      chunkSize = hdr.readUInt32BE(4);
      if (chunkSize < VPB3_MIN_CHUNK_BYTES || chunkSize > VPB3_MAX_CHUNK_BYTES) {
        throw new BackupIntegrityError("Encrypted backup header has an invalid chunk size.");
      }
      header = Buffer.from(hdr);
      baseNonce = header.subarray(8, 20);
    }

    while (pendingBytes >= VPB3_CHUNK_HEADER_BYTES) {
      if (sawFinal) {
        throw new BackupIntegrityError("Encrypted backup has unexpected trailing data.");
      }
      const head = ensureHeadBytes(VPB3_CHUNK_HEADER_BYTES);
      const plaintextLen = head.readUInt32BE(0);
      const flags = head[4]!;
      if (flags !== FLAG_MORE && flags !== FLAG_FINAL) {
        throw new BackupIntegrityError("Encrypted backup chunk header is corrupted.");
      }
      if (plaintextLen > chunkSize || (flags === FLAG_MORE && plaintextLen === 0)) {
        throw new BackupIntegrityError("Encrypted backup chunk length is invalid.");
      }
      const frameLen = VPB3_CHUNK_HEADER_BYTES + plaintextLen + VPB3_AUTH_TAG_BYTES;
      if (pendingBytes < frameLen) break;

      const frame = takeBytes(frameLen);
      const ciphertext = frame.subarray(
        VPB3_CHUNK_HEADER_BYTES,
        VPB3_CHUNK_HEADER_BYTES + plaintextLen,
      );
      const tag = frame.subarray(VPB3_CHUNK_HEADER_BYTES + plaintextLen, frameLen);

      const iv = deriveChunkIv(baseNonce!, chunkIndex);
      const decipher = crypto.createDecipheriv("aes-256-gcm", params.key, iv);
      decipher.setAAD(buildChunkAad(header, chunkIndex, flags, aadBuf));
      decipher.setAuthTag(tag);

      let plain: Buffer;
      try {
        const part1 = decipher.update(ciphertext);
        const part2 = decipher.final();
        plain = part2.length > 0 ? Buffer.concat([part1, part2]) : part1;
      } catch {
        throw new BackupIntegrityError(
          "Could not decrypt backup. The encryption key may have changed or the file was tampered with.",
        );
      }

      chunkIndex += 1n;
      plaintextBytes += plain.length;
      if (plaintextBytes > maxPlaintext) {
        throw new BackupIntegrityError("Encrypted backup exceeds the maximum allowed size.");
      }
      if (plain.length > 0) {
        plainHash.update(plain);
        yield plain;
      }
      if (flags === FLAG_FINAL) {
        sawFinal = true;
        if (pendingBytes > 0) {
          throw new BackupIntegrityError("Encrypted backup has unexpected trailing data.");
        }
      }
    }
  }

  if (!header || !sawFinal || pendingBytes > 0) {
    throw new BackupIntegrityError("Encrypted backup is incomplete or truncated.");
  }

  params.onStats?.({
    plaintextBytes,
    plaintextSha256: plainHash.digest("hex"),
  });
}

/**
 * Verifies any recovery point stream (auto-detecting legacy VPB2 or chunked VPB3)
 * in constant memory with zero temp disk usage.
 */
export async function verifyAnyBackupStream(params: {
  source: NodeJS.ReadableStream;
  key: Buffer;
  slug: string;
  id: string;
  maxPlaintextBytes?: number | undefined;
  onProgress?: ((bytes: number) => void) | undefined;
}): Promise<{ format: 2 | 3; plaintextBytes: number; plaintextSha256: string }> {
  const iter = (params.source as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
  let prefix: Buffer = Buffer.alloc(0);
  while (prefix.length < 4) {
    const next = await iter.next();
    if (next.done) {
      throw new BackupIntegrityError("Encrypted backup format is invalid or corrupted.");
    }
    const piece = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
    prefix = prefix.length ? Buffer.concat([prefix, piece]) : piece;
  }

  const magic = prefix.subarray(0, 4);
  const replay = async function* (): AsyncGenerator<Buffer> {
    yield prefix;
    for (;;) {
      const next = await iter.next();
      if (next.done) return;
      yield Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
    }
  };

  if (magic.equals(VPB3_MAGIC)) {
    let stats: { plaintextBytes: number; plaintextSha256: string } | null = null;
    let seen = 0;
    for await (const chunk of decryptVpb3Chunks({
      source: replay(),
      key: params.key,
      aad: buildVpb3Aad(params.slug, params.id),
      maxPlaintextBytes: params.maxPlaintextBytes,
      onStats: (s) => {
        stats = s;
      },
    })) {
      seen += chunk.length;
      params.onProgress?.(seen);
    }
    if (!stats) {
      throw new BackupIntegrityError("Encrypted backup is incomplete or truncated.");
    }
    const finalStats = stats as { plaintextBytes: number; plaintextSha256: string };
    return { format: 3, ...finalStats };
  }

  if (magic.equals(VPB2_MAGIC)) {
    const { Readable } = await import("node:stream");
    const result = await verifyBackupStream({
      source: Readable.from(replay()),
      key: params.key,
      aad: buildVpb2Aad(params.slug, params.id),
    });
    params.onProgress?.(result.plaintextBytes);
    return { format: 2, ...result };
  }

  throw new BackupIntegrityError("Encrypted backup format is invalid or corrupted.");
}
