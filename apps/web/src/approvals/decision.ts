/** What is known about a decision that did not come back normally. */
export type DecisionFailure =
  /** It never reached the server. */
  | "not-sent"
  /** It may or may not have run. Never send it again without looking first. */
  | "unknown"
  /** The server answered with a refusal. */
  | "refused";

/** Reads the outcome from an error. Only a real answer from the API counts as certain. */
export function classifyDecisionFailure(err: unknown): DecisionFailure {
  const { status, code } = err as { status?: unknown; code?: unknown };
  if (typeof status !== "number") return "unknown";
  // Only the main server's own "not sent" answers carry a code with 503.
  if (status === 503 && typeof code === "string") return "not-sent";
  return status === 502 || status === 503 || status === 504 ? "unknown" : "refused";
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
