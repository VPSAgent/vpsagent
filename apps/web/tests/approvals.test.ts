import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ApprovalRequest } from "../src/api/types.ts";
import {
  classifyDecisionFailure,
  decidedInError,
  describeRefusal,
} from "../src/approvals/decision.ts";
import {
  approvalProof,
  checkFullRequest,
  describeSize,
  detailText,
  listMark,
  showHidden,
} from "../src/approvals/full-request.ts";

const SHA = "b".repeat(64);
const review = (o: object = {}) => ({
  kind: "file_write",
  label: "File",
  text: "all of it",
  payloadSha256: SHA,
  ...o,
});
const request = (o: object = {}) =>
  ({
    id: "a1",
    action: "write_file",
    targetSlug: "shop",
    summary: "Write a file",
    requestedBy: "AI",
    createdAt: "2026-01-01T00:00:00Z",
    status: "pending",
    riskLevel: "high",
    payload: {},
    truncated: false,
    ...o,
  }) as unknown as ApprovalRequest;

describe("a request that the list shows shortened", () => {
  const cut = request({ truncated: true, executionReview: review({ payloadSha256: "" }) });

  it("cannot be approved before the full request was opened", () => {
    assert.equal(approvalProof(cut, null, false), "unread");
    assert.equal(approvalProof(request({ truncated: true }), null, false), "unread");
    // The server asked for it, although the list did not mark it.
    assert.equal(approvalProof(request(), null, true), "unread");
    // No checksum means there is nothing to prove what was read.
    assert.equal(
      approvalProof(request({ executionReview: review({ payloadSha256: "" }) }), null, false),
      "unread",
    );
  });

  it("is approved with proof of the full text", () => {
    const full = request({ executionReview: review() });
    assert.deepEqual(approvalProof(cut, full, false), { expectedPayloadSha256: SHA });
    assert.deepEqual(approvalProof(cut, request(), true), { reviewedInFull: true });
  });

  it("only claims it was read in full when there is no checksum to send", () => {
    // Only a detail was cut: the checksum in the list is right, but must come from the full one.
    const cutDetail = request({ truncated: true, executionReview: review() });
    assert.equal(approvalProof(cutDetail, null, false), "unread");
    for (const listed of [cut, cutDetail, request({ truncated: true })]) {
      const proof = approvalProof(listed, request({ executionReview: review() }), false);
      assert.deepEqual(proof, { expectedPayloadSha256: SHA });
    }
  });

  it("does not get in the way of short requests", () => {
    assert.equal(approvalProof(request(), null, false), null);
    assert.deepEqual(approvalProof(request({ executionReview: review() }), null, false), {
      expectedPayloadSha256: SHA,
    });
  });

  it("only accepts the complete text of the same request", () => {
    const full = request({ executionReview: review() });
    assert.equal(checkFullRequest(full, cut), full);
    for (const wrong of [
      null,
      request({ id: "a2" }),
      request({ action: "delete_app" }),
      request({ createdAt: "2026-01-02T00:00:00Z" }),
      request({ truncated: true }),
      request({ truncated: undefined }),
      request({ executionReview: review({ payloadSha256: "" }) }),
    ]) {
      assert.equal(checkFullRequest(wrong, cut), null);
    }
    const decided = request({ status: "rejected" });
    assert.equal(checkFullRequest(decided, cut), decided);
  });

  it("must be read again when the list shows something else", () => {
    assert.equal(listMark(cut), listMark({ ...cut }));
    assert.notEqual(listMark(cut), listMark({ ...cut, payload: { a: 1 } }));
    assert.notEqual(listMark(cut), listMark({ ...cut, summary: "Other" }));
  });
});

describe("showing the text of a request", () => {
  it("spreads JSON from other servers over lines, without hiding anything", () => {
    assert.equal(detailText('{"PORT":"80","A":[1]}'), '{\n  "PORT": "80",\n  "A": [\n    1\n  ]\n}');
    // Reading this as JSON would drop the first value.
    assert.equal(detailText('{"a":1,"a":2}'), '{"a":1,"a":2}');
    assert.equal(detailText("[not json"), "[not json");
    assert.equal(detailText(null), "–");
    assert.equal(detailText(false), "false");
  });

  it("shows characters that could disguise a command", () => {
    assert.equal(showHidden("rm \u202Etxt\u200B"), "rm ⟨U+202E⟩txt⟨U+200B⟩");
    assert.equal(showHidden("a\tb\nCafé 日本 👍"), "a\tb\nCafé 日本 👍");
  });

  it("describes the size", () => {
    assert.equal(describeSize("x"), "1 line, 1 character");
    assert.equal(describeSize("ab\ncd"), "2 lines, 5 characters");
    assert.equal(describeSize("x".repeat(2048)), "1 line, 2.0 KB");
  });
});

describe("a refused decision", () => {
  const error = (status: number, message: string, code?: string, body?: unknown) =>
    Object.assign(new Error(message), { status, code: code ?? null, body: body ?? null });

  it("asks to read first when the server wants that", () => {
    assert.equal(classifyDecisionFailure(error(409, "x", "full_review_required")), "read-first");
  });

  it("is explained in plain words, and says whether the card goes", () => {
    const over = (err: Error) => describeRefusal(err, "Paris")?.over;
    assert.equal(over(error(409, "AI pass revoked.")), true);
    assert.equal(over(error(409, "Approval request has expired.")), true);
    assert.equal(over(error(409, 'Approval request is already "approved".')), true);
    assert.equal(over(error(404, "Not found")), true);
    assert.equal(over(error(409, "x", "watch_only")), false);
    assert.equal(describeRefusal(error(409, "Payload hash mismatch."), "Paris")?.changed, true);
    assert.equal(describeRefusal(error(500, "Disk is full"), "Paris"), null);
  });

  it("knows when it was approved but the work failed", () => {
    const failed = request({ status: "failed" });
    const withBody = (approval: unknown) => error(502, "x", undefined, { approval });
    assert.equal(decidedInError(withBody(failed), "a1"), failed);
    assert.equal(decidedInError(withBody(failed), "a2"), null);
    assert.equal(decidedInError(withBody(request()), "a1"), null);
    assert.equal(decidedInError(new Error("x"), "a1"), null);
  });
});
