import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  LINES_PER_ANSWER,
  MAX_ROWS,
  RESTARTED,
  SKIPPED,
  addAnswer,
  createLogFollower,
  followDelay,
  isFull,
  readLogAnswer,
} from "../src/apps/log-follow.ts";
import type { PollerEnv } from "../src/data/poller.ts";

/** A clock and a browser tab that the test controls. */
function fakeEnv() {
  let now = 1_000;
  let hidden = false;
  let timer: { run: () => void; at: number } | null = null;
  const onVisible = new Set<() => void>();
  const env: PollerEnv = {
    now: () => now,
    isHidden: () => hidden,
    setTimer: (run, ms) => (timer = { run, at: now + ms }),
    clearTimer: () => {
      timer = null;
    },
    onVisible: (listener) => {
      onVisible.add(listener);
      return () => onVisible.delete(listener);
    },
  };
  return {
    env,
    wait: () => (timer ? timer.at - now : null),
    async pass(ms: number) {
      now += ms;
      if (timer && timer.at <= now) {
        const { run } = timer;
        timer = null;
        run();
      }
      await flush();
    },
    async setHidden(value: boolean) {
      hidden = value;
      if (!value) for (const listener of onVisible) listener();
      await flush();
    },
  };
}
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** A server with a log. Its cursor is simply the number of lines read. */
function fakeServer() {
  const log: string[] = [];
  const asked: string[] = [];
  const server = {
    log,
    asked,
    fail: null as Error | null,
    extra: {} as Record<string, unknown>,
    hold: null as Promise<void> | null,
    ask: async (since: string) => {
      asked.push(since);
      await server.hold;
      if (server.fail) throw server.fail;
      const from = since === "start" ? 0 : Number(since);
      return { lines: log.slice(from), cursor: String(log.length), state: "running", ...server.extra };
    },
  };
  return server;
}

const answer = (lines: string[], more: object = {}) =>
  readLogAnswer({ lines, cursor: "1", state: "running", ...more });
const texts = (view: { rows: Array<{ text: string }> } | null) => view?.rows.map(({ text }) => text);

describe("adding an answer to the shown messages", () => {
  it("adds only what is new and keeps the older rows as they are", () => {
    const first = addAnswer(null, answer(["a", "b"]), 0);
    const second = addAnswer(first, answer(["c"], { cursor: "2" }), 5);
    assert.deepEqual(texts(second), ["a", "b", "c"]);
    assert.equal(second.rows[0], first.rows[0]);
    assert.equal(new Set(second.rows.map(({ id }) => id)).size, 3);
    assert.equal(second.changedAt, 5);
  });

  it("changes nothing when there is no news", () => {
    const view = addAnswer(null, answer(["a"]), 0);
    assert.equal(addAnswer(view, answer([]), 9), view);
    const moved = addAnswer(view, answer([], { cursor: "2" }), 9);
    assert.equal(moved.rows, view.rows);
    assert.deepEqual([moved.cursor, moved.changedAt], ["2", 0]);
  });

  it("puts remarks where lines are missing and where the app was restarted", () => {
    const view = addAnswer(null, answer(["a"], { skipped: true, restartAt: 1 }), 0);
    assert.deepEqual(texts(view), ["a"]);
    const next = addAnswer(view, answer(["bye", "hello"], { skipped: true, restartAt: 1 }), 1);
    assert.deepEqual(texts(next), ["a", SKIPPED, "bye", RESTARTED, "hello"]);
    const again = addAnswer(next, answer([], { restartAt: 0 }), 2);
    assert.deepEqual(again.rows.at(-1), { id: 5, text: RESTARTED, isNote: true });
  });

  it("keeps a small number of rows", () => {
    let view = addAnswer(null, answer([]), 0);
    for (let i = 0; i < 10; i += 1) {
      view = addAnswer(view, answer(Array.from({ length: 300 }, (_, n) => `${i}-${n}`)), i);
    }
    assert.equal(view.rows.length, MAX_ROWS);
    assert.equal(view.rows.at(-1)!.text, "9-299");
    assert.equal(isFull(view), true);
    assert.equal(isFull(addAnswer(null, answer(["a"]), 0)), false);
  });

  it("replaces everything when the server cannot tell what is new", () => {
    const old = { lines: ["a", "b"], truncated: false };
    const view = addAnswer(null, readLogAnswer(old), 0);
    assert.equal(view.cursor, null);
    const next = addAnswer(view, readLogAnswer({ lines: ["b", "c"] }), 1);
    assert.deepEqual(texts(next), ["b", "c"]);
    // Also when a server was put back to an older version in between.
    const live = addAnswer(null, answer(["a", "b"]), 0);
    assert.deepEqual(texts(addAnswer(live, readLogAnswer({ lines: ["b"] }), 1)), ["b"]);
  });
});

describe("an answer from another server", () => {
  it("is limited and checked", () => {
    const res = readLogAnswer({
      lines: [...Array(5_000).fill("x".repeat(9_000)), 7, null, { a: 1 }, "last"],
      cursor: "<script>",
      restartAt: 1e9,
      state: { evil: true },
      skipped: "yes",
    });
    assert.equal(res.lines.length, LINES_PER_ANSWER - 3);
    assert.equal(res.lines[0]!.length, 4_000);
    assert.equal(res.lines.at(-1), "last");
    assert.deepEqual([res.cursor, res.restartAt, res.state, res.skipped], [null, null, "running", false]);
    for (const bad of [null, "text", 5, [], {}, { lines: "a" }]) {
      assert.throws(() => readLogAnswer(bad), /cannot be read/);
    }
  });
});

describe("following a log", () => {
  it("asks for what is new since the last answer, and shows every line once", async () => {
    const clock = fakeEnv();
    const server = fakeServer();
    server.log.push("one", "two");
    const follower = createLogFollower(server.ask, clock.env);
    follower.activate();
    await flush();
    server.log.push("three");
    await clock.pass(2_000);
    await clock.pass(2_000);
    assert.deepEqual(server.asked, ["start", "2", "3"]);
    assert.deepEqual(texts(follower.getState().data), ["one", "two", "three"]);
  });

  it("never asks twice at the same time", async () => {
    const clock = fakeEnv();
    const server = fakeServer();
    let release = () => {};
    server.hold = new Promise((resolve) => (release = resolve));
    const follower = createLogFollower(server.ask, clock.env);
    const leave = follower.activate();
    await flush();
    void follower.refreshIfOlderThan(0);
    leave();
    follower.activate();
    await clock.setHidden(false);
    await clock.pass(60_000);
    assert.equal(server.asked.length, 1);
    release();
    await flush();
    assert.equal(clock.wait(), 2_000);
  });

  it("asks nothing while paused or hidden, and then continues at the same place", async () => {
    const clock = fakeEnv();
    const server = fakeServer();
    server.log.push("one");
    const follower = createLogFollower(server.ask, clock.env);
    const pause = follower.activate();
    await flush();
    pause();
    server.log.push("two");
    await clock.pass(600_000);
    assert.deepEqual(server.asked, ["start"]);
    follower.activate();
    await clock.pass(0);
    assert.deepEqual(texts(follower.getState().data), ["one", "two"]);

    await clock.setHidden(true);
    server.log.push("three");
    await clock.pass(600_000);
    await clock.pass(600_000);
    assert.deepEqual(server.asked, ["start", "1"]);
    await clock.setHidden(false);
    await clock.pass(0);
    assert.deepEqual(texts(follower.getState().data), ["one", "two", "three"]);
  });

  it("slows down in quiet times and speeds up again", async () => {
    const view = addAnswer(null, answer(["a"]), 0);
    assert.deepEqual(
      [0, 19_999, 20_000, 120_000, 9e9].map((now) => followDelay(view, now)),
      [2_000, 2_000, 5_000, 10_000, 10_000],
    );
    const clock = fakeEnv();
    const server = fakeServer();
    const follower = createLogFollower(server.ask, clock.env);
    follower.activate();
    await flush();
    await clock.pass(200_000);
    assert.equal(clock.wait(), 10_000);
    server.log.push("news");
    await clock.pass(10_000);
    assert.equal(clock.wait(), 2_000);
  });

  it("waits longer after failures, keeps the messages and recovers by itself", async () => {
    const clock = fakeEnv();
    const server = fakeServer();
    server.log.push("one");
    const follower = createLogFollower(server.ask, clock.env);
    follower.activate();
    await flush();
    server.fail = new TypeError("Failed to fetch");
    const waits: Array<number | null> = [];
    for (let i = 0; i < 7; i += 1) {
      await clock.pass(clock.wait()!);
      waits.push(clock.wait());
    }
    assert.deepEqual(waits.slice(0, 2), [4_000, 8_000]);
    assert.equal(waits.at(-1), 30_000);
    assert.equal(follower.getState().error, "The server cannot be reached right now.");
    assert.deepEqual(texts(follower.getState().data), ["one"]);
    server.fail = null;
    server.log.push("two");
    await clock.pass(30_000);
    assert.equal(follower.getState().error, null);
    assert.deepEqual(texts(follower.getState().data), ["one", "two"]);
  });

  it("starts again when the server does not know the place in the log any more", async () => {
    const clock = fakeEnv();
    const server = fakeServer();
    server.log.push("one");
    let refuse = false;
    const follower = createLogFollower(async (since) => {
      if (refuse && since !== "start") {
        server.asked.push(since);
        throw Object.assign(new Error("Invalid log cursor."), { status: 400 });
      }
      return server.ask(since);
    }, clock.env);
    follower.activate();
    await flush();
    refuse = true;
    await clock.pass(2_000);
    assert.deepEqual(server.asked, ["start", "1", "start"]);
    assert.deepEqual(texts(follower.getState().data), ["one"]);
  });

  it("falls back to a fixed list on an older server, and goes live after its update", async () => {
    const clock = fakeEnv();
    const server = fakeServer();
    server.log.push("one");
    server.extra = { cursor: undefined };
    const follower = createLogFollower(server.ask, clock.env);
    follower.activate();
    await flush();
    assert.equal(clock.wait(), null);
    await clock.setHidden(false);
    await clock.pass(600_000);
    assert.equal(server.asked.length, 1);

    server.log.push("two");
    await follower.refreshIfOlderThan(0);
    assert.deepEqual(texts(follower.getState().data), ["one", "two"]);
    server.extra = {};
    await follower.refreshIfOlderThan(0);
    assert.deepEqual(server.asked, ["start", "start", "start"]);
    assert.equal(clock.wait(), 2_000);
  });
});
