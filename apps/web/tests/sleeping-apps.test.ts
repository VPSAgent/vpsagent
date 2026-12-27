import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_SLEEP_AFTER_HOURS, SLEEP_AFTER_HOURS } from "@vpsagent/shared";
import type { AppRecord } from "../src/api/types.ts";
import { type AppRow, filterAppRows } from "../src/all/app-rows.ts";
import { isAsleep } from "../src/apps/asleep.ts";
import { SLEEP_CHOICES, SUGGESTED_SLEEP_HOURS } from "../src/apps/sleep-choices.ts";

const row = (slug: string, status: AppRecord["status"], asleepSince?: string | null) =>
  ({
    app: { slug, name: slug, status, serverName: "Main", domain: null, ...(asleepSince === undefined ? {} : { sleep: { asleepSince } }) },
    current: true,
    sameNameElsewhere: false,
  }) as unknown as AppRow;

describe("sleeping apps", () => {
  it("offers the same times as the server", () => {
    assert.deepEqual(SLEEP_CHOICES.map(([hours]) => hours), [...SLEEP_AFTER_HOURS]);
    assert.equal(SUGGESTED_SLEEP_HOURS, DEFAULT_SLEEP_AFTER_HOURS);
  });

  it("keeps asleep apart from stopped, also for servers that do not know it", () => {
    const rows = [
      row("nap", "stopped", "2026-12-27T10:00:00Z"),
      row("off", "stopped", null),
      row("old-server", "stopped"),
      row("on", "running", null),
    ];
    const found = (state: "asleep" | "stopped") =>
      filterAppRows(rows, { query: "", serverId: "", state }).map((one) => one.app.slug);
    assert.deepEqual(found("asleep"), ["nap"]);
    assert.deepEqual(found("stopped"), ["off", "old-server"]);
    assert.equal(isAsleep(rows[3]!.app), false);
  });
});
