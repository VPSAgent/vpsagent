import type { AllApprovalsResponse, AllAppsResponse, ApprovalRequest } from "../api/types";

/**
 * Rows in the combined lists come from other servers. One that was broken into could send
 * anything, so every field the pages rely on is checked before it is shown.
 */

const APPROVAL_STATES = ["pending", "approved", "rejected", "executed", "failed"];
const RISKS = ["low", "medium", "high"];

type Fields = Record<string, unknown>;
const isObject = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const areTexts = (row: Fields, keys: readonly string[]) =>
  keys.every((key) => typeof row[key] === "string");
const areTextsOrEmpty = (row: Fields, keys: readonly string[]) =>
  keys.every((key) => row[key] === undefined || row[key] === null || typeof row[key] === "string");

function isApp(row: unknown): boolean {
  return (
    isObject(row) &&
    areTexts(row, ["serverId", "serverName", "slug", "name", "status", "updatedAt"]) &&
    areTextsOrEmpty(row, ["domain", "previewOfSlug"]) &&
    (row["extraDomains"] === undefined ||
      (Array.isArray(row["extraDomains"]) &&
        row["extraDomains"].every((extra) => isObject(extra) && areTexts(extra, ["domain"]))))
  );
}

const isApproval = (row: unknown) =>
  isRequest(row) && areTexts(row as unknown as Fields, ["serverId", "serverName"]);

/** One request, no matter which server it is from. */
export function isRequest(row: unknown): row is ApprovalRequest {
  if (!isObject(row)) return false;
  const review = row["executionReview"];
  return (
    areTexts(row, [
      "id",
      "action",
      "summary",
      "requestedBy",
      "createdAt",
    ]) &&
    areTextsOrEmpty(row, ["targetSlug", "resultSummary", "decidedAt", "expiresAt"]) &&
    APPROVAL_STATES.includes(row["status"] as string) &&
    RISKS.includes(row["riskLevel"] as string) &&
    isObject(row["payload"]) &&
    (review === undefined ||
      review === null ||
      (isObject(review) &&
        areTexts(review, ["kind", "label", "text", "payloadSha256"]) &&
        areTextsOrEmpty(review, ["path", "cwd", "service", "schedule"])))
  );
}

/** Servers that sent something unreadable. The pages say so instead of hiding it. */
interface Checked {
  unreadable: string[];
}
export type AllApps = AllAppsResponse & Checked;
export type AllApprovals = AllApprovalsResponse & Checked;

function split<T extends { serverId: string; serverName: string }>(
  rows: readonly T[],
  servers: AllAppsResponse["servers"],
  isReadable: (row: unknown) => boolean,
): { rows: T[]; unreadable: string[] } {
  const good: T[] = [];
  const bad = new Set<string>();
  for (const row of rows) {
    if (isReadable(row)) good.push(row);
    else bad.add(row?.serverId);
  }
  return {
    rows: good,
    unreadable: servers.filter((s) => bad.has(s.serverId)).map((s) => s.serverName),
  };
}

export function readableApps(data: AllAppsResponse): AllApps {
  const { rows, unreadable } = split(data.apps, data.servers, isApp);
  return { ...data, apps: rows, unreadable };
}

/**
 * Shows a decision in the list. The answer comes from the server that ran it, so it is
 * checked like a row, and it can never say that it belongs to another server.
 */
export function withDecision(
  data: AllApprovals,
  serverId: string,
  decided: ApprovalRequest,
): AllApprovals {
  if (!isRequest(decided)) return data;
  const approvals = data.approvals.map((row) =>
    row.serverId === serverId && row.id === decided.id
      ? { ...row, ...decided, serverId: row.serverId, serverName: row.serverName }
      : row,
  );
  return {
    ...data,
    approvals,
    pendingApprovals: approvals.filter((row) => row.status === "pending").length,
  };
}

export function readableApprovals(data: AllApprovalsResponse): AllApprovals {
  const { rows, unreadable } = split(data.approvals, data.servers, isApproval);
  return {
    ...data,
    approvals: rows,
    pendingApprovals: rows.filter((row) => row.status === "pending").length,
    unreadable,
  };
}
