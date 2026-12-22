import { useCallback, useRef, useState } from "react";
import type { ApprovalRequest, DeploymentRecord, ServerApi } from "../api";
import { errorMessage } from "../errors";
import type { ApprovalItem } from "./ApprovalBoard";
import {
  classifyDecisionFailure,
  decidedInError,
  describeRefusal,
  type DecisionFailure,
} from "./decision";
import { approvalProof, checkFullRequest, listMark, type FullRead } from "./full-request";

export interface DecisionProblem {
  kind: DecisionFailure;
  text: string;
}

export interface Decisions {
  busy: ReadonlyMap<string, "approve" | "reject" | "check">;
  problems: ReadonlyMap<string, DecisionProblem>;
  decide: (item: ApprovalItem, approve: boolean) => Promise<void>;
  /** Only reads. An uncertain decision is never sent again by itself. */
  checkAgain: (item: ApprovalItem) => Promise<void>;
  /** The complete text of a shortened request, once it was opened. */
  fullRead: (item: ApprovalItem) => FullRead | null;
  /** True while a request must be opened in full before it can be approved. */
  isUnread: (item: ApprovalItem) => boolean;
  openFull: (item: ApprovalItem) => Promise<void>;
}

/** A small map in state, with one stable function to change one entry. */
function useEntries<T>(): [ReadonlyMap<string, T>, (key: string, value: T | null) => void] {
  const [entries, setEntries] = useState<ReadonlyMap<string, T>>(new Map());
  const set = useCallback((key: string, value: T | null) => {
    setEntries((prev) => {
      if (value === null && !prev.has(key)) return prev;
      const next = new Map(prev);
      if (value === null) next.delete(key);
      else next.set(key, value);
      return next;
    });
  }, []);
  return [entries, set];
}

const nameOf = (item: ApprovalItem) => item.serverName ?? "The server";

function describeProblem(kind: DecisionFailure, item: ApprovalItem, err: unknown): string {
  const { code } = err as { code?: unknown };
  if (kind === "not-sent") {
    if (code === "server_busy") {
      return `${nameOf(item)} is busy right now. Nothing was changed. Try again in a moment.`;
    }
    if (code === "no_longer_allowed") {
      return `${nameOf(item)} may no longer be managed from here. Nothing was changed.`;
    }
    return `${nameOf(item)} was not reachable. Nothing was changed. Try again when it is back.`;
  }
  if (kind === "read-first") {
    return "This request is longer than what you see here. Read all of it before you approve. Nothing was changed.";
  }
  if (kind === "unknown") {
    return `The connection to ${item.serverName ?? "the server"} was lost while sending your decision. It may or may not have gone through. Check what happened before you decide again.`;
  }
  return errorMessage(err, "That did not work.");
}

function describeFoundOut(item: ApprovalItem, status: ApprovalRequest["status"]): string {
  const start = `The connection was lost for a moment, but ${item.serverName ?? "the server"} answered now: `;
  if (status === "rejected") return `${start}the request was rejected.`;
  if (status === "failed") return `${start}it was approved, but it failed. See “Recently decided”.`;
  return `${start}it was approved.`;
}

const isGone = (err: unknown) =>
  (err as { status?: unknown }).status === 404 && !(err as { code?: unknown }).code;

/** Sends decisions to the server that owns the request and keeps track of what is certain. */
export function useDecisions({
  apiFor,
  onDecided,
  refresh,
  onDone,
  tell,
}: {
  apiFor: (serverId: string) => ServerApi;
  onDecided: (item: ApprovalItem, request: ApprovalRequest) => void;
  /** Loads the list again. */
  refresh: () => Promise<void>;
  onDone: (
    item: ApprovalItem,
    result: { approved: boolean; summary: string; deployment?: DeploymentRecord },
  ) => void;
  /** Shows a message above the page, for requests whose card is about to disappear. */
  tell: (tone: "ok" | "bad", text: string) => void;
}): Decisions {
  const [busy, setBusy] = useEntries<"approve" | "reject" | "check">();
  const [problems, setProblem] = useEntries<DecisionProblem>();
  const [reads, setRead] = useEntries<FullRead>();
  /** Requests the server refused to approve unread, although the list did not say so. */
  const [mustRead, setMustRead] = useEntries<true>();
  const running = useRef(new Set<string>());

  /** Runs one task per request at a time, so a double click cannot send it twice. */
  const run = async (
    key: string,
    kind: "approve" | "reject" | "check",
    task: () => Promise<void>,
  ) => {
    if (running.current.has(key)) return;
    running.current.add(key);
    setBusy(key, kind);
    try {
      await task();
    } finally {
      running.current.delete(key);
      setBusy(key, null);
    }
  };

  /** The full text counts only while the list still shows the same request. */
  const fullRead = (item: ApprovalItem): FullRead | null => {
    const read = reads.get(item.key) ?? null;
    return read?.state === "ready" && read.shown !== listMark(item.request) ? null : read;
  };
  const proofFor = (item: ApprovalItem) => {
    const read = fullRead(item);
    return approvalProof(
      item.request,
      read?.state === "ready" ? read.request : null,
      mustRead.has(item.key),
    );
  };

  /** Asks the server itself; the combined list may still show an older answer. Only reads. */
  const lookUp = async (item: ApprovalItem): Promise<"settled" | "waiting"> => {
    let answer: unknown;
    try {
      answer = (await apiFor(item.serverId).getApproval(item.request.id)).approval;
    } catch (err) {
      if (!isGone(err)) throw err;
      setProblem(item.key, null);
      tell("bad", `${nameOf(item)} does not have this request any more. Look at Activity to see what happened.`);
      return "settled";
    }
    const now = checkFullRequest(answer, item.request);
    if (!now) throw new Error("Unreadable answer.");
    if (now.status === "pending") return "waiting";
    onDecided(item, now);
    setProblem(item.key, null);
    tell(now.status === "failed" ? "bad" : "ok", describeFoundOut(item, now.status));
    return "settled";
  };

  const handleFailure = async (item: ApprovalItem, err: unknown) => {
    const { key, request } = item;
    const decided = decidedInError(err, request.id);
    if (decided) {
      onDecided(item, decided);
      const summary = errorMessage(err, "See “Recently decided”.");
      tell("bad", `Approved${item.serverName ? ` on ${item.serverName}` : ""}, but it failed: ${summary}`);
      return;
    }
    const kind = classifyDecisionFailure(err);
    const refusal = kind === "refused" ? describeRefusal(err, nameOf(item)) : null;
    if (refusal?.over) {
      tell("bad", item.serverName ? `${item.serverName}: ${refusal.text}` : refusal.text);
      return;
    }
    if (kind === "read-first" || refusal?.changed) {
      setRead(key, null);
      setMustRead(key, true);
    }
    setProblem(key, { kind, text: refusal?.text ?? describeProblem(kind, item, err) });
    // Look once. If that is not enough, the owner decides when to look again.
    if (kind === "unknown") await lookUp(item).catch(() => {});
  };

  const decide = (item: ApprovalItem, approve: boolean) =>
    run(item.key, approve ? "approve" : "reject", async () => {
      const { request } = item;
      const api = apiFor(item.serverId);
      const proof = approve ? proofFor(item) : null;
      if (proof === "unread") return;
      setProblem(item.key, null);
      try {
        if (approve) {
          const res = await api.approveRequest(request.id, proof);
          onDecided(item, res.approval);
          onDone(item, { approved: true, summary: res.summary, deployment: res.deployment });
        } else {
          onDecided(item, (await api.rejectRequest(request.id)).approval);
          onDone(item, { approved: false, summary: request.summary });
        }
        setRead(item.key, null);
      } catch (err) {
        await handleFailure(item, err);
      }
      await refresh();
    });

  const checkAgain = (item: ApprovalItem) =>
    run(item.key, "check", async () => {
      try {
        if ((await lookUp(item)) === "waiting") {
          setProblem(item.key, {
            kind: "not-sent",
            text: `${nameOf(item)} says this request is still waiting. Your decision did not arrive, so you can decide again.`,
          });
        }
        await refresh();
      } catch {
        setProblem(item.key, {
          kind: "unknown",
          text: `${nameOf(item)} cannot be asked right now. Your decision may or may not have gone through. Check again when it is reachable.`,
        });
      }
    });

  const openFull = async (item: ApprovalItem) => {
    const { key, request } = item;
    if (reads.get(key)?.state === "loading") return;
    setRead(key, { state: "loading" });
    try {
      const { approval } = await apiFor(item.serverId).getApproval(request.id);
      const full = checkFullRequest(approval, request);
      if (!full) {
        setRead(key, {
          state: "failed",
          text: `${nameOf(item)} did not send the complete request. Try again, or reject it if this keeps happening.`,
        });
        return;
      }
      if (full.status === "pending") {
        setProblem(key, null);
        setRead(key, { state: "ready", request: full, shown: listMark(request) });
        return;
      }
      setRead(key, null);
      onDecided(item, full);
      tell("bad", "This request was already decided in the meantime. See “Recently decided”.");
      await refresh();
    } catch (err) {
      if (isGone(err)) {
        setRead(key, null);
        tell("bad", "This request does not exist any more. Nothing was changed.");
        await refresh();
        return;
      }
      const kind = classifyDecisionFailure(err);
      setRead(key, {
        state: "failed",
        text:
          kind === "refused"
            ? (describeRefusal(err, nameOf(item))?.text ?? errorMessage(err, "Could not load the full request."))
            : `${nameOf(item)} did not answer, so the full request cannot be shown. Try again in a moment.`,
      });
    }
  };

  return {
    busy,
    problems,
    decide,
    checkAgain,
    fullRead,
    isUnread: (item) => proofFor(item) === "unread",
    openFull,
  };
}
