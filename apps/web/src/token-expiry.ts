export interface ExpiringTokenLike {
  revokedAt: string | null;
  expiresAt: string | null;
}

/**
 * Computes `serverNow - clientNow` in ms so browser clock skew (e.g. a laptop
 * clock running ahead of the VPS) never marks a server-active pass as expired
 * or hides its "Turn off" button.
 */
export function computeServerTimeOffsetMs(
  serverNowIso: string | null | undefined,
  clientNowMs = Date.now(),
): number {
  if (!serverNowIso) return 0;
  const parsed = Date.parse(serverNowIso);
  return Number.isFinite(parsed) ? parsed - clientNowMs : 0;
}

export function isMcpTokenActive(
  token: ExpiringTokenLike,
  serverTimeOffsetMs = 0,
  clientNowMs = Date.now(),
): boolean {
  if (token.revokedAt) return false;
  if (!token.expiresAt) return true;
  const expiresAtMs = Date.parse(token.expiresAt);
  if (!Number.isFinite(expiresAtMs)) return true;
  return expiresAtMs > clientNowMs + serverTimeOffsetMs;
}

export function msUntilNextTokenExpiry(
  tokens: readonly ExpiringTokenLike[],
  serverTimeOffsetMs = 0,
  clientNowMs = Date.now(),
): number | null {
  const effectiveNowMs = clientNowMs + serverTimeOffsetMs;
  let earliest = Infinity;
  for (const token of tokens) {
    if (token.revokedAt || !token.expiresAt) continue;
    const exp = Date.parse(token.expiresAt);
    if (Number.isFinite(exp) && exp > effectiveNowMs && exp < earliest) {
      earliest = exp;
    }
  }
  if (!Number.isFinite(earliest)) return null;
  return Math.max(0, earliest - effectiveNowMs);
}
