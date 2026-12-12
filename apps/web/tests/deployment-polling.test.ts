import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  adaptivePollDelay,
  createDeploymentPollGuard,
  createDeploymentPollTimer,
} from "../src/deployment-polling.ts";

describe("Deployment polling guard", () => {
  it("ignores a delayed 'building' reply from an earlier poll after a newer poll reports 'succeeded'", () => {
    const guard = createDeploymentPollGuard();
    guard.setTrackedId("dep_rebuild_1");

    // Effect instance #1 fires poll #1 (delayed in flight)
    const seq1 = guard.beginPoll("dep_rebuild_1");
    // Drawer switch / restart triggers poll #2 for the SAME deployment ID
    const seq2 = guard.beginPoll("dep_rebuild_1");

    let displayedStatus = "building";
    let notice: string | null = null;

    // Newer poll #2 returns terminal "succeeded" first
    if (guard.canApplyReply("dep_rebuild_1", seq2)) {
      guard.markTerminal("dep_rebuild_1");
      displayedStatus = "succeeded";
    }
    assert.equal(displayedStatus, "succeeded");

    // Delayed poll #1 finally arrives with stale "building"
    if (guard.canApplyReply("dep_rebuild_1", seq1)) {
      displayedStatus = "building";
    }
    assert.equal(
      displayedStatus,
      "succeeded",
      "stale poll reply must never restore 'building' after 'succeeded'",
    );

    // Poll #2's async completion work finishes cleanly
    if (guard.canFinishTerminal("dep_rebuild_1", seq2)) {
      notice = "demo is live";
    }
    assert.equal(notice, "demo is live");
  });

  it("completes terminal notice and missing-env handoff after a slow refresh, unless unmounted or switched", async () => {
    const guard = createDeploymentPollGuard();
    guard.setTrackedId("dep_git_1");

    const seq = guard.beginPoll("dep_git_1");
    assert.equal(guard.canApplyReply("dep_git_1", seq), true);
    guard.markTerminal("dep_git_1");

    // Simulate slow Overview refresh after polling interval has already stopped
    await new Promise((resolve) => setTimeout(resolve, 25));

    let notice: string | null = null;
    let openedEnvFor: string | null = null;
    if (guard.canFinishTerminal("dep_git_1", seq)) {
      notice = "git-app finished deploying";
      openedEnvFor = "git-app";
    }
    assert.equal(notice, "git-app finished deploying");
    assert.equal(openedEnvFor, "git-app");

    // Switching to another deployment or unmounting cancels any older completion
    const seqOther = guard.beginPoll("dep_git_2");
    guard.markTerminal("dep_git_2");
    guard.setTrackedId("dep_git_3");
    assert.equal(guard.canFinishTerminal("dep_git_2", seqOther), false);

    const seqUnmount = guard.beginPoll("dep_git_3");
    guard.markTerminal("dep_git_3");
    guard.setMounted(false);
    assert.equal(guard.canFinishTerminal("dep_git_3", seqUnmount), false);
  });
});

describe("adaptive poll backoff", () => {
  it("polls 1.5s for the first 15s, 3s up to 60s, then 5s", () => {
    assert.equal(adaptivePollDelay(0), 1_500);
    assert.equal(adaptivePollDelay(14_999), 1_500);
    assert.equal(adaptivePollDelay(15_000), 3_000);
    assert.equal(adaptivePollDelay(59_999), 3_000);
    assert.equal(adaptivePollDelay(60_000), 5_000);
    assert.equal(adaptivePollDelay(3_600_000), 5_000);
    // Defensive: negative and non-finite elapsed values never break the buckets.
    assert.equal(adaptivePollDelay(-500), 1_500);
    assert.equal(adaptivePollDelay(Number.NaN), 5_000);
  });
});

describe("deployment poll timer", () => {
  function fakeClock(start = 1_000_000) {
    let now = start;
    const pending = new Map<number, { cb: () => void; delay: number }>();
    let nextHandle = 1;
    return {
      now: () => now,
      advance(ms: number) {
        now += ms;
      },
      setTimeoutFn: (cb: () => void, delayMs: number) => {
        const handle = nextHandle++;
        pending.set(handle, { cb, delay: delayMs });
        return handle;
      },
      clearTimeoutFn: (handle: unknown) => {
        pending.delete(handle as number);
      },
      /** Fires the single pending timeout, returning its scheduled delay. */
      fireNext(): number {
        assert.equal(pending.size, 1, "exactly one timeout should be pending");
        const [handle, entry] = pending.entries().next().value as [
          number,
          { cb: () => void; delay: number },
        ];
        pending.delete(handle);
        entry.cb();
        return entry.delay;
      },
      pendingCount: () => pending.size,
    };
  }

  it("schedules recursive timeouts with growing delays as the deployment ages", () => {
    const clock = fakeClock();
    let ticks = 0;
    const timer = createDeploymentPollTimer(() => {
      ticks += 1;
    }, clock);
    timer.start();
    assert.equal(timer.isRunning(), true);

    // Delays are computed when each timeout is scheduled (based on the
    // deployment's age at that moment), so they lag one tick behind `advance`.
    assert.equal(clock.fireNext(), 1_500); // scheduled at elapsed 0
    assert.equal(ticks, 1);

    clock.advance(10_000);
    assert.equal(clock.fireNext(), 1_500); // scheduled at elapsed 0
    assert.equal(ticks, 2);

    clock.advance(10_000);
    assert.equal(clock.fireNext(), 1_500); // scheduled at elapsed 10s
    assert.equal(ticks, 3);

    clock.advance(45_000);
    assert.equal(clock.fireNext(), 3_000); // scheduled at elapsed 20s
    assert.equal(ticks, 4);

    assert.equal(clock.fireNext(), 5_000); // scheduled at elapsed 65s
    assert.equal(ticks, 5);

    timer.stop();
    assert.equal(timer.isRunning(), false);
    assert.equal(clock.pendingCount(), 0, "stop() clears the pending timeout");
  });

  it("reset() restarts the backoff at the fast interval (new deployment)", () => {
    const clock = fakeClock();
    let ticks = 0;
    const timer = createDeploymentPollTimer(() => {
      ticks += 1;
    }, clock);
    timer.start();
    clock.advance(120_000);
    assert.equal(clock.fireNext(), 1_500); // scheduled at elapsed 0
    assert.equal(ticks, 1);
    // The tick scheduled the next timeout at elapsed 120s -> slow bucket.
    assert.equal(clock.fireNext(), 5_000);
    assert.equal(ticks, 2);
    timer.reset();
    // reset() reschedules immediately, so the pending timeout is fast again.
    assert.equal(clock.fireNext(), 1_500);
    assert.equal(ticks, 3);
    timer.stop();
  });

  it("stop() inside a tick prevents further scheduling (terminal state)", () => {
    const clock = fakeClock();
    const timer = createDeploymentPollTimer(() => {
      timer.stop();
    }, clock);
    timer.start();
    clock.fireNext();
    assert.equal(clock.pendingCount(), 0, "no further timeout after stop() in tick");
    assert.equal(timer.isRunning(), false);
  });

  it("start() is idempotent while running", () => {
    const clock = fakeClock();
    const timer = createDeploymentPollTimer(() => {}, clock);
    timer.start();
    timer.start();
    assert.equal(clock.pendingCount(), 1, "start() must not stack duplicate timers");
    timer.stop();
  });
});
