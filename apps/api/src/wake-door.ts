import http from "node:http";
import { validateAppSlug } from "@vpsagent/shared";
import type { SleepingApps } from "./sleeping-apps.js";

/** How long an API call, webhook or upload waits before it is told to come back. */
const LONGEST_WAIT_MS = 60_000;
const MAX_WAITING_PER_APP = 50;
const MAX_WAITING = 200;

/** Fixed text: nothing a visitor or an app sent is repeated. */
function page(title: string, text: string, refreshSeconds: number): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="${refreshSeconds}"><meta name="robots" content="noindex"><title>${title}</title>
<style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0;padding:1rem;text-align:center}h1{font-size:1.4rem;margin:0 0 .5rem}p{margin:0;opacity:.75}</style>
</head><body><main><h1>${title}</h1><p>${text}</p></main></body></html>`;
}

const WAKING_PAGE = page(
  "This app is waking up",
  "It was asleep because nobody used it. This page opens by itself in a moment.",
  2,
);
const FULL_PAGE = page(
  "The server is full right now",
  "There is not enough free memory to wake this app. This page tries again by itself.",
  60,
);
const FAILED_PAGE = page(
  "This app could not wake up",
  "The owner has been told. This page tries again by itself.",
  60,
);

/**
 * Where Caddy asks to wake one app after it could not reach it. Listens inside VPSAgent's own
 * network only, on a port that is not published. It can do nothing else, and an answer of 204
 * tells Caddy to send the visitor's request on.
 */
export function createWakeDoor(
  apps: Pick<SleepingApps, "wake">,
  longestWaitMs = LONGEST_WAIT_MS,
): http.Server {
  const waiting = new Map<string, number>();
  let waitingInAll = 0;

  const server = http.createServer((req, res) => {
    const later = (seconds: number, html = "") => {
      res.writeHead(503, {
        "Retry-After": String(seconds),
        "Cache-Control": "no-store",
        "Content-Type": html ? "text/html; charset=utf-8" : "text/plain; charset=utf-8",
      });
      res.end(html || "This app is waking up. Try again in a moment.\n");
    };
    const notHere = () => res.writeHead(502, { "Cache-Control": "no-store" }).end();

    let slug: string;
    try {
      slug = validateAppSlug(/^\/wake\/([a-z0-9-]+)(?:\?|$)/.exec(req.url ?? "")?.[1] ?? "");
    } catch {
      return notHere();
    }

    const wake = apps.wake(slug, "visit");
    if (opensPage(req.headers)) {
      // Most answers are ready at once. A real wake-up takes seconds, so show the page meanwhile.
      const notYet = new Promise<null>((resolve) => setImmediate(resolve, null));
      void Promise.race([wake, notYet]).then((result) => {
        if (!result) return later(2, WAKING_PAGE);
        if (result.state === "awake") return res.writeHead(204).end();
        if (result.state === "not_asleep") return notHere();
        return later(60, result.state === "no_memory" ? FULL_PAGE : FAILED_PAGE);
      });
      return;
    }

    const waitingHere = waiting.get(slug) ?? 0;
    if (waitingHere >= MAX_WAITING_PER_APP || waitingInAll >= MAX_WAITING) return later(10);
    waiting.set(slug, waitingHere + 1);
    waitingInAll += 1;
    let isDone = false;
    const done = (answer?: () => void) => {
      if (isDone) return;
      isDone = true;
      clearTimeout(timer);
      waitingInAll -= 1;
      const left = (waiting.get(slug) ?? 1) - 1;
      if (left > 0) waiting.set(slug, left);
      else waiting.delete(slug);
      answer?.();
    };
    const timer = setTimeout(() => done(() => later(10)), longestWaitMs);
    // The visitor gave up.
    res.on("close", () => done());
    void wake.then((result) =>
      done(() => {
        if (result.state === "awake") res.writeHead(204).end();
        else if (result.state === "not_asleep") notHere();
        else later(60);
      }),
    );
  });
  // Longer than the longest wait. Only Caddy connects here.
  server.requestTimeout = longestWaitMs + 30_000;
  return server;
}

/** Only a person who opens a page can read "waking up". Everything else waits for the real answer. */
function opensPage(headers: http.IncomingHttpHeaders): boolean {
  const method = String(headers["x-forwarded-method"] ?? "GET");
  const wanted = headers["sec-fetch-dest"];
  return (
    method === "GET" &&
    !headers.upgrade &&
    String(headers.accept ?? "").includes("text/html") &&
    (wanted === undefined || wanted === "document" || wanted === "iframe")
  );
}
