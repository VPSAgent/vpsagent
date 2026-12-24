import type { ApprovalExecutionReview, ApprovalRequest } from "../api";
import { detailText, showHidden } from "./full-request";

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

function reviewTitle({ kind, append, label }: ApprovalExecutionReview): string {
  if (kind === "host_command") return "This exact command will run on the server";
  if (kind === "app_command") return "This exact command will run inside the app";
  if (kind === "container_command") return "The app will start with this exact command";
  if (kind !== "file_write") return label;
  return append
    ? "This exact text will be added to the end of the file"
    : "This exact text will be the new content of the file";
}

/** Details that belong to the exact text and are shown above it. */
function reviewFacts(review: ApprovalExecutionReview): Array<[key: string, value: string]> {
  const facts: Array<[string, string | null | undefined]> = [
    ["path", review.path],
    ["cwd", review.cwd],
    ["service", review.service],
    ["when", review.schedule],
  ];
  return facts.filter((fact): fact is [string, string] => Boolean(fact[1]));
}
const FACT_LABELS: Record<string, string> = {
  path: "File",
  cwd: "In folder",
  service: "Part of the app",
  when: "When",
};

/** The exact request, as a readable list instead of raw JSON. */
export function RequestDetails({ request }: { request: ApprovalRequest }) {
  const { executionReview: review } = request;
  const facts = review ? reviewFacts(review) : [];
  const hidden = new Set(
    review?.kind === "file_write" ? ["content", "contentPreview"] : review ? ["command"] : [],
  );
  if (review?.schedule) for (const key of ["schedule", "timeLimit"]) hidden.add(key);
  const entries = Object.entries(request.payload ?? {}).filter(
    ([key, value]) => !hidden.has(key) && !facts.some(([k, v]) => k === key && v === value),
  );
  if (entries.length === 0 && !review) return null;

  return (
    <div className="space-y-3">
      {review?.containsPossibleSecrets && (
        <p className="rounded-[8px] border border-warn-line bg-warn-soft px-3.5 py-2.5 text-[13px] text-warn">
          This text contains something that looks like a password or key. Read it carefully: it
          will be used exactly as shown.
        </p>
      )}
      {review && (
        <div className="overflow-hidden rounded-[8px] border border-line bg-well">
          <div className="space-y-1 border-b border-line px-3.5 py-2 text-[13px] text-muted">
            <p className="font-medium text-fg-2">{reviewTitle(review)}</p>
            {facts.map(([key, value]) => (
              <p key={key}>
                {FACT_LABELS[key]}{" "}
                <span className="font-mono text-fg-2 wrap-anywhere">{showHidden(value)}</span>
              </p>
            ))}
          </div>
          <pre
            tabIndex={0}
            aria-label={reviewTitle(review)}
            className="max-h-[60vh] overflow-y-auto px-3.5 py-3 font-mono text-[13px] text-fg-2 whitespace-pre-wrap wrap-anywhere select-text"
          >
            {showHidden(review.text)}
          </pre>
        </div>
      )}

      {entries.length > 0 && (
        <dl
          tabIndex={0}
          aria-label="Details of the request"
          className="grid max-h-[60vh] grid-cols-1 gap-x-6 gap-y-1.5 overflow-y-auto rounded-[8px] border border-line bg-well px-4 py-3 text-[13px] sm:grid-cols-[max-content_1fr]"
        >
          {entries.map(([key, value]) => (
            <div key={key} className="sm:contents">
              <dt className="max-w-[220px] text-muted wrap-anywhere" title={key}>
                {showHidden(plainLabel(key))}
              </dt>
              <dd className="font-mono text-fg-2 whitespace-pre-wrap wrap-anywhere">
                {showHidden(detailText(value))}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}
