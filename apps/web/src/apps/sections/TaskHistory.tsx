import { useEffect, useState } from "react";
import type { AppTaskRun } from "../../api";
import { LoadFailed } from "../../components/LoadFailed";
import { errorMessage } from "../../errors";
import { useApi } from "../../server/ServerScope";
import { RUN_WORDS, formatDuration, formatInZone, readTaskRuns } from "../tasks";

/** The last runs of one task. `version` changes when there is something new to load. */
export function TaskHistory({
  slug,
  taskId,
  timeZone,
  version,
}: {
  slug: string;
  taskId: string;
  timeZone: string;
  version: string;
}) {
  const api = useApi();
  const [runs, setRuns] = useState<AppTaskRun[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    api
      .listTaskRuns(slug, taskId, controller.signal)
      .then((answer) => {
        if (controller.signal.aborted) return;
        setRuns(readTaskRuns(answer));
        setError(null);
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setError(errorMessage(err, "The history could not be loaded."));
        }
      });
    return () => controller.abort();
  }, [api, slug, taskId, version, retry]);

  if (error) return <LoadFailed onRetry={() => setRetry((n) => n + 1)}>{error}</LoadFailed>;
  if (!runs) return <div aria-busy="true" className="h-16 rounded-lg skeleton-bar" />;
  if (runs.length === 0) {
    return <p className="text-[13px] text-muted">This task has not run yet.</p>;
  }
  return (
    <ol className="divide-y divide-line overflow-hidden rounded-[8px] border border-line bg-canvas">
      {runs.map((run) => (
        <li key={run.id} className="space-y-1.5 px-3.5 py-2.5 text-[13px]">
          <p className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className={`font-medium ${RUN_WORDS[run.status].tone}`}>
              {RUN_WORDS[run.status].label}
              {run.repeatCount > 1 && ` ${run.repeatCount} times`}
            </span>
            <span className="text-fg-2 tabular-nums">
              {formatInZone(run.startedAt, timeZone)}
              {run.repeatCount > 1 &&
                run.finishedAt &&
                ` to ${formatInZone(run.finishedAt, timeZone)}`}
            </span>
            {run.durationMs !== null && (
              <span className="text-muted">took {formatDuration(run.durationMs)}</span>
            )}
            {run.trigger === "manual" && <span className="text-muted">started by hand</span>}
          </p>
          {run.detail && <p className="text-fg-2 wrap-anywhere">{run.detail}</p>}
          {run.output && (
            <details>
              <summary className="cursor-pointer py-1 text-muted hover:text-fg">
                {run.outputCut ? "Last part of the output" : "Output"}
              </summary>
              <pre
                tabIndex={0}
                aria-label="Output of the command"
                className="mt-1 max-h-72 overflow-y-auto rounded-[8px] border border-line bg-well px-3 py-2 font-mono text-[12px] text-fg-2 whitespace-pre-wrap wrap-anywhere"
              >
                {run.output}
              </pre>
            </details>
          )}
        </li>
      ))}
    </ol>
  );
}
