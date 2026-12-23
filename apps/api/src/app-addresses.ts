import type { ExtraDomain } from "@vpsagent/shared";

/** Summaries are limited to 500 characters, and one address can have 253. */
const MAX_LISTED_CHARS = 300;

/** The extra web addresses of an app in one line, for approvals and the activity list. */
export function describeExtraDomains(extraDomains: readonly ExtraDomain[]): string {
  const listed = extraDomains
    .map(({ domain, redirect }) => (redirect ? `${domain} (forwards to it)` : domain))
    .join(", ");
  return listed.length <= MAX_LISTED_CHARS
    ? listed
    : `${extraDomains.length} more web address${extraDomains.length === 1 ? "" : "es"}`;
}
