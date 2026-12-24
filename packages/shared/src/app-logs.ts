import { z } from "zod";
import { redactSecrets } from "./safety.js";

/** Asks for the newest lines and a first cursor. */
export const LOG_START = "start";

/**
 * Marks the place in an app's log up to where a caller has read. Only the Runtime Bridge knows
 * what is in it. It comes back from a browser or an AI, so its form is checked at every step.
 */
const LOG_CURSOR_PATTERN =
  /^1(?:\.[0-9a-f]{12}-[0-9]{1,19}-[0-9]{1,19}-[0-9]{1,6}){0,6}$/;

export function validateLogCursor(raw: unknown): string {
  if (typeof raw === "string" && (raw === LOG_START || LOG_CURSOR_PATTERN.test(raw))) {
    return raw;
  }
  throw new Error("Invalid log cursor.");
}

export const AppLogStateSchema = z.enum(["running", "restarting", "stopped"]);

/** New log lines since a cursor. Without `cursor`: an older Bridge that only knows the newest lines. */
export const RuntimeLogsSinceResultSchema = z.object({
  slug: z.string(),
  lines: z.array(z.string()),
  truncated: z.boolean().optional(),
  cursor: z.string().regex(LOG_CURSOR_PATTERN).optional(),
  /** More was written than fits in one answer, so some lines are missing before these. */
  skipped: z.boolean().optional(),
  /** Set when the app was restarted: how many of `lines` are from before that. */
  restartAt: z.number().int().min(0).nullish(),
  state: AppLogStateSchema.optional(),
});
export type RuntimeLogsSinceResult = z.infer<typeof RuntimeLogsSinceResultSchema>;

/** Checks the Bridge's answer and redacts it once more, as for every other log. */
export function readLogsSince(raw: unknown, tail: number): RuntimeLogsSinceResult {
  const parsed = RuntimeLogsSinceResultSchema.parse(raw);
  if (parsed.cursor) {
    // One line in, one line out: `restartAt` counts them. The Bridge has already hidden
    // secrets that go over several lines.
    return { ...parsed, lines: parsed.lines.slice(-tail).map(redactSecrets) };
  }
  const joined = redactSecrets(parsed.lines.join("\n"));
  return {
    slug: parsed.slug,
    lines: joined ? joined.split(/\r?\n/).slice(-tail) : [],
    ...(parsed.truncated !== undefined ? { truncated: parsed.truncated } : {}),
  };
}

/** The Runtime Bridge cuts longer lines, so a line of this length may be only the first part. */
export const CUT_LINE_CHARS = 2_000;
const MIN_SECRET_LINE_CHARS = 6;

/** Adds every line of secrets that have several, because logs are checked line by line. */
export function withSecretLines(secretValues: readonly string[]): string[] {
  const lines = secretValues
    .filter((value) => value.includes("\n"))
    .flatMap((value) => value.split(/\r?\n/).map((line) => line.trim()))
    .filter((line) => line.length >= MIN_SECRET_LINE_CHARS);
  return [...new Set([...secretValues, ...lines])].sort((a, b) => b.length - a.length);
}

/** Hides the first part of a secret at the end of a line that was cut in the middle of it. */
export function hideCutSecret(line: string, secretValues: readonly string[]): string {
  for (const value of secretValues) {
    const head = value.slice(0, 3);
    let at = line.indexOf(head, Math.max(0, line.length - value.length));
    while (at !== -1) {
      if (value.startsWith(line.slice(at))) return `${line.slice(0, at)}[REDACTED]`;
      at = line.indexOf(head, at + 1);
    }
  }
  return line;
}
