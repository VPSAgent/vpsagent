import { describe, expect, it } from "vitest";
import { readLogsSince, validateLogCursor } from "./app-logs.js";
import { HttpRuntimeBridgeClient, scrubAppLogLines } from "./runtime-bridge.js";
import http from "node:http";
import type { AddressInfo } from "node:net";

const ENTRY = `${"a".repeat(12)}-1-1766484000000000000-2`;
const CURSOR = `1.${ENTRY}`;

describe("log cursor", () => {
  it("accepts only what the Runtime Bridge writes", () => {
    for (const good of ["start", "1", CURSOR, `${CURSOR}.${ENTRY}`]) {
      expect(validateLogCursor(good)).toBe(good);
    }
    for (const bad of [
      "", "2", "now", "1.", `${CURSOR}\n`, `${CURSOR} --since=1`, `$(id)`, CURSOR.toUpperCase(),
      `1${`.${ENTRY}`.repeat(7)}`, `${CURSOR}${"9".repeat(30)}`, 1, null, undefined, [CURSOR],
    ]) {
      expect(() => validateLogCursor(bad), String(bad)).toThrow("Invalid log cursor");
    }
  });
});

describe("answers of the Runtime Bridge", () => {
  it("keeps one line per line and redacts each", () => {
    const res = readLogsSince(
      {
        slug: "blog",
        lines: ["ok", "token vpsmcp_supersecret1234567890abcd"],
        cursor: CURSOR,
        skipped: true,
        restartAt: 1,
        state: "running",
        somethingNew: 1,
      },
      300,
    );
    expect(res).toEqual({
      slug: "blog",
      lines: ["ok", "token [REDACTED]"],
      cursor: CURSOR,
      skipped: true,
      restartAt: 1,
      state: "running",
    });
  });

  it("handles an older Bridge like before", () => {
    const res = readLogsSince(
      {
        slug: "blog",
        lines: ["a", "-----BEGIN PRIVATE KEY-----", "MIIEvQ", "-----END PRIVATE KEY-----", "b"],
        truncated: false,
      },
      300,
    );
    expect(res).toEqual({
      slug: "blog",
      lines: ["a", "[REDACTED_PRIVATE_KEY]", "b"],
      truncated: false,
    });
  });

  it("refuses an answer with a strange cursor", () => {
    expect(() => readLogsSince({ slug: "blog", lines: [], cursor: "1; reboot" }, 300)).toThrow();
  });
});

describe("Runtime Bridge client", () => {
  it("sends the cursor and refuses a bad one before asking", async () => {
    const bodies: unknown[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        bodies.push(JSON.parse(body));
        res.end(JSON.stringify({ slug: "blog", lines: ["new"], cursor: CURSOR }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const client = new HttpRuntimeBridgeClient({
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      runtimeToken: "test-token",
    });
    try {
      expect((await client.getLogsSince("blog", 300)).cursor).toBe(CURSOR);
      await client.getLogsSince("blog", 300, CURSOR);
      await expect(client.getLogsSince("blog", 300, "1 2")).rejects.toThrow("Invalid log cursor");
      expect(bodies).toEqual([
        { slug: "blog", tail: 300, since: "start" },
        { slug: "blog", tail: 300, since: CURSOR },
      ]);
    } finally {
      client.close();
      server.closeAllConnections();
      server.close();
    }
  });
});

describe("secret values of the app", () => {
  it("hides every line of a secret with several lines, also when they arrive apart", () => {
    const secret = "first secret line\nsecond secret line\r\nab";
    expect(scrubAppLogLines(["got first secret line"], [secret])).toEqual(["got [REDACTED]"]);
    expect(scrubAppLogLines(["second secret line!", "ab"], [secret])).toEqual(["[REDACTED]!", "ab"]);
  });

  it("hides the first half of a secret at the end of a cut line", () => {
    const secret = "hunter2-hunter2-correct-horse";
    const cut = `${"x".repeat(1_985)}${secret}`.slice(0, 2_000);
    expect(scrubAppLogLines([cut], [secret])[0]).toBe(`${"x".repeat(1_985)}[REDACTED]`);
    // Also when the line became shorter, because it has another secret too.
    const two = `${secret} ${"x".repeat(1_960)}${secret}`.slice(0, 2_000);
    expect(scrubAppLogLines([two], [secret])[0]).toBe(`[REDACTED] ${"x".repeat(1_960)}[REDACTED]`);
    // A short line was not cut, so it is shown as it is.
    expect(scrubAppLogLines(["back to the hunter2"], [secret])).toEqual(["back to the hunter2"]);
  });
});
