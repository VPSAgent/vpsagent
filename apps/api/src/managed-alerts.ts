import {
  type RegistryStore,
  type RelayAlert,
  isOwnWarning,
  redactSecrets,
  sha256Base64Url,
} from "@vpsagent/shared";
import { serverPageHash } from "./dashboard-links.js";
import { warningPage } from "./early-warnings.js";
import type { FleetService } from "./fleet-service.js";
import type { NotificationMessageEvent, NotificationResult, NotificationService } from "./notifications.js";
import { SlidingWindowRateLimiter } from "./rate-limiter.js";
import type { RelayHub } from "./relay-hub.js";

const DEFAULT_OFFLINE_AFTER_MS = 5 * 60_000;
const WINDOW_MS = 10 * 60_000;
const MAX_ALERTS_PER_WINDOW = 30;
const REPEAT_WINDOW_MS = 60_000;
const DEFAULT_OFFLINE_RETRY_MS = 5 * 60_000;
/** Servers already reported as unreachable, so a restart of this server never repeats it. */
const OFFLINE_SETTING = "fleet_offline_alerted";
/** Servers already reported as blocked for safety. */
const BLOCKED_SETTING = "fleet_blocked_alerted";
/** Alerts already sent, so that a restart of this server never sends one twice. */
const DELIVERED_SETTING = "fleet_alerts_delivered";
const MAX_REMEMBERED_DELIVERIES = 300;
const MAX_RECENT_ALERTS = 1_000;

interface Delivered {
  key: string;
  atMs: number;
}

/** Main-server side of alerts: passes on those of managed servers, notices silent and blocked ones. */
export class ManagedServerAlerts {
  private readonly limiter = new SlidingWindowRateLimiter();
  private readonly offlineTimers = new Map<string, NodeJS.Timeout>();
  /** Outcome of recent alerts, also while they are still being sent. */
  private readonly recent = new Map<string, { atMs: number; accepted: Promise<boolean> }>();
  private deliveredCache: Delivered[] | null = null;
  private readonly blockedTimers = new Map<string, NodeJS.Timeout>();
  /** Servers whose "cannot be reached" alert is being sent right now. */
  private readonly reporting = new Set<string>();
  private readonly reportingBlocked = new Set<string>();
  private readonly offlineAfterMs: number;
  private readonly offlineRetryMs: number;
  private isStopped = false;

  constructor(
    private readonly store: RegistryStore,
    private readonly hub: RelayHub,
    fleet: Pick<FleetService, "onMemberChanged">,
    private readonly notifier: NotificationService,
    options: { offlineAfterMs?: number | undefined; offlineRetryMs?: number | undefined } = {},
  ) {
    this.offlineAfterMs = options.offlineAfterMs ?? DEFAULT_OFFLINE_AFTER_MS;
    this.offlineRetryMs = options.offlineRetryMs ?? DEFAULT_OFFLINE_RETRY_MS;
    hub.onAlert((serverId, alert) => this.accept(serverId, alert));
    hub.onConnectionChange((serverId) => this.watch(serverId));
    fleet.onMemberChanged((serverId) => this.watchBlocked(serverId));
  }

  /** After a restart every server gets the full time to reconnect before it counts as silent. */
  start(): void {
    this.isStopped = false;
    for (const { serverId } of this.store.fleet.listMembers()) {
      this.watch(serverId);
      this.watchBlocked(serverId);
    }
  }

  stop(): void {
    this.isStopped = true;
    for (const timers of [this.offlineTimers, this.blockedTimers]) {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    }
  }

  /** False when the alert was not passed on, so that the server can use its own channel. */
  private accept(serverId: string, alert: RelayAlert): Promise<boolean> {
    const { eventId, ...content } = alert;
    const nowMs = Date.now();
    for (const [key, { atMs }] of this.recent) {
      if (nowMs - atMs > WINDOW_MS) this.recent.delete(key);
    }
    const idKey = `${serverId}:${eventId}`;
    const attempted = this.recent.get(idKey);
    if (attempted) return attempted.accepted;
    if (this.delivered(nowMs).some(({ key }) => key === idKey)) return Promise.resolve(true);

    // Two approvals can read the same and still be different requests.
    const contentKey =
      alert.kind === "approval" ? null : `${serverId}:${sha256Base64Url(JSON.stringify(content))}`;
    const same = contentKey ? this.recent.get(contentKey) : undefined;
    if (same && nowMs - same.atMs < REPEAT_WINDOW_MS) return same.accepted;

    const accepted = this.forward(serverId, alert, idKey).catch(() => false);
    const keys = [idKey, contentKey].filter((k): k is string => k !== null);
    for (const key of keys) {
      if (this.recent.size >= MAX_RECENT_ALERTS) {
        const oldest = this.recent.keys().next().value;
        if (oldest !== undefined) this.recent.delete(oldest);
      }
      this.recent.set(key, { atMs: nowMs, accepted });
    }
    // If delivery failed or was held back, drop the cached entry so a retry can succeed
    // and spam cannot fill memory.
    void accepted.then((ok) => {
      if (ok) return;
      for (const key of keys) {
        if (this.recent.get(key)?.accepted === accepted) this.recent.delete(key);
      }
    });
    return accepted;
  }

  private async forward(serverId: string, alert: RelayAlert, idKey: string): Promise<boolean> {
    const name = this.managedName(serverId);
    if (!name) return false;
    const nowMs = Date.now();
    if (!this.limiter.check(`all:${serverId}`, MAX_ALERTS_PER_WINDOW, WINDOW_MS, nowMs)) {
      if (this.limiter.check(`held:${serverId}`, 1, WINDOW_MS, nowMs)) {
        this.send({
          kind: "alerts_held_back",
          title: `[${name}] More alerts were held back`,
          body: `"${name}" sent more than ${MAX_ALERTS_PER_WINDOW} alerts in ${WINDOW_MS / 60_000} minutes. Open the dashboard to see what is going on.`,
          linkPath: `/${serverPageHash(serverId, "overview")}`,
        });
      }
      return false;
    }
    const result = await this.notifier.sendMessage({
      kind: alert.kind,
      title: `[${name}] ${plainText(alert.title).replace(/^VPSAgent: /, "")}`,
      body: plainText(alert.message),
      slug: alert.slug,
      linkPath: alertLink(serverId, alert),
    });
    if (result.ok) {
      const next = [...this.delivered(nowMs), { key: idKey, atMs: nowMs }].slice(
        -MAX_REMEMBERED_DELIVERIES,
      );
      this.deliveredCache = next;
      this.store.setSetting(DELIVERED_SETTING, next);
    }
    return isHandled(result);
  }

  private delivered(nowMs: number): Delivered[] {
    const saved =
      this.deliveredCache ?? this.store.getSetting<Delivered[]>(DELIVERED_SETTING) ?? [];
    const active = saved.filter(({ atMs }) => nowMs - atMs <= WINDOW_MS);
    this.deliveredCache = active;
    return active;
  }

  private watch(serverId: string): void {
    const name = this.managedName(serverId);
    if (name && !this.hub.isConnected(serverId)) {
      if (
        !this.offlineTimers.has(serverId) &&
        !this.reporting.has(serverId) &&
        !this.alerted().includes(serverId)
      ) {
        this.reportOfflineAfter(serverId, this.offlineAfterMs);
      }
      return;
    }
    clearTimeout(this.offlineTimers.get(serverId));
    this.offlineTimers.delete(serverId);
    const alerted = this.alerted();
    if (!alerted.includes(serverId)) return;
    this.store.setSetting(
      OFFLINE_SETTING,
      alerted.filter((id) => id !== serverId),
    );
    if (!name) return;
    this.send({
      kind: "server_back",
      title: `[${name}] Server is connected again`,
      body: `"${name}" can be managed from the dashboard again.`,
      linkPath: `/${serverPageHash(serverId, "overview")}`,
    });
  }

  private reportOfflineAfter(serverId: string, delayMs: number): void {
    const timer = setTimeout(() => void this.reportOffline(serverId).catch(() => {}), delayMs);
    timer.unref();
    this.offlineTimers.set(serverId, timer);
  }

  private async reportOffline(serverId: string): Promise<void> {
    this.offlineTimers.delete(serverId);
    const name = this.managedName(serverId);
    if (!name || this.hub.isConnected(serverId)) return;
    this.reporting.add(serverId);
    const result = await this.notifier.sendMessage({
      kind: "server_offline",
      title: `[${name}] Server cannot be reached`,
      body: `"${name}" has not been in contact for at least ${Math.round(this.offlineAfterMs / 60_000)} minutes. Its apps may still be running. Check the server and its internet connection.`,
      linkPath: "/#servers",
    }).finally(() => this.reporting.delete(serverId));
    if (isHandled(result)) {
      this.store.setSetting(OFFLINE_SETTING, Array.from(new Set([...this.alerted(), serverId])));
      // It may have come back while the alert was on its way.
      if (!this.isStopped) this.watch(serverId);
    } else if (!this.isStopped && this.managedName(serverId) && !this.hub.isConnected(serverId)) {
      this.reportOfflineAfter(serverId, this.offlineRetryMs);
    }
  }

  /** Sends one alert when a server gets blocked, also for a watch-only one. */
  private watchBlocked(serverId: string): void {
    clearTimeout(this.blockedTimers.get(serverId));
    this.blockedTimers.delete(serverId);
    const alerted = this.alerted(BLOCKED_SETTING);
    if (this.store.fleet.getMemberAuth(serverId)?.status !== "quarantined") {
      if (alerted.includes(serverId)) {
        this.store.setSetting(
          BLOCKED_SETTING,
          alerted.filter((id) => id !== serverId),
        );
      }
      return;
    }
    if (alerted.includes(serverId) || this.reportingBlocked.has(serverId)) return;
    void this.reportBlocked(serverId).catch(() => {});
  }

  private async reportBlocked(serverId: string): Promise<void> {
    const name = this.store.fleet.getMemberAuth(serverId)?.label ?? serverId;
    this.reportingBlocked.add(serverId);
    const result = await this.notifier.sendMessage({
      kind: "server_blocked",
      title: `[${name}] Server was blocked for safety`,
      body: `Two servers used the identity of "${name}", usually because one is a copy or an old snapshot of the other. "${name}" can no longer be managed or watched from here. Its apps may still be running. Open Servers in the dashboard to see what to do.`,
      linkPath: "/#servers",
    }).finally(() => this.reportingBlocked.delete(serverId));
    if (isHandled(result)) {
      this.store.setSetting(
        BLOCKED_SETTING,
        Array.from(new Set([...this.alerted(BLOCKED_SETTING), serverId])),
      );
      // It may have been disconnected or joined again while the alert was on its way.
      this.watchBlocked(serverId);
    } else if (!this.isStopped) {
      const timer = setTimeout(() => this.watchBlocked(serverId), this.offlineRetryMs);
      timer.unref();
      this.blockedTimers.set(serverId, timer);
    }
  }

  private alerted(setting = OFFLINE_SETTING): string[] {
    return this.store.getSetting<string[]>(setting) ?? [];
  }

  /** Null for servers that were removed, blocked or are watch only. */
  private managedName(serverId: string): string | null {
    const member = this.store.fleet.getMemberAuth(serverId);
    return member?.relayOpenedAt && (member.status === "active" || member.status === "paused")
      ? member.label
      : null;
  }

  private send(event: NotificationMessageEvent): void {
    void this.notifier.sendMessage(event).catch(() => {});
  }
}

/** An alert the owner switched off counts as handled: it must not go out another way. */
const isHandled = ({ ok, isMuted }: NotificationResult) => ok || isMuted === true;

function alertLink(serverId: string, { kind, slug }: RelayAlert): string {
  if (kind === "approval") return "/#approvals";
  if (kind === "backup_failed") return `/${serverPageHash(serverId, "settings/backups")}`;
  if (kind === "sign_in" || kind === "sign_in_failed") {
    return `/${serverPageHash(serverId, "overview")}`;
  }
  if (isOwnWarning(kind)) return `/${serverPageHash(serverId, warningPage(kind, slug))}`;
  if (!slug) return `/${serverPageHash(serverId, "apps")}`;
  const section =
    kind === "deploy_failed"
      ? "deployments"
      : kind === "task_failed" || kind === "task_recovered"
        ? "tasks"
        : "security";
  return `/${serverPageHash(serverId, `apps/${encodeURIComponent(slug)}/${section}`)}`;
}

/**
 * Text from another server must not ping a whole chat channel, fake a second line or its
 * formatting, or contain anything a chat app turns into a link.
 */
function plainText(text: string): string {
  const oneLine = text.replace(/\p{Cf}/gu, "").replace(/[\p{Cc}\u2028\u2029]+/gu, " ");
  return redactSecrets(oneLine)
    .replace(/</g, "‹")
    .replace(/>/g, "›")
    .replace(/@(?=everyone|here)/gi, "@ ")
    .replace(/:\/\//g, ": //")
    // A look-alike dot (U+2024), because "example.com" alone also becomes a link.
    .replace(/(?<=[\p{L}\p{N}-])[.\u3002\uff0e\uff61](?=\p{L})/gu, "\u2024");
}
