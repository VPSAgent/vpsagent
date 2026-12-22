import { useCallback, useRef, useState, type ReactNode } from "react";
import type { ApprovalRequest, DeploymentRecord, ServerApi } from "../api";
import { errorMessage } from "../errors";
import type { ApprovalItem } from "./ApprovalBoard";
import { classifyDecisionFailure, type DecisionFailure } from "./decision";

export interface DecisionProblem {
  kind: DecisionFailure;
  text: ReactNode;
}

export interface Decisions {
  busy: ReadonlyMap<string, "approve" | "reject" | "check">;
  problems: ReadonlyMap<string, DecisionProblem>;
  decide: (item: ApprovalItem, approve: boolean) => Promise<void>;
  /** Only reads. An uncertain decision is never sent again by itself. */
  checkAgain: (item: ApprovalItem) => Promise<void>;
}

function describeProblem(kind: DecisionFailure, item: ApprovalItem, err: unknown): string {
  const server = item.serverName ?? "the server";
  if (kind === "not-sent") {
    if ((err as { code?: unknown }).code === "server_busy") {
      return `${item.serverName ?? "The server"} is busy right now. Nothing was changed. Try again in a moment.`;
    }
    return `${item.serverName ?? "The server"} was not reachable. Nothing was changed. Try again when it is back.`;
  }
  if (kind === "unknown") {
    return `The connection to ${server} was lost while sending your decision. It may or may not have gone through. Check what happened before you decide again.`;
  }
  return errorMessage(err, "That did not work.");
}

function describeFoundOut(item: ApprovalItem, status: ApprovalRequest["status"]): string {
  const start = `The connection was lost for a moment, but ${item.serverName ?? "the server"} answered now: `;
  if (status === "rejected") return `${start}the request was rejected.`;
  if (status === "failed") return `${start}it was approved, but it failed. See “Recently decided”.`;
  return `${start}it was approved.`;
}

/** Sends decisions to the server that owns the request and keeps track of what is certain. */
export function useDecisions({
  apiFor,
  onDecided,
  refresh,
  onDone,
  onFoundOut,
}: {
  apiFor: (serverId: string) => ServerApi;
  onDecided: (item: ApprovalItem, request: ApprovalRequest) => void;
  /** Loads the list again. */
  refresh: () => Promise<void>;
  onDone: (
    item: ApprovalItem,
    result: { approved: boolean; summary: string; deployment?: DeploymentRecord },
  ) => void;
  /** An uncertain decision turned out to have arrived. */
  onFoundOut: (text: string) => void;
}): Decisions {
  const [busy, setBusy] = useState<Decisions["busy"]>(new Map());
  const [problems, setProblems] = useState<Decisions["problems"]>(new Map());
  const running = useRef(new Set<string>());

  const setProblem = useCallback((key: string, problem: DecisionProblem | null) => {
    setProblems((prev) => {
      const next = new Map(prev);
      if (problem) next.set(key, problem);
      else next.delete(key);
      return next;
    });
  }, []);

  /** Runs one task per request at a time, so a double click cannot send it twice. */
  const run = async (
    key: string,
    kind: "approve" | "reject" | "check",
    task: () => Promise<void>,
  ) => {
    if (running.current.has(key)) return;
    running.current.add(key);
    setBusy((prev) => new Map(prev).set(key, kind));
    try {
      await task();
    } finally {
      running.current.delete(key);
      setBusy((prev) => {
        const next = new Map(prev);
        next.delete(key);
        return next;
      });
    }
  };

  /** Asks the server itself; the combined list may still show an older answer. Only reads. */
  const lookUp = async (item: ApprovalItem): Promise<"settled" | "waiting"> => {
    const { approvals } = await apiFor(item.serverId).listApprovals();
    const now = approvals.find((a) => a.id === item.request.id);
    if (!now || now.status === "pending") return "waiting";
    onDecided(item, now);
    setProblem(item.key, null);
    onFoundOut(describeFoundOut(item, now.status));
    return "settled";
  };

  const decide = (item: ApprovalItem, approve: boolean) =>
    run(item.key, approve ? "approve" : "reject", async () => {
      const { request } = item;
      const api = apiFor(item.serverId);
      setProblem(item.key, null);
      try {
        if (approve) {
          const res = await api.approveRequest(
            request.id,
            undefined,
            true,
            request.executionReview?.payloadSha256,
          );
          onDecided(item, res.approval);
          onDone(item, { approved: true, summary: res.summary, deployment: res.deployment });
        } else {
          onDecided(item, (await api.rejectRequest(request.id)).approval);
          onDone(item, { approved: false, summary: request.summary });
        }
      } catch (err) {
        const kind = classifyDecisionFailure(err);
        setProblem(item.key, { kind, text: describeProblem(kind, item, err) });
        // Look once. If that is not enough, the owner decides when to look again.
        if (kind === "unknown") await lookUp(item).catch(() => {});
      }
      await refresh();
    });

  const checkAgain = (item: ApprovalItem) =>
    run(item.key, "check", async () => {
      const server = item.serverName ?? "The server";
      try {
        if ((await lookUp(item)) === "waiting") {
          setProblem(item.key, {
            kind: "not-sent",
            text: `${server} says this request is still waiting. Your decision did not arrive, so you can decide again.`,
          });
        }
        await refresh();
      } catch {
        setProblem(item.key, {
          kind: "unknown",
          text: `${server} cannot be asked right now. Your decision may or may not have gone through. Check again when it is reachable.`,
        });
      }
    });

  return { busy, problems, decide, checkAgain };
}
