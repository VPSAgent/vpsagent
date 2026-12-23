import {
  type ApprovalExecutionReview,
  type ApprovalRequest,
  type ApprovalStatus,
  type RegistryStore,
  redactSecrets,
} from "@vpsagent/shared";

import { buildTaskReview } from "./task-approvals.js";

/** Longest command, file or detail shown in a list; the full request is loaded on its own. */
const MAX_LISTED_REVIEW_BYTES = 1_500;
const MAX_LISTED_PAYLOAD_BYTES = 2_000;
const MAX_LISTED_PAYLOAD_KEYS = 12;
/** Stays below what the main server accepts from one server (`MAX_LIST_BYTES`). */
const MAX_LIST_JSON_BYTES = 480 * 1024;

/** One request as the owner sees it. */
export interface OwnerApproval extends ApprovalRequest {
  executionReview?: ApprovalExecutionReview;
  /**
   * True when a command, file or detail was cut. `executionReview.payloadSha256` is then empty.
   * Approving needs that checksum from the full request, or `reviewedInFull` if it has none.
   */
  truncated: boolean;
}

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");

/** How many characters of `text` fit in `maxBytes` of JSON. */
function fittingLength(text: string, maxBytes: number): number {
  let bytes = 2;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 10 || code === 34 || code === 92) bytes += 2;
    else if (code < 32) bytes += 6;
    else bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
    if (bytes > maxBytes) return i;
  }
  return text.length;
}

const CUT_NOTE = "\n… [shortened: open the full request to read the rest]";
const CUT_NOTE_BYTES = jsonBytes(CUT_NOTE);

/** Cuts text to a size in JSON and says so at the end. Text that fits is returned unchanged. */
export function shortenText(text: string, maxBytes: number): string {
  if (fittingLength(text, maxBytes) === text.length) return text;
  return text.slice(0, fittingLength(text, maxBytes - CUT_NOTE_BYTES)) + CUT_NOTE;
}

function shortenPayload(payload: Record<string, unknown>): Record<string, unknown> {
  if (jsonBytes(payload) <= MAX_LISTED_PAYLOAD_BYTES) return payload;
  const entries = Object.entries(payload);
  const shown = entries.slice(0, MAX_LISTED_PAYLOAD_KEYS);
  // 80 bytes for the key, so the result fits and is not cut again on the main server.
  const perValue = Math.floor(MAX_LISTED_PAYLOAD_BYTES / shown.length) - 80;
  return Object.fromEntries(
    shown.map(([key, value]) => [
      key.slice(0, 64),
      typeof value === "string" || (typeof value === "object" && value !== null)
        ? shortenText(typeof value === "string" ? value : JSON.stringify(value), perValue)
        : value,
    ]),
  );
}

/** Bounds one request for a list and marks it when anything was cut. */
export function shortenApproval<
  T extends {
    payload: Record<string, unknown>;
    executionReview?: ApprovalExecutionReview | undefined;
    truncated?: boolean | undefined;
  },
>(approval: T): T & { truncated: boolean } {
  const payload = shortenPayload(approval.payload);
  const review = approval.executionReview;
  const text = review ? shortenText(review.text, MAX_LISTED_REVIEW_BYTES) : "";
  const truncated =
    approval.truncated === true || payload !== approval.payload || text !== (review?.text ?? "");
  return {
    ...approval,
    payload,
    ...(review && truncated ? { executionReview: { ...review, text, payloadSha256: "" } } : {}),
    truncated,
  };
}

/** The full request, or null when it does not exist. */
export function getOwnerApproval(store: RegistryStore, id: string): OwnerApproval | null {
  const approval = store.getApproval(id);
  return approval && { ...withReview(store, approval), truncated: false };
}

/**
 * Whether approving without a checksum must be refused, because lists show this request
 * shortened. `reviewedInFull` is only enough for a request that has no checksum to send.
 */
export function needsFullReview(
  store: RegistryStore,
  id: string,
  reviewedInFull: boolean,
): boolean {
  const approval = store.getApproval(id);
  if (approval?.status !== "pending") return false;
  const { truncated, executionReview } = shortenApproval(withReview(store, approval));
  return truncated && !(reviewedInFull && !executionReview);
}

/** Waiting requests and recent decisions, small enough to poll and to pass between servers. */
export function listOwnerApprovals(
  store: RegistryStore,
  status?: ApprovalStatus,
): { approvals: OwnerApproval[]; pendingApprovals: number } {
  const rows = status
    ? store.listApprovals({ status, limit: 100 })
    : listApprovalsWithPending(store);
  const shortened = rows.map((approval) => shortenApproval(withReview(store, approval)));
  let bytes = 0;
  const kept = new Set<string>();
  // Room for waiting requests first; what does not fit is old history.
  for (const isPendingTurn of [true, false]) {
    for (const approval of shortened) {
      if ((approval.status === "pending") !== isPendingTurn) continue;
      bytes += jsonBytes(approval) + 1;
      if (bytes > MAX_LIST_JSON_BYTES) break;
      kept.add(approval.id);
    }
  }
  return {
    approvals: shortened.filter((approval) => kept.has(approval.id)),
    pendingApprovals: store.countPendingApprovals(),
  };
}

function withReview(
  store: RegistryStore,
  approval: ApprovalRequest,
): ApprovalRequest & { executionReview?: ApprovalExecutionReview } {
  const executionReview = buildOwnerApprovalExecutionReview(store, approval);
  return executionReview ? { ...approval, executionReview } : approval;
}

function listApprovalsWithPending(store: RegistryStore): ApprovalRequest[] {
  const pending = store.listApprovals({ status: "pending", limit: 50 });
  const recent = store.listApprovals({ limit: 100 });
  const seenIds = new Set(recent.map((a) => a.id));
  return [...pending.filter((a) => !seenIds.has(a.id)), ...recent];
}

function buildOwnerApprovalExecutionReview(
  store: RegistryStore,
  approval: ApprovalRequest,
): ApprovalExecutionReview | undefined {
  if (approval.status !== "pending") {
    return undefined;
  }
  let peeked: { payload: Record<string, unknown>; sha256: string } | null = null;
  try {
    peeked = store.peekApprovalExecutionPayload(approval.id);
  } catch {
    return undefined;
  }
  if (!peeked) {
    return undefined;
  }
  const raw = peeked.payload;

  if (approval.action === "run_host_command") {
    const text = typeof raw.command === "string" ? raw.command : "";
    return {
      kind: "host_command",
      label: "Exact host command that will run",
      text,
      cwd: typeof raw.cwd === "string" ? raw.cwd : null,
      containsPossibleSecrets: redactSecrets(text) !== text,
      payloadSha256: peeked.sha256,
    };
  }

  if (approval.action === "exec_in_app") {
    const text = typeof raw.command === "string" ? raw.command : "";
    return {
      kind: "app_command",
      label: "Exact container command that will run",
      text,
      service: typeof raw.service === "string" ? raw.service : "app",
      containsPossibleSecrets: redactSecrets(text) !== text,
      payloadSha256: peeked.sha256,
    };
  }

  if (approval.action === "save_task" || approval.action === "run_task") {
    return buildTaskReview(approval.action, raw, peeked.sha256);
  }

  if (approval.action === "write_file") {
    const text = typeof raw.content === "string" ? raw.content : "";
    return {
      kind: "file_write",
      label: raw.append
        ? "Exact content that will be appended"
        : "Exact file content that will be written",
      text,
      path: typeof raw.path === "string" ? raw.path : "",
      append: Boolean(raw.append),
      createDirs: Boolean(raw.createDirs),
      bytes: Buffer.byteLength(text, "utf8"),
      containsPossibleSecrets: redactSecrets(text) !== text,
      payloadSha256: peeked.sha256,
    };
  }

  if (approval.action === "deploy_app" && raw.command !== undefined) {
    const text =
      typeof raw.command === "string"
        ? raw.command
        : Array.isArray(raw.command) && raw.command.length > 0
          ? JSON.stringify(raw.command)
          : "";
    if (text) {
      return {
        kind: "container_command",
        label: "Exact container command that will run",
        text,
        containsPossibleSecrets: redactSecrets(text) !== text,
        payloadSha256: peeked.sha256,
      };
    }
  }

  return undefined;
}
