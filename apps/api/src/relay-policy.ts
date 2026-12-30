/**
 * Default-deny list of dashboard actions the main server may run on a managed server.
 * Checked on both sides; the managed server's answer is the one that counts.
 */

const ID = "[A-Za-z0-9._~-]+";
const rule = (methods: string, path: string) => ({
  methods: methods.split(" "),
  pattern: new RegExp(`^/api/${path}$`),
});

/** Direct downloads are streamed files, which the relay does not carry. */
const DENIED = [new RegExp(`^/api/apps/${ID}/backup$`)];

const ALLOWED = [
  rule("GET", "(overview|metrics|performance|audit)"),
  rule("GET", "capacity/(summary|admission)"),
  rule("POST", "capacity/admission(/reconcile)?"),
  rule("GET POST PUT PATCH DELETE", `apps(/${ID})*`),
  rule("GET", `deployments(/${ID})?`),
  rule("GET", `approvals(/${ID})?`),
  rule("POST", `approvals/${ID}/(approve|reject)`),
  rule("GET POST DELETE", `git(/${ID})+`),
  rule("GET PUT", "notifications"),
  rule("POST", "notifications/test"),
  rule("POST", "setup/(apps-base-domain|tls-recheck)"),
  rule("GET", "tailscale/status"),
  rule("GET", "system/restart/status"),
  rule("POST", "system/(restart|shutdown)"),
  rule("GET", "system/wake-card"),
  rule("GET", "system/update/status"),
  rule("POST", "system/update/(check|apply)"),
  rule("GET PUT", "system/backups/settings"),
  rule("GET", "system/backups/runs"),
  rule("POST", "system/backups/(test|run)"),
];

/**
 * No API path needs escaping, so any `%`, `\`, empty, `.` or `..` segment is refused
 * outright instead of being decoded and compared.
 */
export function isRelayAllowed(method: string, pathWithQuery: string): boolean {
  const path = pathWithQuery.split("?", 1)[0]!;
  const segments = path.split("/").slice(1);
  if (
    !path.startsWith("/api/") ||
    segments.some((s) => !/^[A-Za-z0-9._~-]+$/.test(s) || /^\.+$/.test(s))
  ) {
    return false;
  }
  return (
    !DENIED.some((pattern) => pattern.test(path)) &&
    ALLOWED.some((r) => r.methods.includes(method) && r.pattern.test(path))
  );
}
