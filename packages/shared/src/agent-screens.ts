import type http from "node:http";
import type { Duplex } from "node:stream";
import { z } from "zod";
import { validateAppSlug } from "./safety.js";

/**
 * The private screens that agents open in a T3 Code app (templates/t3-code/screens.py).
 *
 * A screen is always named by its random id, never by its number: numbers are used again for the
 * next agent session, ids are not. So an old id can only lead to its own screen or to none.
 */
const AGENT_SCREEN_ID = /^[A-Za-z0-9_-]{22}$/;

export function validateAgentScreenId(value: unknown): string {
  if (typeof value !== "string" || !AGENT_SCREEN_ID.test(value)) {
    throw new Error("Invalid screen id.");
  }
  return value;
}

/** Comes out of the app's container, so agents can influence all of it. */
export const AgentScreenSchema = z.object({
  id: z.string().regex(AGENT_SCREEN_ID),
  screen: z.number().int().min(1).max(99),
  /** Unix time in seconds. */
  startedAt: z.number().int().nonnegative().max(32_503_680_000),
  /** Folder the agent works in. */
  folder: z.string().max(300),
  /** Title of the window in front. */
  window: z.string().max(200),
  /** The owner has mouse and keyboard at the moment. */
  controlled: z.boolean(),
});
export type AgentScreen = z.infer<typeof AgentScreenSchema>;

export const AgentScreensSchema = z.object({
  /** False for an app that was built before screens could be watched. */
  supported: z.boolean(),
  /** How many screens can be open at once. 0: turned off. */
  limit: z.number().int().min(0).max(99),
  screens: z.array(AgentScreenSchema).max(99),
});
export type AgentScreens = z.infer<typeof AgentScreensSchema>;

/** Owner-only. Never offer this to an AI pass. */
export interface AgentScreenBridge {
  list(slug: string): Promise<AgentScreens>;
  /**
   * A two-way connection to one screen, in messages of `encodeScreenMessage`. It has no idea of
   * "watch only": the caller must hold back mouse and keyboard messages.
   */
  open(slug: string, screenId: string, signal?: AbortSignal): Promise<Duplex>;
}

/** Kinds of messages on that connection. */
export const SCREEN_DATA = 0;
export const SCREEN_NOTE = 1;
export type ScreenMessageKind = typeof SCREEN_DATA | typeof SCREEN_NOTE;

const HEADER_BYTES = 5;
const MAX_MESSAGE_BYTES = 1024 * 1024;

export function encodeScreenMessage(kind: ScreenMessageKind, content: Buffer | string): Buffer {
  const body = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  const message = Buffer.allocUnsafe(HEADER_BYTES + body.length);
  message.writeUInt8(kind, 0);
  message.writeUInt32BE(body.length, 1);
  body.copy(message, HEADER_BYTES);
  return message;
}

/** Puts the messages together again from pieces of any size. */
export class ScreenMessageReader {
  private chunks: Buffer[] = [];
  private bytes = 0;
  private needed = HEADER_BYTES;

  /** Throws when the other side does not keep to the format. */
  push(chunk: Buffer): Array<{ kind: ScreenMessageKind; content: Buffer }> {
    this.chunks.push(chunk);
    this.bytes += chunk.length;
    if (this.bytes < this.needed) return [];
    const data = this.chunks.length === 1 ? chunk : Buffer.concat(this.chunks);
    const messages: Array<{ kind: ScreenMessageKind; content: Buffer }> = [];
    let at = 0;
    this.needed = HEADER_BYTES;
    while (data.length - at >= HEADER_BYTES) {
      const kind = data.readUInt8(at);
      const length = data.readUInt32BE(at + 1);
      if ((kind !== SCREEN_DATA && kind !== SCREEN_NOTE) || length > MAX_MESSAGE_BYTES) {
        throw new Error("Unexpected data from the agent screen.");
      }
      const end = at + HEADER_BYTES + length;
      if (end > data.length) {
        this.needed = HEADER_BYTES + length;
        break;
      }
      messages.push({ kind, content: data.subarray(at + HEADER_BYTES, end) });
      at = end;
    }
    const rest = data.subarray(at);
    this.chunks = rest.length > 0 ? [rest] : [];
    this.bytes = rest.length;
    return messages;
  }
}

const OPEN_TIMEOUT_MS = 20_000;
const MAX_ERROR_BYTES = 16 * 1024;

export class HttpAgentScreenBridge implements AgentScreenBridge {
  constructor(
    private readonly requestList: (slug: string) => Promise<unknown>,
    private readonly openRequest: (
      path: string,
      headers: Record<string, string>,
    ) => http.ClientRequest,
    private readonly createError: (status: number, message: string) => Error,
  ) {}

  async list(slug: string): Promise<AgentScreens> {
    const parsed = AgentScreensSchema.safeParse(await this.requestList(validateAppSlug(slug)));
    if (!parsed.success) {
      throw this.createError(502, "The app's answer about its agent screens could not be read.");
    }
    return parsed.data;
  }

  open(slug: string, screenId: string, signal?: AbortSignal): Promise<Duplex> {
    const body = JSON.stringify({
      slug: validateAppSlug(slug),
      screenId: validateAgentScreenId(screenId),
    });
    return new Promise((resolve, reject) => {
      const deadline = AbortSignal.timeout(OPEN_TIMEOUT_MS);
      const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
      const req = this.openRequest("/v1/apps/t3-screen-stream", {
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(body)),
        connection: "Upgrade",
        upgrade: "vpsagent-screen",
      });
      const onStop = () => req.destroy(new Error("The screen did not open in time."));
      const settle = () => stop.removeEventListener("abort", onStop);
      stop.addEventListener("abort", onStop, { once: true });
      if (stop.aborted) onStop();
      req.on("upgrade", (_res, socket, head) => {
        settle();
        socket.setTimeout(0);
        if (head.length > 0) socket.unshift(head);
        resolve(socket);
      });
      req.on("response", (res) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes <= MAX_ERROR_BYTES) chunks.push(chunk);
        });
        res.on("error", reject);
        res.on("end", () => {
          settle();
          let message = "The screen could not be opened.";
          try {
            const { error } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
              error?: unknown;
            };
            if (typeof error === "string") message = error;
          } catch {
            // Keep the general message.
          }
          reject(this.createError(res.statusCode ?? 502, message));
        });
      });
      req.on("error", (err) => {
        settle();
        reject(this.createError(503, `Host runtime bridge is unavailable: ${err.message}`));
      });
      req.end(body);
    });
  }
}
