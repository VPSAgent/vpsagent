import { describe, expect, it } from "vitest";
import { isRelayAllowed } from "./relay-policy.js";

describe("relay policy", () => {
  it.each([
    ["GET", "/api/overview"],
    ["GET", "/api/metrics?light=1"],
    ["GET", "/api/apps"],
    ["POST", "/api/apps?async=true"],
    ["DELETE", "/api/apps/backup"],
    ["PUT", "/api/apps/blog/env"],
    ["POST", "/api/apps/blog/recovery-points/rp_1/restore"],
    ["GET", "/api/deployments?slug=blog%20x"],
    ["GET", "/api/approvals/apr_1"],
    ["POST", "/api/approvals/apr_1/approve"],
    ["GET", "/api/git/repos"],
    ["PUT", "/api/system/backups/settings"],
    ["POST", "/api/system/restart"],
    ["POST", "/api/system/shutdown"],
    ["GET", "/api/system/wake-card"],
    ["GET", "/api/tailscale/status"],
  ])("allows %s %s", (method, path) => {
    expect(isRelayAllowed(method, path)).toBe(true);
  });

  it.each([
    ["GET", "/api/auth/session"],
    ["POST", "/api/auth/change-password"],
    ["POST", "/api/setup/claim"],
    ["POST", "/api/setup/join"],
    ["POST", "/api/setup/domain"],
    ["GET", "/api/fleet/status"],
    ["POST", "/api/fleet/member/management"],
    ["GET", "/api/servers/srv_1/apps"],
    ["GET", "/api/mcp/tokens"],
    ["POST", "/api/tailscale/connect"],
    ["POST", "/api/system/backup"],
    ["POST", "/api/apps/blog/backup"],
    ["GET", "/mcp"],
    ["GET", "/api"],
    ["HEAD", "/api/apps"],
    ["DELETE", "/api/overview"],
    // Path tricks
    ["GET", "/api/apps/../auth/session"],
    ["GET", "/api/apps/%2e%2e/auth/session"],
    ["GET", "/api/apps/%252e%252e/auth/session"],
    ["GET", "/api/apps/..%2fauth%2fsession"],
    ["GET", "/api/apps/..\\auth\\session"],
    ["GET", "/api/apps//backup"],
    ["POST", "/api/apps/blog/backup/"],
    ["POST", "/api/apps/blog/./backup"],
    ["POST", "/api/apps/blog/back%75p"],
    ["GET", "/API/apps"],
    ["GET", "//evil.example/api/apps"],
    ["GET", "/api/apps\n"],
  ])("denies %s %s", (method, path) => {
    expect(isRelayAllowed(method, path)).toBe(false);
  });
});
