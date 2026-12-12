import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createDeploymentPollGuard } from "../src/deployment-polling.ts";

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
