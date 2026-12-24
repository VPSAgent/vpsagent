import {
  type ApprovalActionType,
  redactSecrets,
  redactStructuredValue,
  scrubSecretValuesFromText,
} from "@vpsagent/shared";
import { buildTaskApprovalPreview } from "./task-approvals.js";

function scrubStructuredSecrets(value: unknown, secrets: readonly string[]): unknown {
  if (secrets.length === 0) return value;
  if (typeof value === "string") return scrubSecretValuesFromText(value, secrets);
  if (Array.isArray(value)) return value.map((item) => scrubStructuredSecrets(item, secrets));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubStructuredSecrets(v, secrets);
    }
    return out;
  }
  return value;
}

const MAX_MCP_LOG_REPLY_BYTES = 48 * 1024;

export type JsonRpcId = string | number | null;

/** What an AI receives from a tool call. */
export interface McpToolResult {
  content: Array<{ type: string; text: string }>;
  isError: boolean;
}

export function jsonRpcResult(id: JsonRpcId, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

export function jsonRpcError(
  id: JsonRpcId,
  code: number,
  message: string,
) {
  return {
    jsonrpc: "2.0",
    id,
    error: { code, message: redactSecrets(message) },
  };
}

export function toolOk(data: unknown): McpToolResult {
  const safe = redactStructuredValue(data);
  return {
    content: [{ type: "text", text: JSON.stringify(safe) }],
    isError: false,
  };
}

export function toolErr(message: string): McpToolResult {
  return {
    content: [{ type: "text", text: redactSecrets(message) }],
    isError: true,
  };
}

/**
 * Builds a dedicated, safe approval preview for the dashboard UI so environment
 * values marked secret (regardless of key name) or deploy env values never leak.
 */
export function buildSafeApprovalPreview(
  action: ApprovalActionType,
  rawPayload: Record<string, unknown>,
  appSecretValues: readonly string[] = [],
): Record<string, unknown> {
  const preview = buildRawApprovalPreview(action, rawPayload);
  return scrubStructuredSecrets(preview, appSecretValues) as Record<string, unknown>;
}

function buildRawApprovalPreview(
  action: ApprovalActionType,
  rawPayload: Record<string, unknown>,
): Record<string, unknown> {
  if (action === "update_env") {
    const vars = Array.isArray(rawPayload.vars) ? rawPayload.vars : [];
    const safeVars = vars.map((entry) => {
      if (!entry || typeof entry !== "object") return entry;
      const item = entry as {
        key?: unknown;
        value?: unknown;
        isSecret?: unknown;
      };
      const key = String(item.key ?? "");
      const markedSecret = item.isSecret !== false;
      const rawVal = typeof item.value === "string" ? item.value : "";
      return {
        key,
        isSecret: markedSecret,
        value: markedSecret ? "[REDACTED]" : redactSecrets(rawVal),
      };
    });
    return {
      slug: rawPayload.slug,
      vars: safeVars,
      deleteKeys: Array.isArray(rawPayload.deleteKeys)
        ? rawPayload.deleteKeys
        : [],
    };
  }

  if (action === "deploy_app") {
    const copy = { ...rawPayload };
    if (copy.envVars && typeof copy.envVars === "object") {
      const maskedEnv: Record<string, string> = {};
      for (const key of Object.keys(copy.envVars as Record<string, unknown>)) {
        maskedEnv[key] = "[REDACTED]";
      }
      copy.envVars = maskedEnv;
    }
    return redactStructuredValue(copy) as Record<string, unknown>;
  }

  if (action === "create_preview") {
    const copy = { ...rawPayload };
    if (Array.isArray(copy.env)) {
      copy.env = copy.env.map((entry) => {
        if (!entry || typeof entry !== "object") return entry;
        const item = entry as {
          key?: unknown;
          value?: unknown;
          isSecret?: unknown;
        };
        const key = String(item.key ?? "");
        const markedSecret = item.isSecret !== false;
        const rawVal = typeof item.value === "string" ? item.value : "";
        return {
          key,
          isSecret: markedSecret,
          value: markedSecret ? "[REDACTED]" : redactSecrets(rawVal),
        };
      });
    }
    return redactStructuredValue(copy) as Record<string, unknown>;
  }

  if (action === "save_task") {
    return buildTaskApprovalPreview(rawPayload);
  }

  if (action === "delete_task" || action === "run_task") {
    return redactStructuredValue({
      slug: rawPayload.slug,
      task: rawPayload.name,
      command: rawPayload.command,
    }) as Record<string, unknown>;
  }

  if (action === "write_file") {
    const rawContent =
      typeof rawPayload.content === "string" ? rawPayload.content : "";
    const redactedContent = redactSecrets(rawContent);
    const preview =
      redactedContent.length > 500
        ? `${redactedContent.slice(0, 500)}... (${Buffer.byteLength(rawContent, "utf8")} bytes total)`
        : redactedContent;
    return {
      path: rawPayload.path,
      append: Boolean(rawPayload.append),
      createDirs: Boolean(rawPayload.createDirs),
      bytes: Buffer.byteLength(rawContent, "utf8"),
      contentPreview: preview,
    };
  }

  return redactStructuredValue(rawPayload) as Record<string, unknown>;
}

/**
 * Budgets the ACTUAL FINAL WIRE JSON-RPC RESPONSE bytes (including double JSON
 * escaping when `toolOk` serializes the text payload inside the JSON-RPC envelope),
 * keeping the newest lines and setting `truncated: true` if anything was trimmed.
 */
export function budgetWireLogsResponse(
  rpcId: JsonRpcId,
  slug: string,
  lines: string[],
  alreadyTruncated: boolean,
  maxWireBytes = MAX_MCP_LOG_REPLY_BYTES,
): { slug: string; lines: string[]; truncated: boolean } {
  const safeSlug = redactSecrets(slug);
  const safeLines = lines.map((line) => redactSecrets(line));
  const measureWireBytes = (
    candidateLines: string[],
    truncated: boolean,
  ): number =>
    Buffer.byteLength(
      JSON.stringify(
        jsonRpcResult(rpcId, {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                slug: safeSlug,
                lines: candidateLines,
                truncated,
              }),
            },
          ],
          isError: false,
        }),
      ),
      "utf8",
    );

  if (measureWireBytes(safeLines, alreadyTruncated) <= maxWireBytes) {
    return { slug: safeSlug, lines: safeLines, truncated: alreadyTruncated };
  }

  // Binary search for the largest suffix (newest lines) that fits within maxWireBytes
  let lo = 0;
  let hi = safeLines.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const slice = safeLines.slice(safeLines.length - mid);
    if (measureWireBytes(slice, true) <= maxWireBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  if (lo > 0) {
    return {
      slug: safeSlug,
      lines: safeLines.slice(safeLines.length - lo),
      truncated: true,
    };
  }

  // Even the single newest line exceeds the budget once JSON-escaped -> trim it safely
  const newest = safeLines.at(-1) ?? "";
  let charLo = 0;
  let charHi = newest.length;
  while (charLo < charHi) {
    const mid = Math.ceil((charLo + charHi) / 2);
    const trimmed = [`${newest.slice(0, mid)}...`];
    if (measureWireBytes(trimmed, true) <= maxWireBytes) {
      charLo = mid;
    } else {
      charHi = mid - 1;
    }
  }
  const finalLines = charLo > 0 ? [`${newest.slice(0, charLo)}...`] : [];
  if (measureWireBytes(finalLines, true) > maxWireBytes) {
    throw new Error(
      `Log response envelope exceeds maximum allowed wire budget (${maxWireBytes} bytes).`,
    );
  }
  return {
    slug: safeSlug,
    lines: finalLines,
    truncated: true,
  };
}
