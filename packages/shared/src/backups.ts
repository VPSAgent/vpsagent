import crypto from "node:crypto";
import { z } from "zod";
import { RecoveryPointDetailsSchema } from "./big-backups.js";

/** Only the origin and base path participate in path-style S3 requests. */
export function parseS3Endpoint(endpoint: string) {
  let url: URL;
  try {
    url = new URL(endpoint.trim().replace(/\/+$/, ""));
  } catch {
    throw new Error("Invalid backup storage endpoint URL.");
  }
  const basePath = url.pathname.replace(/\/+$/, "");
  return { url, basePath, canonical: url.origin + basePath };
}

// Keep the original key format so pre-normalization records can be matched
// using the endpoint spelling saved by the previous version.
export function backupStorageKeys(endpoint: string, bucket: string) {
  const hash = (parts: (string | null)[]) =>
    crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  return {
    destinationId: hash([endpoint, bucket]),
    cleanupKey: (prefix: string, slug: string | null) =>
      `backup_cleanup_${hash([endpoint, bucket, prefix, slug])}`,
  };
}

export const BACKUP_BUCKET_REGEX = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
export const BACKUP_PREFIX_REGEX = /^[a-zA-Z0-9._/-]{0,120}$/;
export const BACKUP_REGION_REGEX = /^[a-z0-9-]{1,32}$/;

export const BackupRunTriggerSchema = z.enum(["scheduled", "manual"]);
export type BackupRunTrigger = z.infer<typeof BackupRunTriggerSchema>;

export const BackupRunStatusSchema = z.enum([
  "running",
  "succeeded",
  "partial",
  "failed",
]);
export type BackupRunStatus = z.infer<typeof BackupRunStatusSchema>;

export const BackupStorageSettingsSchema = z.object({
  enabled: z.boolean(),
  endpoint: z.string(),
  region: z.string(),
  bucket: z.string(),
  prefix: z.string(),
  accessKeyId: z.string(),
  hasSecretAccessKey: z.boolean(),
  hasEncryptionKey: z.boolean(),
  scheduleHourUtc: z.number().int().min(0).max(23),
  retentionCount: z.number().int().min(1).max(30),
  lastRunAt: z.string().nullable(),
  lastRunStatus: z.enum(["succeeded", "partial", "failed"]).nullable(),
  lastRunSummary: z.string().nullable(),
  lastScheduledDateUtc: z.string().nullable(),
});
export type BackupStorageSettings = z.infer<typeof BackupStorageSettingsSchema>;

export const UpdateBackupStorageInputSchema = z
  .object({
    enabled: z.boolean().optional(),
    endpoint: z.string().trim().max(256).optional(),
    region: z
      .string()
      .trim()
      .max(32)
      .refine((v) => v === "" || BACKUP_REGION_REGEX.test(v), {
        message: "Region may only contain lowercase letters, numbers, and hyphens.",
      })
      .optional(),
    bucket: z
      .string()
      .trim()
      .max(63)
      .refine((v) => v === "" || BACKUP_BUCKET_REGEX.test(v), {
        message: "Bucket name must be 3-63 lowercase letters, numbers, dots, or hyphens.",
      })
      .optional(),
    prefix: z
      .string()
      .trim()
      .max(120)
      .refine((v) => BACKUP_PREFIX_REGEX.test(v) && !v.includes(".."), {
        message: "Path prefix contains unsupported characters.",
      })
      .optional(),
    accessKeyId: z.string().trim().max(128).optional(),
    secretAccessKey: z.string().trim().max(256).nullable().optional(),
    encryptionPassphrase: z.string().trim().min(12).max(256).optional(),
    scheduleHourUtc: z.number().int().min(0).max(23).optional(),
    retentionCount: z.number().int().min(1).max(30).optional(),
  })
  .strict();
export type UpdateBackupStorageInput = z.infer<
  typeof UpdateBackupStorageInputSchema
>;

export const RecoveryPointRecordSchema = z.object({
  id: z.string().min(1),
  slug: z.string().min(2).max(48),
  objectKey: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
  plaintextSha256: z.string().regex(/^[a-f0-9]{64}$/),
  includesPostgres: z.boolean(),
  trigger: BackupRunTriggerSchema,
  createdAt: z.string(),
  checkedAt: z.string().nullable(),
  checkResult: z.enum(["verified", "failed"]).nullable(),
  archived: z.boolean(),
  destinationId: z.string().nullable(),
  /** Only for the current format; see `RecoveryPointDetailsSchema`. */
  details: RecoveryPointDetailsSchema.nullable(),
});
export type RecoveryPointRecord = z.infer<typeof RecoveryPointRecordSchema>;

export const BackupRunRecordSchema = z.object({
  id: z.string().min(1),
  trigger: BackupRunTriggerSchema,
  status: BackupRunStatusSchema,
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  appsAttempted: z.number().int().nonnegative(),
  appsSucceeded: z.number().int().nonnegative(),
  appsFailed: z.number().int().nonnegative(),
  summary: z.string().nullable(),
});
export type BackupRunRecord = z.infer<typeof BackupRunRecordSchema>;
