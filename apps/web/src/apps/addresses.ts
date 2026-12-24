import type { AppRecord, ExtraDomain } from "../api/types";

/** The server accepts no more than this many next to the main address. */
export const MAX_EXTRA_ADDRESSES = 10;

/** Every web address of an app, the main one first. */
export function appAddresses(app: Pick<AppRecord, "domain" | "extraDomains">): string[] {
  return app.domain ? [app.domain, ...(app.extraDomains ?? []).map((extra) => extra.domain)] : [];
}

/** People paste whole links. Only the name between "https://" and the first "/" counts. */
export function cleanAddress(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "");
}

/** What the form sends, or the reason it cannot be saved yet. Empty lines are left out. */
export function readAddressForm(
  mainText: string,
  extraRows: readonly ExtraDomain[],
): { domain: string | null; extraDomains: ExtraDomain[] } | { problem: string } {
  const domain = cleanAddress(mainText);
  const extraDomains = extraRows
    .map(({ domain: text, redirect }) => ({ domain: cleanAddress(text), redirect }))
    .filter((extra) => extra.domain);
  if (!domain && extraDomains.length > 0) {
    return { problem: "Enter the main address first. The other addresses belong to it." };
  }
  const all = [domain, ...extraDomains.map((extra) => extra.domain)];
  const twice = all.find((address, index) => all.indexOf(address) !== index);
  if (twice) return { problem: `${twice} is in the list twice.` };
  return { domain: domain || null, extraDomains };
}
