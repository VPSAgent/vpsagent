import { currentDisguise } from "../streamer/mode.ts";

/** Default timeout for plain GET polls so a hung request can never wedge a poller. */
const DEFAULT_GET_TIMEOUT_MS = 15_000;
/** Answers from other servers travel through the main server first. */
const REMOTE_GET_TIMEOUT_MS = 35_000;

/**
 * In-flight GET requests keyed by server and URL: concurrent identical GET calls
 * share a single network request instead of firing duplicates.
 */
const inFlightGetRequests = new Map<string, Promise<unknown>>();

let onSessionEnded: (() => void) | null = null;

/** Calls back when the main server says nobody is signed in any more. */
export function watchSessionEnd(callback: () => void): () => void {
  onSessionEnded = callback;
  return () => {
    if (onSessionEnded === callback) onSessionEnded = null;
  };
}

/** Names that were sent or received get a stand-in before they can be on the screen. */
function teachStreamerMode(url: string, body: unknown, answer: unknown): void {
  const disguise = currentDisguise();
  if (!disguise) return;
  // The catalogue of ready-made apps is the same for everybody.
  if (url.endsWith("/_ready-made")) return disguise.trust(answer);
  if (typeof body === "string") disguise.learn(JSON.parse(body));
  disguise.learn(answer);
}

async function performFetch<T>(
  url: string,
  init?: RequestInit,
): Promise<T> {
  let res: Response;
  let text: string;
  try {
    res = await fetch(url, {
      credentials: "include",
      headers: {
        "content-type": "application/json",
        ...(init?.headers ?? {}),
      },
      ...init,
    });
    text = await res.text();
  } catch (err) {
    if (err instanceof DOMException && err.name === "TimeoutError") {
      throw new Error("The server took too long to answer. Try again in a moment.");
    }
    throw err;
  }
  let data: unknown = null;
  if (text.trim()) {
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(`Server returned unexpected response (${res.status}).`);
    }
  }
  teachStreamerMode(url, init?.body, data);
  if (!res.ok) {
    const msg =
      typeof data === "object" &&
      data !== null &&
      "error" in data &&
      typeof (data as { error: unknown }).error === "string"
        ? (data as { error: string }).error
        : `Request failed (${res.status}).`;
    // A wrong password is a 401 too, so only this exact answer counts.
    if (res.status === 401 && msg === "Authentication required.") onSessionEnded?.();
    const code = (data as { code?: unknown } | null)?.code;
    throw new ApiHttpError(msg, res.status, typeof code === "string" ? code : null, data);
  }
  return data as T;
}

export class ApiHttpError extends Error {
  readonly status: number;
  /** Tells apart failures that need different help, for example "server_offline". */
  readonly code: string | null;
  /** The whole answer. A failed change can still say what did happen. */
  readonly body: unknown;

  constructor(message: string, status: number, code: string | null = null, body: unknown = null) {
    super(message);
    this.name = "ApiHttpError";
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

export type ApiRequestInit = RequestInit & { fresh?: boolean };
export type Send = <T>(path: string, init?: ApiRequestInit) => Promise<T>;

/** Requests for one server. `serverId` null means the server the dashboard runs on. */
export function createSend(serverId: string | null): Send {
  return (path, init) => apiFetch(serverId, serverPath(serverId, path), init);
}

/** `/api/apps` becomes `/api/servers/<id>/apps` for another server. */
export function serverPath(serverId: string | null, path: string): string {
  if (serverId === null) return path;
  return `/api/servers/${encodeURIComponent(serverId)}${path.slice("/api".length)}`;
}

async function apiFetch<T>(
  serverId: string | null,
  url: string,
  init?: ApiRequestInit,
): Promise<T> {
  const method = (init?.method ?? "GET").toUpperCase();
  const { fresh, ...fetchInit } = init ?? {};
  const timeoutMs =
    serverId === null ? DEFAULT_GET_TIMEOUT_MS : REMOTE_GET_TIMEOUT_MS;
  // Mutating/long-running requests (deploy, update, ...) and calls with a
  // caller-provided abort signal bypass dedup and the default timeout so slow
  // builds/updates never abort prematurely.
  if (method !== "GET") {
    try {
      return await performFetch<T>(url, fetchInit);
    } finally {
      // Answers still on their way may be from before this change, so nobody joins them now.
      inFlightGetRequests.clear();
    }
  }
  if (fetchInit.signal != null) {
    return performFetch<T>(url, fetchInit);
  }
  if (fresh) {
    return performFetch<T>(url, {
      ...fetchInit,
      signal: AbortSignal.timeout(timeoutMs),
    });
  }
  const key = `${serverId ?? "main"}|${url}`;
  const existing = inFlightGetRequests.get(key);
  if (existing) {
    return existing as Promise<T>;
  }
  const request = performFetch<T>(url, {
    ...fetchInit,
    signal: AbortSignal.timeout(timeoutMs),
  });
  inFlightGetRequests.set(key, request);
  try {
    return await request;
  } finally {
    if (inFlightGetRequests.get(key) === request) {
      inFlightGetRequests.delete(key);
    }
  }
}

export async function downloadBackupArchive(
  url: string,
  body: Record<string, unknown>,
  fallbackFilename: string,
): Promise<{ filename: string; sizeBytes: number }> {
  const res = await fetch(url, {
    method: "POST",
    credentials: "include",
    headers: {
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text();
    let msg = `Download failed (${res.status}).`;
    if (text.trim()) {
      try {
        const parsed = JSON.parse(text) as { error?: unknown };
        if (typeof parsed.error === "string" && parsed.error.trim()) {
          msg = parsed.error;
        }
      } catch {
        // Ignore non-JSON error text
      }
    }
    throw new Error(msg);
  }
  const headerName = res.headers.get("x-vpsagent-backup-filename");
  const disp = res.headers.get("content-disposition") ?? "";
  const dispMatch = disp.match(/filename="?([^";]+)"?/i);
  const filename =
    (headerName || dispMatch?.[1] || fallbackFilename)
      .replace(/[^A-Za-z0-9._-]/g, "_") || fallbackFilename;
  const blob = await res.blob();
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  return { filename, sizeBytes: blob.size };
}
