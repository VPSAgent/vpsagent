import type { ApprovalRequest } from "../api/types";
import { isRequest } from "../data/readable-rows.ts";

/** What is known about a decision that did not come back normally. */
export type DecisionFailure =
  /** It never reached the server. */
  | "not-sent"
  /** It may or may not have run. Never send it again without looking first. */
  | "unknown"
  /** The server wants proof that the whole request was read. Nothing was changed. */
  | "read-first"
  /** The server answered with a refusal. */
  | "refused";

/** Reads the outcome from an error. Only a real answer from the API counts as certain. */
export function classifyDecisionFailure(err: unknown): DecisionFailure {
  const { status, code } = err as { status?: unknown; code?: unknown };
  if (typeof status !== "number") return "unknown";
  if (code === "full_review_required") return "read-first";
  // Only the main server's own "not sent" answers carry a code with 503.
  if (status === 503 && typeof code === "string") return "not-sent";
  return status === 502 || status === 503 || status === 504 ? "unknown" : "refused";
}

/** The request as it is now, when it was approved but the work itself failed. */
export function decidedInError(err: unknown, id: string): ApprovalRequest | null {
  const approval = (err as { body?: { approval?: unknown } | null }).body?.approval;
  return isRequest(approval) && approval.id === id && approval.status !== "pending"
    ? approval
    : null;
}

/**
 * Plain words for a refusal. `over` means the request can no longer be decided, so its card
 * disappears and the message has to be shown somewhere else.
 */
export function describeRefusal(
  err: unknown,
  server: string,
): { text: string; over: boolean; changed?: boolean } | null {
  const { status, code } = err as { status?: unknown; code?: unknown };
  const message = err instanceof Error ? err.message : "";
  if (code === "watch_only") {
    return {
      text: `${server} can only be watched from here, so nothing was changed. Decide on its own dashboard, or turn on management there.`,
      over: false,
    };
  }
  if (code === "unknown_server") {
    return { text: `${server} is no longer connected. Nothing was changed.`, over: true };
  }
  if (code === "request_too_large") {
    return { text: "This request is too large to send. Nothing was changed.", over: false };
  }
  if (typeof code === "string") return null;
  if (status === 404) {
    return {
      text: "This request does not exist any more. Nothing was changed.",
      over: true,
    };
  }
  if (/pass expired/i.test(message)) {
    return {
      text: "The AI access key that asked for this has expired, so the request was cancelled. Nothing was changed.",
      over: true,
    };
  }
  if (/\brevoked\b/i.test(message)) {
    return {
      text: "The AI access key that asked for this was turned off, so the request was cancelled. Nothing was changed.",
      over: true,
    };
  }
  if (/\bexpired\b/i.test(message)) {
    return {
      text: "This request waited too long and has expired. Nothing was changed. If you still want it, let your AI ask again.",
      over: true,
    };
  }
  if (/\balready "/i.test(message)) {
    return { text: "This request was already decided. See “Recently decided”.", over: true };
  }
  if (/mismatch/i.test(message)) {
    return {
      text: "This request is not the same as the one you read, so nothing was changed. Read it again before you decide.",
      over: false,
      changed: true,
    };
  }
  return null;
}

/** Can this request be decided now, and if not, why? */
export function decisionBlocker(server: {
  name: string;
  connection: string;
  dataState?: "ok" | "stale" | "unavailable";
}): string | null {
  if (server.connection !== "connected" || server.dataState === "unavailable") {
    return `${server.name} is not reachable, so nothing can be decided now. You can approve or reject when it is back.`;
  }
  if (server.dataState === "stale") {
    return `${server.name} is not answering right now, so this may be out of date. The buttons come back by themselves.`;
  }
  return null;
}
