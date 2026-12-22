/** Default timeout for plain GET polls so a hung request can never wedge a poller. */
const DEFAULT_GET_TIMEOUT_MS = 15_000;
/** Answers from other servers travel through the main server first. */
const REMOTE_GET_TIMEOUT_MS = 35_000;

/**
 * In-flight GET requests keyed by server and URL: concurrent identical GET calls
 * share a single network request instead of firing duplicates.
 */
const inFlightGetRequests = new Map<string, Promise<unknown>>();

async function performFetch<T>(
  url: string,
  init?: RequestInit,
): Promise<T> {
  const res = await fetch(url, {
    credentials: "include",
    headers: {
      "content-type": "application/json",
      ...(init?.headers ?? {}),
    },
    ...init,
  }).catch((err: unknown) => {
    if (err instanceof DOMException && err.name === "TimeoutError") {
      throw new Error("The server took too long to answer. Try again in a moment.");
    }
    throw err;
  });
  const text = await res.text();
  let data: unknown = null;
  if (text.trim()) {
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(`Server returned unexpected response (${res.status}).`);
    }
  }
  if (!res.ok) {
    const msg =
      typeof data === "object" &&
      data !== null &&
      "error" in data &&
      typeof (data as { error: unknown }).error === "string"
        ? (data as { error: string }).error
        : `Request failed (${res.status}).`;
    const code = (data as { code?: unknown } | null)?.code;
    throw new ApiHttpError(msg, res.status, typeof code === "string" ? code : null);
  }
  return data as T;
}

export class ApiHttpError extends Error {
  readonly status: number;
  /** Tells apart failures that need different help, for example "server_offline". */
  readonly code: string | null;

  constructor(message: string, status: number, code: string | null = null) {
    super(message);
    this.name = "ApiHttpError";
    this.status = status;
    this.code = code;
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
  if (method !== "GET" || fetchInit.signal != null) {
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
