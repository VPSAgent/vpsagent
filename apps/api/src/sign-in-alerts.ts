import net from "node:net";
import type { Context } from "hono";
import { isLoopbackIp } from "./auth.js";
import type { NotificationMessageEvent, NotificationResult } from "./notifications.js";

const FAILURE_WINDOW_MS = 15 * 60_000;
const QUIET_MS = 60 * 60_000;
/** A wrong code matters sooner, because whoever types one already knew the password. */
const FAILURES_BEFORE_ALERT = { password: 5, code: 3 } as const;

type FailedStep = keyof typeof FAILURES_BEFORE_ALERT;

const NOT_YOU =
  "If this was not you, open Settings → Account, change your password and sign out all devices.";

const FAILED_TEXT: Record<FailedStep, { title: string; advice: string }> = {
  password: {
    title: "VPSAgent: Wrong passwords on your dashboard",
    advice:
      "Nobody got in with these. If this was not you, make sure your password is long and used nowhere else, and that two-step login is on (Settings → Account).",
  },
  code: {
    title: "VPSAgent: Someone may know your password",
    advice:
      "The password was right, but the second step was wrong, so nobody got in with these. If this was not you, change your password now in Settings → Account.",
  },
};

export interface SignInAlertsOptions {
  notifier: { sendMessage(event: NotificationMessageEvent): Promise<NotificationResult> };
  now?: () => number;
}

/** Tells the owner who signs in, and when somebody keeps trying. Counts all visitors together. */
export class SignInAlerts {
  private readonly notifier: SignInAlertsOptions["notifier"];
  private readonly now: () => number;
  private readonly failures: Record<FailedStep, number[]> = { password: [], code: [] };
  private readonly quietUntil: Record<FailedStep, number> = { password: 0, code: 0 };

  constructor({ notifier, now = Date.now }: SignInAlertsOptions) {
    this.notifier = notifier;
    this.now = now;
  }

  signedIn(c: Context, address: string, recoveryCodesLeft?: number): void {
    const how =
      recoveryCodesLeft === undefined
        ? ""
        : ` A recovery code was used, and ${recoveryCodesLeft} are left.`;
    void this.notifier
      .sendMessage({
        kind: "sign_in",
        title: "VPSAgent: New sign-in to your dashboard",
        body: `${describeDevice(c.req.header("user-agent"))}, from ${describeAddress(address)}.${how} ${NOT_YOU}`,
      })
      .catch(() => {});
  }

  /** One alert for a series, then an hour of silence, so that nobody can flood the owner. */
  failed(step: FailedStep, address: string): void {
    const now = this.now();
    if (now < this.quietUntil[step]) return;
    const recent = this.failures[step].filter((at) => now - at < FAILURE_WINDOW_MS);
    recent.push(now);
    this.failures[step] = recent;
    if (recent.length < FAILURES_BEFORE_ALERT[step]) return;

    this.failures[step] = [];
    this.quietUntil[step] = now + QUIET_MS;
    const { title, advice } = FAILED_TEXT[step];
    void this.notifier
      .sendMessage({
        kind: "sign_in_failed",
        title,
        body: `${recent.length} failed attempts in the last ${FAILURE_WINDOW_MS / 60_000} minutes, the latest from ${describeAddress(address)}. ${advice}`,
      })
      .catch((): NotificationResult => ({ ok: false }))
      .then(({ ok }) => {
        // Nothing arrived, also when these alerts are off, so the next series may try again.
        if (!ok) this.quietUntil[step] = 0;
      });
  }
}

/** The address comes from a request header, so only a real one gets into the message. */
function describeAddress(address: string): string {
  if (isLoopbackIp(address)) return "the server itself (for example an SSH tunnel)";
  return net.isIP(address) ? address : "an unknown address";
}

const BROWSERS: Array<[RegExp, string]> = [
  [/Edg(e|A|iOS)?\//, "Edge"],
  [/OPR\//, "Opera"],
  [/Firefox\/|FxiOS\//, "Firefox"],
  [/Chrome\/|CriOS\//, "Chrome"],
  [/Safari\//, "Safari"],
];
const SYSTEMS: Array<[RegExp, string]> = [
  [/iPhone/, "iPhone"],
  [/iPad/, "iPad"],
  [/Android/, "Android"],
  [/Windows/, "Windows"],
  [/Macintosh/, "Mac"],
  [/Linux/, "Linux"],
];

/** Visitors choose this header themselves, so it only picks from words we know. */
function describeDevice(userAgent = ""): string {
  const find = (list: Array<[RegExp, string]>) => list.find(([sign]) => sign.test(userAgent))?.[1];
  const system = find(SYSTEMS);
  return `${find(BROWSERS) ?? "Unknown browser"}${system ? ` on ${system}` : ""}`;
}
