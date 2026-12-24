import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Poller, pollDelay, reuseUnchanged, type PollerEnv } from "../src/data/poller.ts";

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

describe("shared loading", () => {
  it("waits longer after every failure, up to a limit", () => {
    assert.equal(pollDelay(10_000, 0), 10_000);
    assert.equal(pollDelay(10_000, 2), 40_000);
    assert.equal(pollDelay(10_000, 20), 120_000);
  });

  it("keeps old objects when nothing changed", () => {
    const before = { a: [{ id: 1 }, { id: 2 }], b: "x" };
    assert.equal(reuseUnchanged(before, structuredClone(before)), before);
    const after = reuseUnchanged(before, { a: [{ id: 1 }, { id: 3 }], b: "x" });
    assert.equal(after.a[0], before.a[0]);
    assert.notEqual(after.a[1], before.a[1]);
    assert.deepEqual(reuseUnchanged({ a: 1, b: 2 }, { a: 1 }), { a: 1 });
  });

  it("asks once for any number of pages and stops when nobody looks", async () => {
    const clock = fakeEnv();
    let calls = 0;
    const poller = new Poller({
      load: async () => ++calls,
      intervalMs: 10_000,
      describeError: String,
      env: clock.env,
    });
    const leaveOne = poller.activate();
    const leaveTwo = poller.activate();
    await flush();
    assert.equal(calls, 1);
    await clock.pass(10_000);
    assert.equal(calls, 2);
    leaveOne();
    leaveTwo();
    await clock.pass(60_000);
    assert.equal(calls, 2);
  });

  it("does not ask while the tab is hidden, and catches up when it is shown", async () => {
    const clock = fakeEnv();
    let calls = 0;
    const poller = new Poller({
      load: async () => ++calls,
      intervalMs: 10_000,
      describeError: String,
      env: clock.env,
    });
    poller.activate();
    await flush();
    await clock.setHidden(true);
    await clock.pass(30_000);
    assert.equal(calls, 1);
    await clock.setHidden(false);
    await clock.pass(0);
    assert.equal(calls, 2);
  });

  it("keeps the data and backs off when loading fails", async () => {
    const clock = fakeEnv();
    let fail = false;
    const poller = new Poller({
      load: async () => {
        if (fail) throw new Error("down");
        return "data";
      },
      intervalMs: 10_000,
      describeError: (err) => (err as Error).message,
      env: clock.env,
    });
    poller.activate();
    await flush();
    fail = true;
    await clock.pass(10_000);
    assert.deepEqual(poller.getState(), { data: "data", error: "down", loading: false });
    assert.equal(clock.wait(), 20_000);
  });

  it("tells nobody when the timer finds nothing new", async () => {
    const clock = fakeEnv();
    let answer = { rows: [{ id: 1 }] };
    let calls = 0;
    let fail = false;
    const poller = new Poller({
      load: async () => {
        calls += 1;
        if (fail) throw new Error("down");
        return structuredClone(answer);
      },
      intervalMs: 10_000,
      describeError: (err) => (err as Error).message,
      env: clock.env,
    });
    let told = 0;
    const seenLoading: boolean[] = [];
    poller.subscribe(() => {
      told += 1;
      seenLoading.push(poller.getState().loading);
    });
    poller.activate();
    await flush();
    assert.deepEqual(seenLoading, [true, false]);

    told = 0;
    const before = poller.getState();
    for (let i = 0; i < 5; i += 1) await clock.pass(10_000);
    assert.equal(calls, 6);
    assert.equal(told, 0);
    assert.equal(poller.getState(), before);

    // Real news, a problem and its end are each told once.
    answer = { rows: [{ id: 1 }, { id: 2 }] };
    await clock.pass(10_000);
    assert.equal(told, 1);
    fail = true;
    await clock.pass(10_000);
    assert.equal(told, 2);
    fail = false;
    await clock.pass(20_000);
    assert.equal(told, 3);
    assert.equal(poller.getState().error, null);
    assert.ok(seenLoading.slice(2).every((loading) => !loading));
  });

  it("shows that it is loading when somebody asks for a newer answer", async () => {
    const poller = new Poller({
      load: async () => "same",
      intervalMs: null,
      describeError: String,
      env: fakeEnv().env,
    });
    await poller.refresh();
    const seen: boolean[] = [];
    poller.subscribe(() => seen.push(poller.getState().loading));
    await poller.refresh();
    assert.deepEqual(seen, [true, false]);
  });

  it("ignores an answer that was overtaken by a newer one", async () => {
    const answers: Array<(value: string) => void> = [];
    const poller = new Poller({
      load: () => new Promise<string>((resolve) => answers.push(resolve)),
      intervalMs: null,
      describeError: String,
      env: fakeEnv().env,
    });
    void poller.refresh();
    void poller.refresh();
    answers[1]!("new");
    await flush();
    answers[0]!("old");
    await flush();
    assert.equal(poller.getState().data, "new");
  });
});
