import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BACKSPACE,
  describeFolder,
  keyOf,
  keysFor,
  keysForEdit,
  readAgentScreens,
  readNotice,
  reconnectDelay,
  screenAddress,
} from "../src/apps/screens.ts";
import { parseRoute } from "../src/server/routes.ts";

const ID = "abcdefghijklmnopqrstu-";
const screen = { id: ID, screen: 1, startedAt: 5, folder: "/w", window: "Shop", controlled: false };

describe("agent screens", () => {
  it("has its own page address", () => {
    assert.deepEqual(parseRoute("#apps/t3/screens"), {
      scope: "main",
      page: "apps",
      app: { slug: "t3", section: "screens" },
    });
  });

  it("connects to the dashboard's own address, for the right server", () => {
    const page = { protocol: "https:", host: "vps.example.com" };
    assert.equal(
      screenAddress(null, "t3", ID, page),
      `wss://vps.example.com/api/apps/t3/screens/${ID}/live`,
    );
    assert.equal(
      screenAddress("srv_home", "t3", ID, page),
      `wss://vps.example.com/api/servers/srv_home/apps/t3/screens/${ID}/live`,
    );
    assert.match(screenAddress(null, "t3", ID, { protocol: "http:", host: "localhost:1" }), /^ws:/);
  });

  it("leaves out screens it cannot use and refuses an answer it cannot read", () => {
    const broken = [null, 5, { ...screen, id: "../x" }, { ...screen, window: 5 }, { ...screen, startedAt: 1e308 }];
    assert.deepEqual(readAgentScreens({ supported: true, limit: 2, screens: [...broken, screen] }), {
      supported: true,
      limit: 2,
      screens: [screen],
    });
    for (const raw of [null, {}, { supported: true, limit: 2 }]) {
      assert.throws(() => readAgentScreens(raw));
    }
  });

  it("understands only known notices", () => {
    assert.deepEqual(readNotice('{"type":"control","on":true}'), { type: "control", on: true });
    assert.deepEqual(readNotice('{"type":"control","on":"yes","problem":"in_use","reason":"x"}'), {
      type: "control",
      on: false,
      problem: "in_use",
    });
    assert.deepEqual(readNotice('{"type":"end","reason":"closed","message":5}'), {
      type: "end",
      reason: "closed",
      message: "",
    });
    for (const text of ["", "null", "[]", "{oops", '{"type":"end","reason":"?"}', '{"type":"x"}']) {
      assert.equal(readNotice(text), null, text);
    }
  });

  it("names the project of an agent", () => {
    assert.equal(describeFolder("/home/dev/shop"), "shop");
    assert.equal(
      describeFolder("/home/dev/.t3/worktrees/shop/fix-login--0123456789abcdef/apps/web"),
      "shop · fix-login",
    );
    assert.equal(describeFolder(""), "");
  });

  it("tries again a few times, more and more slowly", () => {
    const waits = [1, 2, 3, 4, 5, 6, 7].map(reconnectDelay);
    assert.deepEqual(waits, [1_000, 2_000, 4_000, 8_000, 15_000, 15_000, null]);
  });

  it("turns text into keys", () => {
    assert.deepEqual(keysFor("aÑ€😀\r\n\t"), [0x61, 0xd1, 0x010020ac, 0x0101f600, 0xff0d, 0xff09]);
    assert.equal(keyOf("\u0007"), null);
  });

  it("repeats on the screen what a phone's keyboard did to its text", () => {
    assert.deepEqual(keysForEdit("  hel", "  help"), [0x70]);
    assert.deepEqual(keysForEdit("  help", "  hel"), [BACKSPACE]);
    assert.deepEqual(keysForEdit(" teh", " the "), [BACKSPACE, BACKSPACE, 0x68, 0x65, 0x20]);
    assert.deepEqual(keysForEdit("a😀", "a"), [BACKSPACE]);
  });
});
