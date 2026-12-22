/** Reads a body. Null when it is larger than `maxBytes` or `signal` stopped it. */
export async function readBoundedBody(
  req: Pick<Request, "headers" | "body">,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Buffer | null> {
  const rawLength = req.headers.get("content-length");
  if (rawLength !== null) {
    const parsedLength = Number.parseInt(rawLength, 10);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      return null;
    }
  }
  if (!req.body) {
    return Buffer.alloc(0);
  }
  const reader = req.body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  // Ends a waiting read() and drops the connection of a sender that stalls.
  const stop = () => void reader.cancel(signal?.reason).catch(() => {});
  if (signal?.aborted) stop();
  signal?.addEventListener("abort", stop, { once: true });
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(Buffer.from(value));
      }
    }
    return signal?.aborted ? null : Buffer.concat(chunks, totalBytes);
  } finally {
    signal?.removeEventListener("abort", stop);
    reader.releaseLock();
  }
}
