import { type KeyboardEvent, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ApiHttpError } from "../../api/http";
import type { AppRecord } from "../../api";
import { EmptyState } from "../../components/EmptyState";
import { Keyboard, Loader2, Maximize, MousePointer, X, ZoomIn } from "../../components/Icons";
import { LoadFailed } from "../../components/LoadFailed";
import { Notice } from "../../components/Notice";
import { buttonGhost, buttonPrimary, buttonSecondary } from "../../components/PageHeader";
import { Poller } from "../../data/poller";
import { usePoller } from "../../data/usePoller";
import { errorMessage } from "../../errors";
import { formatRelativeTime } from "../../format";
import { useServerScope } from "../../server/ServerScope";
import { isStreamerMode } from "../../streamer/mode";
import { ScreenConnection, type ScreenState } from "../screen-connection";
import {
  type AgentScreen,
  type AgentScreens,
  describeFolder,
  keysFor,
  keysForEdit,
  screenAddress,
} from "../screens";

const MAX_PASTE = 5_000;

function describeError(err: unknown): string {
  // Older versions do not know this page.
  const isOld =
    err instanceof ApiHttpError &&
    (err.status === 501 || (err.status === 404 && err.code !== "app_not_found"));
  return isOld
    ? "This server cannot show agent screens yet. Update VPSAgent on it first."
    : errorMessage(err, "The screens could not be loaded.");
}

/** Watch what the agents of a T3 Code app do on their private screens, or use them yourself. */
export function ScreensSection({ app }: { app: AppRecord }) {
  if (isStreamerMode()) {
    return (
      <EmptyState title="Screens are hidden in streamer mode">
        They can show anything your agents work on. Turn streamer mode off to see them.
      </EmptyState>
    );
  }
  return <Screens key={app.slug} app={app} />;
}

function Screens({ app }: { app: AppRecord }) {
  const { api, server, reachable } = useServerScope();
  const [poller] = useState(
    () =>
      new Poller<AgentScreens>({
        load: () => api.listAgentScreens(app.slug),
        intervalMs: 4_000,
        maxDelayMs: 30_000,
        describeError,
      }),
  );
  // While a new version is built, the old one still runs, with its screens.
  const isStopped = app.status === "stopped";
  const { data, error } = usePoller(poller, reachable && !isStopped);
  const [chosen, setChosen] = useState<AgentScreen | null>(null);

  const screens = data?.screens;
  const isChosenOpen = screens?.some(({ id }) => id === chosen?.id) ?? false;
  useEffect(() => {
    if (!screens) return;
    // One that closed stays chosen while there are others: never switch to another agent unasked.
    if (screens.length === 0) setChosen(null);
    else setChosen((now) => now ?? screens[0]!);
  }, [screens]);

  if (isStopped) {
    return <EmptyState title="The app is not running">Start the app to see its screens.</EmptyState>;
  }
  if (!data) {
    return error ? (
      <LoadFailed onRetry={() => void poller.refresh()}>{error}</LoadFailed>
    ) : (
      <div className="h-40 w-full rounded-lg skeleton-bar" aria-busy="true" />
    );
  }
  if (!data.supported) {
    return (
      <EmptyState title="Rebuild this app once to see its screens">
        Its agents can already use screens, but this version cannot show them to you. Let running
        agents finish first, because a rebuild restarts T3 Code. Then choose Rebuild above.
      </EmptyState>
    );
  }
  if (data.limit === 0) {
    return (
      <EmptyState title="Agent screens are turned off">
        They need more memory than this app may use. They turn on by themselves at 6 GB, or you
        can choose how many with the variable T3_SCREENS.
      </EmptyState>
    );
  }

  return (
    <div className="space-y-4">
      {error && <Notice tone="warn">{error} This tries again by itself.</Notice>}
      {data.screens.length === 0 ? (
        <EmptyState title="No agent is using a screen">
          A screen appears here as soon as an agent opens an app or a web page on it.
        </EmptyState>
      ) : (
        <div className="flex flex-wrap gap-2.5" role="group" aria-label="Agent screens">
          {data.screens.map((screen) => (
            <button
              key={screen.id}
              type="button"
              aria-pressed={screen.id === chosen?.id}
              onClick={() => setChosen(screen)}
              className={`btn-press min-h-11 min-w-0 max-w-full rounded-lg border px-3.5 py-2 text-left sm:max-w-72 ${
                screen.id === chosen?.id
                  ? "border-fg-2 bg-surface-2"
                  : "border-line bg-surface hover:border-line-strong"
              }`}
            >
              <span className="block truncate text-[14px] font-medium text-fg">
                {describeFolder(screen.folder) || `Screen ${screen.screen}`}
              </span>
              <span className="flex gap-1 text-[13px] text-muted">
                <span className="truncate">{screen.window || "No window open"}</span>
                <span className="shrink-0">
                  · {formatRelativeTime(new Date(screen.startedAt * 1_000).toISOString())}
                </span>
              </span>
            </button>
          ))}
        </div>
      )}
      {chosen && (
        <ScreenView
          key={chosen.id}
          name={describeFolder(chosen.folder) || `Screen ${chosen.screen}`}
          address={screenAddress(server.isMain ? null : server.id, app.slug, chosen.id, location)}
          isListed={isChosenOpen}
        />
      )}
    </div>
  );
}

const NOT_CONNECTED: ScreenState = {
  phase: "connecting",
  control: "watching",
  end: null,
  problem: null,
  gaveBack: null,
};
const noSubscription = () => () => {};
const getNotConnected = () => NOT_CONNECTED;

const PROBLEMS = {
  in_use: "This screen is already being controlled in another window.",
  agent_busy: "The agent is in the middle of something. Try again in a few seconds.",
  failed: "The screen did not hand over control. Try again.",
};

const GAVE_BACK = {
  idle: "You did nothing for 5 minutes, so the agent has control again.",
  taken_over: "Control was taken over in another window.",
  disconnected: "The connection dropped, so the agent has control again.",
};

function ScreenView({
  name,
  address,
  isListed,
}: {
  name: string;
  address: string;
  isListed: boolean;
}) {
  const pictureRef = useRef<HTMLDivElement>(null);
  const [connection, setConnection] = useState<ScreenConnection | null>(null);
  const [isZoomed, setIsZoomed] = useState(false);
  const [isBig, setIsBig] = useState(false);
  const [pasteProblem, setPasteProblem] = useState<string | null>(null);

  useEffect(() => {
    const opened = new ScreenConnection(pictureRef.current!, address);
    setConnection(opened);
    return () => opened.close();
  }, [address]);
  useEffect(() => connection?.setZoomed(isZoomed), [connection, isZoomed]);
  useEffect(() => {
    if (!isBig) return;
    const before = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = before;
    };
  }, [isBig]);

  const state = useSyncExternalStore(
    connection?.subscribe ?? noSubscription,
    connection?.getState ?? getNotConnected,
  );
  const { phase, control, end, problem, gaveBack } = state;
  const isLive = phase === "live";
  const hasEnded = phase === "ended";
  const isUsing = control === "using";

  const paste = async () => {
    setPasteProblem(null);
    let text: string;
    try {
      text = await navigator.clipboard.readText();
    } catch {
      setPasteProblem("Your browser did not allow reading the copied text.");
      return;
    }
    if (text.length > MAX_PASTE) {
      setPasteProblem(`This text is too long. At most ${MAX_PASTE.toLocaleString()} characters can be pasted.`);
      return;
    }
    connection?.press(keysFor(text.replaceAll("\u001b", "")));
    connection?.focus();
  };

  // Everything typed goes to the screen, so without a mouse there must be another way out.
  const onKeyDownCapture = (event: KeyboardEvent) => {
    if (!event.ctrlKey || !event.altKey || event.code !== "KeyG" || !isUsing) return;
    event.preventDefault();
    event.stopPropagation();
    connection?.giveBack();
  };

  const [dot, label, explanation] =
    hasEnded
      ? ["bg-muted", "Not connected", ""]
      : phase === "reconnecting"
        ? ["bg-warn", "Connecting again…", ""]
        : phase === "connecting"
          ? ["bg-muted", "Connecting…", ""]
          : isUsing
            ? ["bg-warn", "You have control", "The agent cannot click or type until you give it back."]
            : control === "asking"
              ? ["bg-warn", "Waiting for the agent to let go…", ""]
              : control === "releasing"
                ? ["bg-muted", "Giving back control…", ""]
                : ["bg-cpu", "Live", "You are only watching."];

  const messages = (
    <>
      {problem && (
        <Notice tone="warn" size="sm">
          <span className="flex flex-wrap items-center justify-between gap-2">
            {PROBLEMS[problem]}
            {problem === "in_use" && isLive && (
              <button type="button" onClick={() => connection?.takeControl(true)} className={buttonSecondary}>
                Take over here
              </button>
            )}
          </span>
        </Notice>
      )}
      {gaveBack && control === "watching" && (
        <Notice tone="plain" size="sm">{GAVE_BACK[gaveBack]}</Notice>
      )}
      {pasteProblem && <Notice tone="warn" size="sm">{pasteProblem}</Notice>}
    </>
  );

  return (
    <section
      aria-label={`Screen of ${name}`}
      onKeyDownCapture={onKeyDownCapture}
      className={
        isBig
          ? "fixed inset-0 z-[100] flex h-dvh flex-col gap-2 bg-canvas p-2"
          : "space-y-3"
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5">
        <p role="status" className="flex min-w-0 flex-wrap items-center gap-x-2 text-[13px] text-muted">
          <span className={`inline-block h-[7px] w-[7px] shrink-0 rounded-full ${dot}`} />
          <span className="font-medium text-fg">{label}</span>
          {explanation && <span>{explanation}</span>}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          {hasEnded ? null : isUsing || control === "asking" ? (
            <button type="button" onClick={() => connection?.giveBack()} className={buttonPrimary}>
              {isUsing ? "Give back control" : "Cancel"}
            </button>
          ) : (
            <button
              type="button"
              disabled={!isLive || control === "releasing"}
              onClick={() => connection?.takeControl()}
              className={buttonPrimary}
            >
              <MousePointer className="h-4 w-4" />
              Take control
            </button>
          )}
          {!hasEnded && (
            <button
              type="button"
              aria-pressed={isZoomed}
              disabled={!isLive}
              onClick={() => setIsZoomed(!isZoomed)}
              className={`${buttonSecondary} aria-pressed:border-fg-2`}
            >
              <ZoomIn className="h-4 w-4" />
              Zoom
            </button>
          )}
          {(isBig || !hasEnded) && (
            <button type="button" onClick={() => setIsBig(!isBig)} className={buttonSecondary}>
              {isBig ? <X className="h-4 w-4" /> : <Maximize className="h-4 w-4" />}
              {isBig ? "Smaller" : "Bigger"}
            </button>
          )}
        </div>
      </div>
      {!hasEnded && messages}
      <div
        className={`relative overflow-hidden rounded-lg border bg-black ${
          isUsing ? "border-warn ring-1 ring-warn" : "border-line"
        } ${isBig ? "min-h-0 flex-1" : hasEnded ? "h-40" : "aspect-[8/5] w-full"}`}
      >
        {/* While only watching, a finger on the picture scrolls the page. */}
        <div
          ref={pictureRef}
          data-screen-picture
          className={`absolute inset-0 ${isUsing || isZoomed ? "" : "pointer-events-none"}`}
        />
        {!isLive && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 overflow-auto bg-canvas/85 p-4 text-center text-[14px] text-fg-2">
            {hasEnded ? (
              <>
                <p>{end?.message || "The screen cannot be shown."}</p>
                {end?.reason !== "closed" && isListed && (
                  <button type="button" onClick={() => connection?.retry()} className={buttonSecondary}>
                    Try again
                  </button>
                )}
              </>
            ) : (
              <Loader2 className="h-5 w-5 animate-spin" />
            )}
          </div>
        )}
      </div>
      {isUsing && connection && <Typing connection={connection} onPaste={() => void paste()} />}
      <p className="text-[13px] text-muted" hidden={hasEnded}>
        {isUsing ? (
          <>
            Everything you type goes to the screen.
            <span className="pointer-coarse:hidden"> Ctrl+Alt+G gives back control.</span>
            {isZoomed && " Drag to move around, click or tap to click."}
          </>
        ) : isZoomed ? (
          "Drag the picture to move around."
        ) : (
          "Watching does not disturb the agent."
        )}
      </p>
    </section>
  );
}

/** Phones only report deleting while there is something to delete. */
const FILLER = " ".repeat(20);

/** What a phone's keyboard cannot do on a picture by itself. */
function Typing({ connection, onPaste }: { connection: ScreenConnection; onPaste: () => void }) {
  const fieldRef = useRef<HTMLInputElement>(null);
  const before = useRef(FILLER);

  const refill = () => {
    before.current = FILLER;
    if (fieldRef.current) fieldRef.current.value = FILLER;
  };
  const pressed = (text: string) => {
    connection.press(keysFor(text));
    refill();
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        onClick={() => fieldRef.current?.focus()}
        className={`${buttonSecondary} pointer-fine:hidden`}
      >
        <Keyboard className="h-4 w-4" />
        Keyboard
      </button>
      <input
        ref={fieldRef}
        type="text"
        aria-label="Types on the screen"
        defaultValue={FILLER}
        autoCapitalize="off"
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        tabIndex={-1}
        onFocus={(event) => {
          refill();
          event.currentTarget.setSelectionRange(FILLER.length, FILLER.length);
        }}
        onInput={(event) => {
          const { value } = event.currentTarget;
          connection.press(keysForEdit(before.current, value));
          before.current = value;
          if (value.length < 5) refill();
        }}
        onKeyDown={(event) => {
          if (event.key !== "Enter") return;
          event.preventDefault();
          pressed("\n");
        }}
        // Not visible, but a real field: the phone's keyboard opens only for one. The large
        // text keeps iPhones from zooming in.
        className="fixed bottom-0 left-0 h-px w-px border-0 p-0 text-[16px] opacity-0"
      />
      {(
        [
          ["Esc", "\u001b"],
          ["Tab", "\t"],
          ["Enter", "\n"],
        ] as const
      ).map(([label, key]) => (
        <button
          key={label}
          type="button"
          // Keeps the phone's keyboard open.
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => pressed(key)}
          className={`${buttonGhost} border border-line pointer-fine:hidden`}
        >
          {label}
        </button>
      ))}
      <button type="button" onClick={onPaste} className={buttonSecondary}>
        Paste copied text
      </button>
    </div>
  );
}
