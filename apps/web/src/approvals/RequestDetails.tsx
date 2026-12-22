import type { ApprovalExecutionReview } from "../api";

function formatValue(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

const KNOWN_LABELS: Record<string, string> = {
  slug: "App",
  cwd: "Folder",
  env: "Settings",
  repoUrl: "Repository",
  ttlMinutes: "Minutes",
};

/** "buildCommand" becomes "Build command". The value itself is never changed. */
function plainLabel(key: string): string {
  if (Object.hasOwn(KNOWN_LABELS, key)) return KNOWN_LABELS[key]!;
  const words = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The exact request, as a readable list instead of raw JSON. */
export function RequestDetails({
  payload,
  executionReview,
}: {
  payload: Record<string, unknown>;
  executionReview?: ApprovalExecutionReview;
}) {
  const hiddenKeys = new Set<string>();
  if (executionReview) {
    if (
      executionReview.kind === "host_command" ||
      executionReview.kind === "app_command" ||
      executionReview.kind === "container_command"
    ) {
      hiddenKeys.add("command");
    } else if (executionReview.kind === "file_write") {
      hiddenKeys.add("contentPreview");
      hiddenKeys.add("content");
    }
  }
  const entries = Object.entries(payload ?? {}).filter(
    ([key]) => !hiddenKeys.has(key),
  );
  if (entries.length === 0 && !executionReview) return null;

  return (
    <div className="space-y-3">
      {executionReview && (
        <div className="space-y-2">
          {executionReview.containsPossibleSecrets && (
            <div className="rounded-[8px] border border-warn-line bg-warn-soft px-3.5 py-2.5 text-[13px] text-warn">
              This request contains text that looks like a password, API key, or
              secret value. Review every character below carefully before
              approving — the exact unedited text shown here will run on your
              server.
            </div>
          )}
          <div className="rounded-[8px] bg-well border border-line overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-3.5 py-2 text-[12px] text-subtle">
              <span className="font-medium text-fg-2">
                {executionReview.label}
              </span>
              <span
                className="font-mono text-[12px] text-subtle"
                title={`SHA-256: ${executionReview.payloadSha256}`}
              >
                sha256:{executionReview.payloadSha256.slice(0, 12)}
              </span>
            </div>
            <pre className="max-h-96 overflow-y-auto px-3.5 py-3 font-mono text-[13px] text-fg-2 whitespace-pre-wrap wrap-anywhere select-text">
              {executionReview.text}
            </pre>
          </div>
        </div>
      )}

      {entries.length > 0 && (
        <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-1.5 rounded-[8px] bg-well border border-line px-4 py-3 text-[13px]">
          {entries.map(([key, value]) => (
            <div key={key} className="contents">
              <dt className="text-muted" title={key}>{plainLabel(key)}</dt>
              <dd className="font-mono text-fg-2 wrap-anywhere">
                {formatValue(value)}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}
