import type { AppRecord } from "../api";

const RESERVED_SLUGS = new Set([
  "core",
  "vpsagent",
  "vps-os",
  "caddy",
  "api",
  "dashboard",
  "agent",
  "system",
  "root",
  "admin",
]);

function normalizeSlugCandidate(raw: string): string {
  let cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  if (cleaned.length < 2) {
    cleaned = `${cleaned || "my"}-app`;
  }
  return cleaned;
}

/** A free short ID for a new app, based on its repository name. */
export function pickUnusedSlug(
  rawRepoName: string,
  owner: string | null,
  existingApps: AppRecord[],
): string {
  const taken = new Set(existingApps.map((a) => a.slug.toLowerCase()));
  const isAvailable = (cand: string) =>
    cand.length >= 2 && !RESERVED_SLUGS.has(cand) && !taken.has(cand);

  const base = normalizeSlugCandidate(rawRepoName);
  if (isAvailable(base)) return base;

  if (owner) {
    const withOwner = normalizeSlugCandidate(`${owner}-${rawRepoName}`);
    if (isAvailable(withOwner)) return withOwner;
  }

  for (let i = 2; i <= 99; i++) {
    const suffix = `-${i}`;
    const candidate = `${base.slice(0, 48 - suffix.length).replace(/-+$/g, "")}${suffix}`;
    if (isAvailable(candidate)) return candidate;
  }
  return base;
}
