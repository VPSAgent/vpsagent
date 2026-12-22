import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  formatLastContactAge,
  getVerifiedOpenServerUrl,
  matchesDisconnectConfirmation,
} from "../src/fleet-display.ts";

describe("server display & safety helpers", () => {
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

  it("says how long ago the last contact was", () => {
    assert.equal(formatLastContactAge(null), "Never");
    assert.equal(formatLastContactAge(2), "just now");
    assert.equal(formatLastContactAge(120), "2 min ago");
    assert.equal(formatLastContactAge(200_000), "2 days ago");
  });

  it("requires exact disconnect confirmation", () => {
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
