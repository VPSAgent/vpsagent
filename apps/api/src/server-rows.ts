import { z } from "zod";
import {
  AppSourceTypeSchema,
  AppStatusSchema,
  ApprovalExecutionReviewSchema,
  ApprovalStatusSchema,
  CompanionServiceTypeSchema,
  MAX_EXTRA_DOMAINS,
  McpTokenScopeSchema,
  RiskLevelSchema,
} from "@vpsagent/shared";
import { shortenApproval } from "./approval-list.js";

/**
 * What the main server accepts from a managed server's lists. A hacked server can send
 * anything, so every value has a type and a size, and unknown fields are dropped.
 */

/** Hostile JSON can take over 20 times its size in memory, so this is checked before parsing. */
const MAX_LIST_BYTES = 512 * 1024;
const MAX_APPS = 500;
const MAX_APPROVALS = 200;

const text = (max: number) => z.string().max(max);
const nullable = (max: number) => text(max).nullable().default(null);
/** Checks the length first: zod would otherwise report a problem for each of 100,000 items. */
const shortArray = <T extends z.ZodType>(item: T, max: number) =>
  z
    .custom<unknown[]>((value) => Array.isArray(value) && value.length <= max)
    .pipe(z.array(item));

const AppRow = z.object({
  slug: text(64).min(1),
  name: text(200),
  sourceType: AppSourceTypeSchema,
  image: nullable(500),
  gitRepoUrl: nullable(1_000),
  gitBranch: nullable(255),
  dockerfilePath: text(500).default("Dockerfile"),
  domain: nullable(253),
  /** Missing when that server's version only knows one address per app. */
  extraDomains: shortArray(
    z.object({ domain: text(253), redirect: z.boolean() }),
    MAX_EXTRA_DOMAINS,
  ).optional(),
  /** Missing when that server's version has no passwords for apps. */
  passwordProtected: z.boolean().optional(),
  folderPath: text(1_000),
  internalPort: z.number(),
  probeHttp: z.boolean().default(true),
  probePath: text(255).default("/"),
  status: AppStatusSchema,
  /** Missing when that server's version has no sleeping apps. */
  sleep: z
    .object({
      afterHours: z.number().nullable(),
      asleepSince: nullable(40),
      lastVisitAt: nullable(40),
      wakesLastDay: z.number(),
      cannotSleepBecause: nullable(300),
    })
    .optional(),
  cpuLimit: text(16),
  memoryLimitMb: z.number(),
  companions: shortArray(
    z.object({
      type: CompanionServiceTypeSchema,
      version: text(32).optional(),
      envKey: text(64).optional(),
    }),
    20,
  ).default([]),
  lastCommitSha: nullable(64),
  detectedRuntime: nullable(48),
  envExampleKeys: shortArray(text(128), 500).default([]),
  gitCredentialId: nullable(64),
  webhookEnabled: z.boolean().default(false),
  webhookLastTriggeredAt: nullable(40),
  previousCommitSha: nullable(64),
  previousImage: nullable(500),
  rollbackAvailable: z.boolean().default(false),
  previewOfSlug: nullable(64),
  previewBranch: nullable(255),
  previewExpiresAt: nullable(40),
  runtimeOptions: z
    .object({
      template: nullable(64),
      runAsUser: nullable(23),
      dataMountTarget: nullable(64),
      mountWorkspace: z.boolean().default(false),
      pidsLimit: z.number().nullable().default(null),
      shmSizeMb: z.number().nullable().default(null),
      gpu: z.boolean().default(false),
    })
    .optional(),
  createdAt: text(40),
  updatedAt: text(40),
});

/** Nested details become text, which is also how the dashboard shows them. */
const FlatPayload = z
  .custom<Record<string, unknown>>(
    (value) => typeof value === "object" && value !== null && !Array.isArray(value),
  )
  .transform((payload) =>
    Object.fromEntries(
      Object.entries(payload).map(([key, value]) => [
        key,
        typeof value === "object" && value !== null ? JSON.stringify(value) : value,
      ]),
    ),
  );

const ApprovalRow = z
  .object({
    id: text(64).min(1),
    action: text(64),
    targetSlug: nullable(64),
    summary: text(1_000),
    payload: FlatPayload,
    requestedBy: text(200),
    tokenId: nullable(200),
    tokenScope: McpTokenScopeSchema,
    status: ApprovalStatusSchema,
    riskLevel: RiskLevelSchema,
    decidedBy: nullable(200),
    decisionNote: nullable(1_000),
    resultSummary: nullable(1_000),
    createdAt: text(40),
    decidedAt: nullable(40),
    executedAt: nullable(40),
    expiresAt: nullable(40),
    executionReview: ApprovalExecutionReviewSchema.extend({
      label: text(200),
      path: text(4_096).optional(),
      cwd: text(4_096).nullable().optional(),
      service: text(64).optional(),
      schedule: text(400).optional(),
      payloadSha256: text(64),
    }).optional(),
    truncated: z.boolean(),
  })
  // Cut here too, whatever that server says about it.
  .transform((row) => shortenApproval(row));

const PendingCount = z.number().int().min(0).max(100_000);

export interface ServerList {
  rows: Array<Record<string, unknown>>;
  pendingApprovals: number;
  /** Size as JSON. */
  bytes: number;
}

export type ListKind = "apps" | "approvals";

/**
 * Null when anything is wrong. One bad row fails the whole list, because leaving it out
 * would hide an app or a waiting request from the owner.
 */
export function readServerList(kind: ListKind, body: string): ServerList | null {
  if (Buffer.byteLength(body, "utf8") > MAX_LIST_BYTES) return null;
  try {
    const parsed = JSON.parse(body) as Record<string, unknown> | null;
    const raw = parsed?.[kind];
    if (!Array.isArray(raw) || raw.length > (kind === "apps" ? MAX_APPS : MAX_APPROVALS)) {
      return null;
    }
    const schema = kind === "apps" ? AppRow : ApprovalRow;
    // One at a time, so the first bad row ends the work.
    const rows = raw.map((row) => schema.parse(row));
    const pendingApprovals =
      kind === "approvals" ? PendingCount.parse(parsed?.pendingApprovals) : 0;
    const json = JSON.stringify(rows);
    // A fresh copy: cut strings would otherwise keep the whole original text in memory.
    return { rows: JSON.parse(json), pendingApprovals, bytes: json.length };
  } catch {
    return null;
  }
}
