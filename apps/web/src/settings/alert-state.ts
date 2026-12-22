import type { NotificationSettings } from "../api/types";

/** Whether alerts reach the owner: "off" also means set up only half. */
export type AlertState = "working" | "off" | "failing";

export function alertState(settings: NotificationSettings): AlertState {
  const { enabled, channel, hasTargetSecret, telegramChatId, lastError } = settings;
  if (!enabled || channel === "none" || !hasTargetSecret) return "off";
  if (channel === "telegram" && !telegramChatId?.trim()) return "off";
  return lastError ? "failing" : "working";
}
