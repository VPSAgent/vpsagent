import type { ServerType } from "@hono/node-server";

const IDLE_CHECK_MS = 50;

/**
 * Stops taking connections and resolves when running requests are answered, or after
 * `graceMs`. A proxy keeps its connections open for reuse, and one that was still busy when
 * `close()` was called is not closed by it, so idle ones are closed again and again.
 */
export function closeServers(servers: readonly ServerType[], graceMs: number): Promise<void> {
  return new Promise((resolve) => {
    const closeIdle = () => {
      for (const server of servers) {
        if ("closeIdleConnections" in server) server.closeIdleConnections();
      }
    };
    const idleTimer = setInterval(closeIdle, IDLE_CHECK_MS);
    const finish = () => {
      clearInterval(idleTimer);
      clearTimeout(graceTimer);
      resolve();
    };
    const graceTimer = setTimeout(finish, graceMs);
    let open = servers.length;
    for (const server of servers) {
      server.close(() => {
        open -= 1;
        if (open === 0) finish();
      });
    }
  });
}
