import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeServerTimeOffsetMs,
  isMcpTokenActive,
  msUntilNextTokenExpiry,
} from "../src/token-expiry.ts";

describe("MCP temporary pass expiry with browser clock skew", () => {
  it("keeps a pass active (and Turn off visible) when the browser clock runs 2 hours ahead of the server", () => {
    const serverNowMs = Date.parse("2026-06-01T12:00:00.000Z");
    const browserNowMs = Date.parse("2026-06-01T14:00:00.000Z"); // +2h ahead
    const pass = {
      revokedAt: null,
      expiresAt: "2026-06-01T13:00:00.000Z", // 1h remaining on server!
    };

    // Without server-time offset, raw browser clock falsely thinks it expired.
    assert.equal(isMcpTokenActive(pass, 0, browserNowMs), false);

    // With server-time offset, pass stays active so Turn off remains available.
    const offsetMs = computeServerTimeOffsetMs(
      new Date(serverNowMs).toISOString(),
      browserNowMs,
    );
    assert.equal(offsetMs, -2 * 3_600_000);
    assert.equal(isMcpTokenActive(pass, offsetMs, browserNowMs), true);
    assert.equal(
      msUntilNextTokenExpiry([pass], offsetMs, browserNowMs),
      3_600_000,
    );

    // Once 61 real minutes elapse (server reaches 13:01), it transitions to expired.
    const laterBrowserNowMs = browserNowMs + 61 * 60_000;
    assert.equal(isMcpTokenActive(pass, offsetMs, laterBrowserNowMs), false);
    assert.equal(msUntilNextTokenExpiry([pass], offsetMs, laterBrowserNowMs), null);
  });

  it("treats revoked passes as inactive regardless of clock offset", () => {
    const pass = {
      revokedAt: "2026-06-01T12:05:00.000Z",
      expiresAt: "2026-06-01T18:00:00.000Z",
    };
    assert.equal(
      isMcpTokenActive(pass, 0, Date.parse("2026-06-01T12:10:00.000Z")),
      false,
    );
  });
});
