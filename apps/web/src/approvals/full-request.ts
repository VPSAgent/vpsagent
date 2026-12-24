import type { ApprovalProof, ApprovalRequest } from "../api/types";
import { isRequest } from "../data/readable-rows.ts";

/** What is known about the complete text of a request that a list shows shortened. */
export type FullRead =
  | { state: "loading" }
  | { state: "failed"; text: string }
  /** `shown` marks the list row it was opened from, see `listMark`. */
  | { state: "ready"; request: ApprovalRequest; shown: string };

const SHA256 = /^[0-9a-f]{64}$/i;

/** Changes when anything the owner decides about changes in the list. */
export function listMark(request: ApprovalRequest): string {
  const { action, targetSlug, summary, payload, riskLevel, createdAt, executionReview } = request;
  return JSON.stringify([
    action,
    targetSlug,
    summary,
    payload,
    riskLevel,
    createdAt,
    executionReview?.text,
    executionReview?.payloadSha256,
  ]);
}

/** Null when the answer is not the complete text of this very request. */
export function checkFullRequest(
  answer: unknown,
  listed: ApprovalRequest,
): ApprovalRequest | null {
  if (!isRequest(answer)) return null;
  if (
    answer.id !== listed.id ||
    answer.action !== listed.action ||
    answer.createdAt !== listed.createdAt
  ) {
    return null;
  }
  if (answer.status !== "pending") return answer;
  if (answer.truncated !== false) return null;
  const review = answer.executionReview;
  return review && !SHA256.test(review.payloadSha256) ? null : answer;
}

/**
 * What to send with "Approve", so the server can tell that the owner saw everything.
 * "unread" means the complete text must be opened first.
 */
export function approvalProof(
  listed: ApprovalRequest,
  full: ApprovalRequest | null,
  mustRead: boolean,
): ApprovalProof | null | "unread" {
  if (full) {
    return full.executionReview
      ? { expectedPayloadSha256: full.executionReview.payloadSha256 }
      : { reviewedInFull: true };
  }
  if (mustRead || listed.truncated) return "unread";
  if (!listed.executionReview) return null;
  const { payloadSha256 } = listed.executionReview;
  return SHA256.test(payloadSha256) ? { expectedPayloadSha256: payloadSha256 } : "unread";
}

/**
 * A detail as text. Lists and objects from other servers arrive as one line of JSON; they
 * are spread over several lines, but only if that hides nothing (such as a repeated name).
 */
export function detailText(value: unknown): string {
  if (value === null || value === undefined) return "–";
  if (typeof value === "object") return JSON.stringify(value, null, 2);
  const text = String(value);
  if (!/^\s*[[{]/.test(text)) return text;
  try {
    const parsed: unknown = JSON.parse(text);
    return JSON.stringify(parsed) === text ? JSON.stringify(parsed, null, 2) : text;
  } catch {
    return text;
  }
}

// Characters that are invisible or change the reading direction. They can make a command
// look different from what it does.
const HIDDEN =
  // oxlint-disable-next-line no-control-regex -- finding these characters is the point
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\u{e0000}-\u{e007f}]/gu;

/** Makes hidden characters visible, for example "⟨U+202E⟩". */
export function showHidden(text: string): string {
  return text.replace(
    HIDDEN,
    (c) => `⟨U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩`,
  );
}

/** "1 line, 84 characters" or "412 lines, 14.2 KB". */
export function describeSize(text: string): string {
  const lines = text.split("\n").length;
  const size =
    text.length < 1000
      ? `${text.length} ${text.length === 1 ? "character" : "characters"}`
      : `${(new TextEncoder().encode(text).length / 1024).toFixed(1)} KB`;
  return `${lines} ${lines === 1 ? "line" : "lines"}, ${size}`;
}
