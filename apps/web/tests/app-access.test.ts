import assert from "node:assert/strict";
import { it } from "node:test";
import { readAppAccess } from "../src/apps/app-access.ts";
import { PASSWORD_LENGTH, suggestPassword } from "../src/apps/app-password.ts";
import {
  AFTER_SAVE_MS,
  allWorking,
  ONCE,
  readAddressChecks,
} from "../src/apps/address-checks.ts";

const check = (domain: string, state: unknown, more: object = {}) => ({
  domain,
  state,
  reason: "ok",
  message: "Some words.",
  ...more,
});

it("says in a few words whether an address works", () => {
  const seen = readAddressChecks({
    addresses: [
      check("a.com", "working"),
      check("b.com", "not_pointing"),
      check("c.com", "tls_failed"),
      check("d.com", "unknown"),
      check("e.com", "unprotected"),
      check("f.com", "working", { reason: "app_down" }),
    ],
  });
  assert.deepEqual(
    [...seen].map(([domain, { label, tone }]) => [domain, label, tone]),
    [
      ["a.com", "Working", "ok"],
      ["b.com", "Not pointing here yet", "warn"],
      ["c.com", "Secure connection failed", "bad"],
      ["d.com", "Could not check", "muted"],
      ["e.com", "Open without a password", "bad"],
      ["f.com", "App does not answer", "warn"],
    ],
  );
  assert.equal(allWorking(seen), false);
  assert.equal(allWorking(readAddressChecks({ addresses: [check("a.com", "working")] })), true);
});

it("never shows an unknown or broken answer as working", () => {
  const seen = readAddressChecks({
    addresses: [
      null,
      "a.com",
      { state: "working" },
      check("new.com", "brand_new_state"),
      check("proto.com", "constructor"),
      check("odd.com", 1, { message: { html: "x" } }),
      check("long.com", "unknown", { message: "x".repeat(5_000) }),
    ],
  });
  assert.deepEqual([...seen.keys()], ["new.com", "proto.com", "odd.com", "long.com"]);
  for (const status of seen.values()) assert.equal(status.label, "Could not check");
  assert.equal(seen.get("odd.com")!.message, "");
  assert.equal(seen.get("long.com")!.message.length, 400);
  for (const broken of [null, {}, { addresses: "a.com" }]) {
    assert.throws(() => readAddressChecks(broken), /cannot be read/);
  }
});

it("stops checking by itself", () => {
  assert.equal(ONCE.length, 1);
  assert.ok(AFTER_SAVE_MS.length <= 5);
});

it("reads who can open an app, and drops what does not belong there", () => {
  const off = { state: "off", user: null, fromApp: null };
  assert.deepEqual(readAppAccess({ serverIp: "203.0.113.7", password: off }), {
    serverIp: "203.0.113.7",
    password: off,
  });
  assert.equal(readAppAccess({ serverIp: "2001:db8::7", password: off }).serverIp, "2001:db8::7");
  for (const serverIp of [null, undefined, 7, "call 0800 123", "<b>1.2.3.4</b>"]) {
    assert.equal(readAppAccess({ serverIp, password: off }).serverIp, null);
  }
  assert.deepEqual(
    readAppAccess({ password: { state: "on", user: "x".repeat(65), fromApp: ["a"] } }).password,
    { state: "on", user: null, fromApp: null },
  );
  // Better an error than "off" for an app that may be protected.
  for (const broken of [null, {}, { password: null }, { password: { state: "sure" } }]) {
    assert.throws(() => readAppAccess(broken), /cannot be read/);
  }
});

it("suggests passwords that are different, long enough and easy to read out", () => {
  const many = new Set(Array.from({ length: 200 }, () => suggestPassword()));
  assert.equal(many.size, 200);
  for (const password of many) {
    assert.match(password, /^[a-hjkmnp-z2-9]{5}(-[a-hjkmnp-z2-9]{5}){3}$/);
    assert.ok(password.length >= PASSWORD_LENGTH.min && password.length <= PASSWORD_LENGTH.max);
  }
});
