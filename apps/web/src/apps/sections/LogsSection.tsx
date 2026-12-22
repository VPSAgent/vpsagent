export function LogsSection({
  logs,
  onReload,
}: {
  logs: string[];
  onReload: () => void;
}) {
  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between">
        <span className="text-xs text-muted">
          Recent container logs (passwords &amp; tokens
          automatically scrubbed)
        </span>
        <button
          type="button"
          onClick={onReload}
          className="btn-press text-xs font-medium link cursor-pointer"
        >
          Refresh logs
        </button>
      </div>
      <pre className="max-h-64 overflow-auto rounded-lg border border-line bg-canvas p-3.5 text-xs font-mono text-fg-2 whitespace-pre-wrap leading-relaxed">
        {logs.length > 0 ? logs.join("\n") : "No logs yet."}
      </pre>
    </div>
  );
}
