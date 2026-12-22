export function LogsSection({
  logs,
  onReload,
}: {
  logs: string[];
  onReload: () => void;
}) {
  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between gap-4">
        <span className="text-[13px] text-muted">
          What the app wrote lately. Passwords and keys are removed.
        </span>
        <button
          type="button"
          onClick={onReload}
          className="link min-h-[40px] shrink-0 text-[14px] font-medium cursor-pointer"
        >
          Refresh
        </button>
      </div>
      <pre className="max-h-64 overflow-auto rounded-lg border border-line bg-canvas p-3.5 text-[13px] font-mono text-fg-2 whitespace-pre-wrap leading-relaxed">
        {logs.length > 0 ? logs.join("\n") : "Nothing yet."}
      </pre>
    </div>
  );
}
