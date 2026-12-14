import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  formatLastContactAge,
  formatMbRoom,
  formatMcpuRoom,
  getPressureBadges,
  getServerHealthBadge,
  getVerifiedOpenServerUrl,
  matchesDisconnectConfirmation,
  selectServerAndClearForms,
  shouldApplyServerResponse,
  sortFleetServersProblemsFirst,
  type FleetServerDisplayItem,
} from "../src/fleet-display.ts";

function makeDisplayServer(
  overrides: Partial<FleetServerDisplayItem>,
): FleetServerDisplayItem {
  return {
    serverId: "srv_default",
    label: "Default Server",
    dashboardOrigin: "https://default.example.com",
    isLocal: false,
    operationalState: "active",
    quarantineReason: null,
    arch: "amd64",
    lastContactAgeSeconds: 10,
    pressureWarnings: [],
    ...overrides,
  };
}

describe("PR 4 fleet display & safety helpers", () => {
  it("validates exact https:// origins for Open server links and blocks unsafe URLs", () => {
    assert.equal(
      getVerifiedOpenServerUrl("https://paris.example.com"),
      "https://paris.example.com",
    );
    assert.equal(
      getVerifiedOpenServerUrl("https://paris.tailnet.ts.net/"),
      "https://paris.tailnet.ts.net",
    );
    assert.equal(getVerifiedOpenServerUrl("http://paris.example.com"), null);
    assert.equal(getVerifiedOpenServerUrl("javascript:alert(1)"), null);
    assert.equal(
      getVerifiedOpenServerUrl("https://user:pass@paris.example.com"),
      null,
    );
    assert.equal(
      getVerifiedOpenServerUrl("https://paris.example.com/apps?cmd=delete"),
      null,
    );
    assert.equal(getVerifiedOpenServerUrl(null), null);
  });

  it("sorts problem servers first and never marks missing/stale/offline/quarantined servers healthy", () => {
    const healthy = makeDisplayServer({
      serverId: "srv_healthy",
      label: "Alpha Healthy",
      operationalState: "active",
    });
    const warned = makeDisplayServer({
      serverId: "srv_warn",
      label: "Beta Swap",
      operationalState: "active",
      pressureWarnings: ["swap_warning", "cpu_steal_warning"],
    });
    const paused = makeDisplayServer({
      serverId: "srv_paused",
      label: "Gamma Paused",
      operationalState: "paused",
    });
    const rebooting = makeDisplayServer({
      serverId: "srv_reboot",
      label: "Delta Rebooting",
      operationalState: "rebooting",
    });
    const missing = makeDisplayServer({
      serverId: "srv_missing",
      label: "Epsilon Missing",
      operationalState: "metrics_unavailable",
    });
    const stale = makeDisplayServer({
      serverId: "srv_stale",
      label: "Zeta Stale",
      operationalState: "stale",
    });
    const offline = makeDisplayServer({
      serverId: "srv_offline",
      label: "Eta Offline",
      operationalState: "offline",
    });
    const quarantined = makeDisplayServer({
      serverId: "srv_quarantined",
      label: "Theta Clone",
      operationalState: "quarantined",
    });

    const sorted = sortFleetServersProblemsFirst([
      healthy,
      paused,
      warned,
      stale,
      quarantined,
      missing,
      rebooting,
      offline,
    ]);
    assert.deepEqual(
      sorted.map((s) => s.serverId),
      [
        "srv_quarantined",
        "srv_offline",
        "srv_stale",
        "srv_missing",
        "srv_reboot",
        "srv_paused",
        "srv_warn",
        "srv_healthy",
      ],
    );

    assert.equal(getServerHealthBadge(quarantined).tone, "bad");
    assert.equal(getServerHealthBadge(offline).tone, "bad");
    assert.equal(getServerHealthBadge(stale).tone, "warn");
    assert.equal(getServerHealthBadge(missing).tone, "warn");
    assert.equal(getServerHealthBadge(warned).tone, "warn");
    assert.equal(getServerHealthBadge(healthy).tone, "ok");

    // Missing data renders as "—", never 0
    assert.equal(formatMbRoom(null), "—");
    assert.equal(formatMcpuRoom(null), "—");
    assert.equal(formatLastContactAge(null), "No check-in yet");
    assert.equal(formatLastContactAge(120), "2m ago");
    assert.equal(formatMbRoom(790), "790 MiB");
    assert.equal(formatMbRoom(2048), "2 GiB");
    assert.equal(formatMcpuRoom(1300), "1.3 CPU");

    assert.deepEqual(
      getPressureBadges(["swap_warning", "swap_warning", "cpu_steal_warning"]),
      [
        { label: "Using disk swap", tone: "warn" },
        { label: "Host CPU throttling", tone: "warn" },
      ],
    );
  });

  it("clears stale forms on server switch, ignores late responses, and requires exact disconnect confirmation", () => {
    const initial = {
      selectedServerId: "srv_paris",
      requestGeneration: 1,
      editLabel: "Paris Edited",
      editOrigin: "https://paris.example.com",
      disconnectConfirmName: "Paris",
      actionError: "Old error",
      actionNotice: "Old notice",
    };

    const switched = selectServerAndClearForms(initial, {
      serverId: "srv_london",
      label: "London - Production",
      dashboardOrigin: "https://london.example.com",
    });

    assert.equal(switched.selectedServerId, "srv_london");
    assert.equal(switched.requestGeneration, 2);
    assert.equal(switched.editLabel, "London - Production");
    assert.equal(switched.editOrigin, "https://london.example.com");
    assert.equal(switched.disconnectConfirmName, "");
    assert.equal(switched.actionError, null);
    assert.equal(switched.actionNotice, null);

    // Late response for old server or old generation is ignored
    assert.equal(shouldApplyServerResponse(switched, "srv_paris", 1), false);
    assert.equal(shouldApplyServerResponse(switched, "srv_london", 1), false);
    assert.equal(shouldApplyServerResponse(switched, "srv_london", 2), true);

    // Named disconnect confirmation must match exact server label
    assert.equal(
      matchesDisconnectConfirmation("London", "London - Production"),
      false,
    );
    assert.equal(
      matchesDisconnectConfirmation("London - Production", "London - Production"),
      true,
    );
  });
});
