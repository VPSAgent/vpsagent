import { serverPath } from "../api/http.ts";

/** One private screen of an agent session in a T3 Code app. Agents can influence all texts. */
export interface AgentScreen {
  /** Never used again, so it can only lead to this session's screen or to none. */
  id: string;
  screen: number;
  /** Unix time in seconds. */
  startedAt: number;
  folder: string;
  window: string;
  controlled: boolean;
}

export interface AgentScreens {
  /** False until the app is rebuilt with a version whose screens can be watched. */
  supported: boolean;
  limit: number;
  screens: AgentScreen[];
}

export type ControlProblem = "in_use" | "agent_busy" | "failed";
export type EndReason = "closed" | "lost" | "no_access" | "busy" | "failed";

export type ScreenNotice =
  | { type: "open" }
  | { type: "control"; on: true }
  | { type: "control"; on: false; problem?: ControlProblem; reason?: "idle" | "taken_over" }
  | { type: "end"; reason: EndReason; message: string };

/** The same as in packages/shared/src/agent-screens.ts. A date far beyond it cannot be shown. */
const LATEST_START = 32_503_680_000;

type Fields = Record<string, unknown>;
const isText = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length <= max;

function isScreen(value: unknown): value is AgentScreen {
  const screen = value as Fields | null;
  return (
    typeof screen === "object" &&
    screen !== null &&
    isText(screen["id"], 64) &&
    /^[A-Za-z0-9_-]+$/.test(screen["id"]) &&
    Number.isInteger(screen["screen"]) &&
    Number.isInteger(screen["startedAt"]) &&
    (screen["startedAt"] as number) >= 0 &&
    (screen["startedAt"] as number) <= LATEST_START &&
    isText(screen["folder"], 300) &&
    isText(screen["window"], 200) &&
    typeof screen["controlled"] === "boolean"
  );
}

export function readAgentScreens(raw: unknown): AgentScreens {
  const { supported, limit, screens } = (raw ?? {}) as Fields;
  if (typeof supported !== "boolean" || typeof limit !== "number" || !Array.isArray(screens)) {
    throw new Error("The list of screens could not be read.");
  }
  return { supported, limit, screens: screens.slice(0, 99).filter(isScreen) };
}

const PROBLEMS: readonly unknown[] = ["in_use", "agent_busy", "failed"];
const REASONS: readonly unknown[] = ["closed", "lost", "no_access", "busy", "failed"];

/** Null for anything that is not a known message. On a managed server it is not trusted. */
export function readNotice(text: string): ScreenNotice | null {
  let raw: Fields;
  try {
    raw = (JSON.parse(text) ?? {}) as Fields;
  } catch {
    return null;
  }
  if (raw["type"] === "open") return { type: "open" };
  if (raw["type"] === "control") {
    if (raw["on"] === true) return { type: "control", on: true };
    const { problem, reason } = raw;
    return {
      type: "control",
      on: false,
      ...(PROBLEMS.includes(problem) ? { problem: problem as ControlProblem } : {}),
      ...(reason === "idle" || reason === "taken_over" ? { reason } : {}),
    };
  }
  if (raw["type"] === "end" && REASONS.includes(raw["reason"])) {
    return {
      type: "end",
      reason: raw["reason"] as EndReason,
      message: isText(raw["message"], 400) ? raw["message"] : "",
    };
  }
  return null;
}

/** `serverId` null means the server the dashboard runs on. */
export function screenAddress(
  serverId: string | null,
  slug: string,
  screenId: string,
  page: { protocol: string; host: string },
): string {
  const path = serverPath(
    serverId,
    `/api/apps/${encodeURIComponent(slug)}/screens/${encodeURIComponent(screenId)}/live`,
  );
  return `${page.protocol === "https:" ? "wss:" : "ws:"}//${page.host}${path}`;
}

/** The project an agent works on, from its folder. T3 Code adds a code to its worktrees. */
export function describeFolder(folder: string): string {
  const parts = folder.split("/").filter(Boolean);
  const at = parts.lastIndexOf("worktrees");
  const shown = at >= 0 && parts.length > at + 2 ? parts.slice(at + 1, at + 3) : parts.slice(-1);
  return shown.map((part) => part.replace(/--[0-9a-f]{12,}$/, "")).join(" · ");
}

/** Waits longer after each failure in a row. Null: stop trying by itself. */
export function reconnectDelay(failures: number): number | null {
  return failures > 6 ? null : Math.min(1_000 * 2 ** (failures - 1), 15_000);
}

const NAMED_KEYS: Record<string, number> = {
  "\n": 0xff0d,
  "\t": 0xff09,
  "\u001b": 0xff1b,
};
export const BACKSPACE = 0xff08;

/** Key code (X keysym) that types this character. Null for characters no key can type. */
export function keyOf(character: string): number | null {
  const named = NAMED_KEYS[character];
  if (named !== undefined) return named;
  const code = character.codePointAt(0)!;
  if (code < 0x20 || (code >= 0x7f && code < 0xa0)) return null;
  return code <= 0xff ? code : 0x01000000 + code;
}

/** The keys that type this text. */
export const keysFor = (text: string): number[] =>
  Array.from(text.replace(/\r\n?/g, "\n"), keyOf).filter((key) => key !== null);

/**
 * Phones do not report keys, only that the text in a field has changed, for example when a
 * suggestion replaces half a word. These keys make the same change on the screen.
 */
export function keysForEdit(before: string, after: string): number[] {
  const old = Array.from(before);
  const now = Array.from(after);
  let same = 0;
  while (same < old.length && same < now.length && old[same] === now[same]) same += 1;
  return [
    ...Array.from({ length: old.length - same }, () => BACKSPACE),
    ...keysFor(now.slice(same).join("")),
  ];
}
