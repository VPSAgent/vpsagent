import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { FleetServerOverviewEntry } from "../src/api/types.ts";
import { reuseUnchanged } from "../src/data/poller.ts";
import { toDashboardServers } from "../src/server/server-list.ts";

const entry = (fields: Partial<FleetServerOverviewEntry>) =>
  ({ isLocal: false, ...fields }) as FleetServerOverviewEntry;

describe("server list", () => {
  it("puts the main server first with the id main, then sorts by name", () => {
    const list = toDashboardServers([
      entry({ serverId: "srv_b", label: "Paris", managed: true, connection: "connected" }),
      entry({ serverId: "srv_a", label: "London", managed: true, connection: "offline" }),
      // The main server reports managed: false about itself.
      entry({ serverId: "srv_x", label: "This server (Hub)", isLocal: true, managed: false }),
    ]);
    assert.deepEqual(
      list.map((s) => [s.id, s.name, s.connection, s.managed]),
      [
        ["main", "Main server", "connected", true],
        ["srv_a", "London", "offline", true],
        ["srv_b", "Paris", "connected", true],
      ],
    );
  });

  it("treats a server as watch only when the answer does not say it is managed", () => {
    const [oldAnswer, unmanaged] = toDashboardServers([
      entry({ serverId: "srv_a", label: "A" }),
      entry({ serverId: "srv_b", label: "B", managed: false, connection: "connected" }),
    ]);
    assert.equal(oldAnswer?.connection, "watch-only");
    assert.equal(unmanaged?.connection, "watch-only");
    assert.equal(unmanaged?.managed, false);
  });

  it("reuses unchanged servers so pages are not drawn again", () => {
    const read = (connection: "connected" | "offline") =>
      toDashboardServers([
        entry({ serverId: "main", label: "Home", isLocal: true, lastContactAgeSeconds: 0 }),
        entry({ serverId: "srv_a", label: "A", managed: true, connection }),
      ]);
    const before = read("connected");
    assert.equal(reuseUnchanged(before, read("connected"))[1], before[1]);
    const after = reuseUnchanged(before, read("offline"));
    assert.equal(after[0], before[0]);
    assert.notEqual(after[1], before[1]);
  });
});
