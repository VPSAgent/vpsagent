/** Reads a request or response body, giving up as soon as it is larger than `maxBytes`. */
export async function readBoundedBody(
  req: Pick<Request, "headers" | "body">,
  maxBytes: number,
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
    return Buffer.concat(chunks, totalBytes);
  } finally {
    reader.releaseLock();
  }
}
