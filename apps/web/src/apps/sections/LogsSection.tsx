import { memo, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { AppRecord } from "../../api";
import { FilterBar } from "../../components/FilterBar";
import { ArrowDown, Check, Copy, Pause, Play, RefreshCw } from "../../components/Icons";
import { buttonSecondary } from "../../components/PageHeader";
import { useCopy } from "../../components/useCopy";
import { useServerScope } from "../../server/ServerScope";
import { isAsleep } from "../asleep";
import { LINES_PER_ANSWER, createLogFollower, isFull, type LogRow } from "../log-follow";
import { useStickToEnd } from "../useStickToEnd";

/** What the app writes, as it happens. Use with a `key` per app. */
export function LogsSection({ app }: { app: AppRecord }) {
  const { api, server, reachable } = useServerScope();
  const [follower] = useState(() =>
    createLogFollower((since) => api.getAppLogs(app.slug, LINES_PER_ANSWER, since)),
  );
  const { data, error, loading } = useSyncExternalStore(follower.subscribe, follower.getState);
  const [isPaused, setIsPaused] = useState(false);
  const [query, setQuery] = useState("");
  const { copiedId, copy } = useCopy();

  const rows = data?.rows;
  const search = query.trim().toLowerCase();
  const shown = useMemo(
    () =>
      (rows ?? []).filter(
        (row) => !search || (!row.isNote && row.text.toLowerCase().includes(search)),
      ),
    [rows, search],
  );
  const { boxRef, atEnd, onScroll, jumpToEnd } = useStickToEnd(shown);

  // New lines would push out the ones somebody is reading, so wait until they are done.
  const isWaiting = !atEnd && isFull(data);
  const isStopped = isPaused || isWaiting;
  const isActive = reachable && !isStopped;
  useEffect(() => (isActive ? follower.activate() : undefined), [follower, isActive]);
  // Look right away after "Continue", and after a click on Restart, Stop or Start.
  useEffect(() => {
    if (isActive) void follower.refreshIfOlderThan(1_000);
  }, [follower, isActive, app.status]);

  const canFollow = data === null || data.cursor !== null;
  const [dot, label, explanation] = !reachable
    ? ["bg-warn", "Not connected", `${server.name} cannot be reached. This continues by itself when it is back.`]
    : isPaused
      ? ["bg-muted", "Paused", "Continue to see what was written since."]
      : isWaiting
        ? ["bg-muted", "Paused", "You are reading older messages. Continue to see the newest."]
        : error
          ? ["bg-warn", "Not connected", `${error} This tries again by itself.`]
          : !data
            ? ["bg-muted", "Connecting…", ""]
            : !canFollow
              ? ["bg-muted", "Not live", "New messages appear by themselves after an update of this server."]
              : data.state === "restarting"
                ? ["bg-warn", "App is restarting", "It stopped and is being started again."]
                : data.state === "stopped"
                  ? ["bg-muted", isAsleep(app) ? "App is asleep" : "App is stopped", "New messages appear when it runs again."]
                  : ["bg-cpu", "Live", "New messages appear by themselves."];

  return (
    <div className="space-y-3">
      {/* Only the state is read out by a screen reader, never every new line. */}
      <p role="status" className="flex min-h-[20px] flex-wrap items-center gap-x-2 text-[13px] text-muted">
        <span className={`inline-block h-[7px] w-[7px] shrink-0 rounded-full ${dot}`} />
        <span className="font-medium text-fg">{label}</span>
        {explanation && <span>{explanation}</span>}
      </p>

      <FilterBar label="Find in these messages" query={query} onQueryChange={setQuery}>
        {canFollow ? (
          <button
            type="button"
            disabled={!reachable}
            onClick={() => {
              setIsPaused(!isStopped);
              if (isStopped) jumpToEnd();
            }}
            className={`${buttonSecondary} max-sm:flex-1`}
          >
            {isStopped ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
            {isStopped ? "Continue" : "Pause"}
          </button>
        ) : (
          <button
            type="button"
            disabled={!reachable || loading}
            onClick={() => void follower.refreshIfOlderThan(0)}
            className={`${buttonSecondary} max-sm:flex-1`}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </button>
        )}
        <button
          type="button"
          disabled={shown.length === 0}
          onClick={() => void copy("logs", shown.map(({ text }) => text).join("\n"))}
          className={`${buttonSecondary} max-sm:flex-1`}
        >
          {copiedId ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          <span aria-live="polite">{copiedId ? "Copied" : "Copy"}</span>
        </button>
      </FilterBar>

      <div className="relative">
        <div
          ref={boxRef}
          onScroll={onScroll}
          tabIndex={0}
          role="region"
          aria-label={`Messages from ${app.name}`}
          className="relative max-h-[min(60vh,25rem)] min-h-40 overflow-auto rounded-lg border border-line bg-canvas p-3.5 font-mono text-[13px] leading-relaxed text-fg-2 [overflow-anchor:none]"
        >
          {shown.map((row) => (
            <Row key={row.id} row={row} />
          ))}
          {data && shown.length === 0 && (
            <p className="font-sans text-muted">
              {search ? "No message contains this." : "The app has not written anything yet."}
            </p>
          )}
        </div>
        {!atEnd && (
          <button
            type="button"
            onClick={jumpToEnd}
            className={`${buttonSecondary} absolute bottom-3 left-1/2 -translate-x-1/2 shadow-lg`}
          >
            <ArrowDown className="h-3.5 w-3.5" />
            Jump to newest
          </button>
        )}
      </div>
      <p className="text-[13px] text-muted">Passwords and keys are removed.</p>
    </div>
  );
}

const Row = memo(function Row({ row }: { row: LogRow }) {
  return row.isNote ? (
    <p className="my-2 border-y border-line py-1.5 text-center font-sans text-muted">{row.text}</p>
  ) : (
    <div data-private className="cv-auto cv-line min-h-[1lh] whitespace-pre-wrap [overflow-wrap:anywhere]">{row.text}</div>
  );
});
