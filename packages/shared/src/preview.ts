import crypto from "node:crypto";
import { validateAppSlug } from "./safety.js";

export const DEFAULT_PREVIEW_TTL_HOURS = 24;
export const MIN_PREVIEW_TTL_HOURS = 1;
export const MAX_PREVIEW_TTL_HOURS = 168; // 7 days

/**
 * Generates a deterministic, URL-safe preview app slug from a parent app slug and Git branch.
 * Example: parent "my-blog", branch "feat/new-header" -> "my-blog-p-feat-new-header-a1b2"
 * Always fits within the 48-char app slug limit and passes `validateAppSlug`.
 */
export function buildPreviewSlug(parentSlug: string, branch: string): string {
  const safeParent = validateAppSlug(parentSlug);
  const trimmedBranch = branch.trim();
  if (!trimmedBranch) {
    throw new Error("Preview branch name cannot be empty.");
  }
  const hash = crypto
    .createHash("sha256")
    .update(`${safeParent}:${trimmedBranch}`, "utf8")
    .digest("hex")
    .slice(0, 4);

  const sanitizedBranch = trimmedBranch
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

  // Reserve room for "-p-" (3) + "-" (1) + hash (4) = 8 chars; max slug length is 48
  const parentPart = safeParent.slice(0, 22).replace(/-+$/g, "") || "app";
  const maxBranchLen = Math.max(0, 48 - parentPart.length - 8);
  const branchPart = sanitizedBranch.slice(0, maxBranchLen).replace(/-+$/g, "");

  const candidate = branchPart
    ? `${parentPart}-p-${branchPart}-${hash}`
    : `${parentPart}-p-${hash}`;

  return validateAppSlug(candidate);
}

export function clampPreviewTtlHours(ttlHours?: number | null): number {
  if (ttlHours === undefined || ttlHours === null || !Number.isFinite(ttlHours)) {
    return DEFAULT_PREVIEW_TTL_HOURS;
  }
  return Math.min(
    MAX_PREVIEW_TTL_HOURS,
    Math.max(MIN_PREVIEW_TTL_HOURS, Math.round(ttlHours)),
  );
}

export function computePreviewExpiryIso(
  ttlHours?: number | null,
  fromMs = Date.now(),
): string {
  const hours = clampPreviewTtlHours(ttlHours);
  return new Date(fromMs + hours * 60 * 60 * 1000).toISOString();
}

export function isPreviewExpired(
  previewExpiresAt: string | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (!previewExpiresAt) return false;
  const expMs = Date.parse(previewExpiresAt);
  if (!Number.isFinite(expMs)) return false;
  return expMs <= nowMs;
}
