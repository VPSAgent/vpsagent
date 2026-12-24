/**
 * The only `/api/*` paths that answer without the owner's sign-in. Every other path, also one
 * that is added later and forgotten here, is refused with 401 by the check in `app.ts`.
 *
 * Add a path only when it has its own protection, and say which one.
 */
const PUBLIC_PATHS: ReadonlySet<string> = new Set([
  // Alive or not, for the installer and the container health check. Has no secrets.
  "/api/health",
  // Tells the dashboard whether to show setup, sign-in or the app.
  "/api/auth/session",
  // Signing in: rate limited, and checks the password (and then the 2FA code) itself.
  "/api/auth/login",
  "/api/auth/login/verify-2fa",
  // Only clears the browser's own cookie, also when the session has already ended.
  "/api/auth/logout",
  // First setup, before there is an owner: needs the one-time setup token.
  "/api/setup/claim",
  // Installer on the server itself: local listener only (`requireLocal`).
  "/api/setup/link",
  // Installer on the server itself: local listener, unclaimed, setup token (`requireInstaller`).
  "/api/setup/join",
  "/api/setup/join/status",
]);

const PUBLIC_PREFIXES: readonly string[] = [
  // GitHub push deliveries: HMAC signature (`X-Hub-Signature-256`).
  "/api/webhooks/",
  // Messages from managed servers: Ed25519 signature or one-time join code.
  "/api/fleet/ingress/",
];

export function isPublicApiPath(path: string): boolean {
  return PUBLIC_PATHS.has(path) || PUBLIC_PREFIXES.some((prefix) => path.startsWith(prefix));
}
