import type { AppAccess } from "../api/types";

const STATES: readonly string[] = ["on", "off", "missing", "unavailable"];
const IP_ADDRESS = /^[0-9a-f:.]{2,45}$/i;

const shortText = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 && value.length <= 64 ? value : null;

/** The answer can come from a managed server, so every part of it is checked. */
export function readAppAccess(answer: unknown): AppAccess {
  const { serverIp, password } = (answer ?? {}) as { serverIp?: unknown; password?: unknown };
  const { state, user, fromApp } = (password ?? {}) as Record<string, unknown>;
  if (typeof state !== "string" || !STATES.includes(state)) {
    throw new Error("The server sent an answer that cannot be read.");
  }
  return {
    serverIp: typeof serverIp === "string" && IP_ADDRESS.test(serverIp) ? serverIp : null,
    password: {
      state: state as AppAccess["password"]["state"],
      user: shortText(user),
      fromApp: shortText(fromApp),
    },
  };
}
