import { Poller, browserEnv, type PollerEnv } from "../data/poller.ts";
import { errorMessage } from "../errors.ts";

/** A small number, so an app that writes a lot does not slow down the page. */
export const MAX_ROWS = 1_000;
export const LINES_PER_ANSWER = 300;
const MAX_LINE_CHARS = 4_000;
const START = "start";

export type LogState = "running" | "restarting" | "stopped";

export interface LogRow {
  id: number;
  text: string;
  /** Not a line of the app, but a remark about what happened between two lines. */
  isNote: boolean;
}

export interface LogView {
  rows: LogRow[];
  /** The place in the log up to where this was read. Null: this server cannot tell what is new. */
  cursor: string | null;
  state: LogState;
  nextId: number;
  /** When something last happened, to ask less often in quiet times. */
  changedAt: number;
}

interface LogAnswer {
  lines: string[];
  cursor: string | null;
  skipped: boolean;
  restartAt: number | null;
  state: LogState;
}

export const RESTARTED = "The app was restarted";
export const SKIPPED = "Some messages are missing here, because the app wrote too many at once";

/** The answer can come from another server, so nothing in it is taken for granted. */
export function readLogAnswer(raw: unknown): LogAnswer {
  const answer = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  if (!Array.isArray(answer.lines)) {
    throw new Error("This server sent an answer that cannot be read.");
  }
  const lines = answer.lines
    .slice(-LINES_PER_ANSWER)
    .filter((line): line is string => typeof line === "string")
    .map((line) => line.slice(0, MAX_LINE_CHARS));
  const { cursor, restartAt, state } = answer;
  return {
    lines,
    cursor:
      typeof cursor === "string" && /^[0-9a-f.-]{1,600}$/.test(cursor) ? cursor : null,
    skipped: answer.skipped === true,
    restartAt:
      typeof restartAt === "number" && restartAt >= 0 && restartAt <= lines.length
        ? Math.floor(restartAt)
        : null,
    state: state === "stopped" || state === "restarting" ? state : "running",
  };
}

/** Adds an answer to what is shown. Without a known place in the log it replaces everything. */
export function addAnswer(view: LogView | null, answer: LogAnswer, now: number): LogView {
  const { lines, cursor, state } = answer;
  const isNews = Boolean(view?.cursor && cursor);
  const added: Array<[text: string, isNote: boolean]> = lines.map((line) => [line, false]);
  if (isNews && answer.restartAt !== null) added.splice(answer.restartAt, 0, [RESTARTED, true]);
  if (isNews && answer.skipped) added.unshift([SKIPPED, true]);
  if (view && isNews && added.length === 0 && view.state === state) {
    return cursor === view.cursor ? view : { ...view, cursor };
  }
  let nextId = view?.nextId ?? 0;
  const rows = added.map(([text, isNote]) => ({ id: nextId++, text, isNote }));
  return {
    rows: (isNews ? [...view!.rows, ...rows] : rows).slice(-MAX_ROWS),
    cursor,
    state,
    nextId,
    changedAt: now,
  };
}

/** Every 2 seconds while the app writes, then more slowly. Null: only when asked. */
export function followDelay(view: LogView | null, now: number): number | null {
  if (view && !view.cursor) return null;
  const quietMs = view ? now - view.changedAt : 0;
  if (quietMs < 20_000) return 2_000;
  return quietMs < 120_000 ? 5_000 : 10_000;
}

/** Whether another answer would push out the older lines that somebody is reading. */
export function isFull(view: LogView | null): boolean {
  return view !== null && view.rows.length + LINES_PER_ANSWER > MAX_ROWS;
}

function describeLogError(err: unknown): string {
  const status = (err as { status?: unknown } | null)?.status;
  if (typeof status !== "number" || status === 503 || status === 504) {
    return "The server cannot be reached right now.";
  }
  // What went wrong inside the server is written for developers.
  return status >= 500
    ? "The server could not read the messages right now."
    : errorMessage(err, "The messages could not be loaded.");
}

/** Follows the log of one app: short questions about what is new, never two at the same time. */
export function createLogFollower(
  ask: (since: string) => Promise<unknown>,
  env: PollerEnv = browserEnv,
): Poller<LogView> {
  const load = async (): Promise<LogView> => {
    const view = follower.getState().data;
    const since = view?.cursor ?? START;
    try {
      return addAnswer(view, readLogAnswer(await ask(since)), env.now());
    } catch (err) {
      // After an update of the server, the old place in the log may mean nothing any more.
      if (since === START || (err as { status?: unknown }).status !== 400) throw err;
      return addAnswer(
        view && { ...view, cursor: null },
        readLogAnswer(await ask(START)),
        env.now(),
      );
    }
  };
  const follower: Poller<LogView> = new Poller<LogView>({
    load,
    intervalMs: (view) => followDelay(view, env.now()),
    maxDelayMs: 30_000,
    describeError: describeLogError,
    env,
  });
  return follower;
}
