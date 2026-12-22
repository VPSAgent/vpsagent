import { type RegistryStore, type RelayEvent, redactSecrets, sha256Base64Url } from "@vpsagent/shared";
import { serverPageHash } from "./dashboard-links.js";
import type { NotificationMessageEvent, NotificationService } from "./notifications.js";
import { SlidingWindowRateLimiter } from "./rate-limiter.js";
import type { RelayHub } from "./relay-hub.js";

const DEFAULT_OFFLINE_AFTER_MS = 5 * 60_000;
const WINDOW_MS = 10 * 60_000;
const MAX_ALERTS_PER_WINDOW = 30;
const REPEAT_WINDOW_MS = 60_000;
/** Servers already reported as unreachable, so a restart of this server never repeats it. */
const OFFLINE_SETTING = "fleet_offline_alerted";

type AlertEvent = Extract<RelayEvent, { type: "alert" }>;

/** Main-server side of alerts: passes on those of managed servers and notices silent ones. */
export class ManagedServerAlerts {
  private readonly limiter = new SlidingWindowRateLimiter();
  private readonly offlineTimers = new Map<string, NodeJS.Timeout>();
  private readonly offlineAfterMs: number;

  constructor(
    private readonly store: RegistryStore,
    private readonly hub: RelayHub,
    private readonly notifier: NotificationService,
    options: { offlineAfterMs?: number | undefined } = {},
  ) {
    this.offlineAfterMs = options.offlineAfterMs ?? DEFAULT_OFFLINE_AFTER_MS;
    hub.onEvent((serverId, event) => {
      if (event.type === "alert") this.forward(serverId, event);
    });
    hub.onConnectionChange((serverId) => this.watch(serverId));
  }

  /** After a restart every server gets the full time to reconnect before it counts as silent. */
  start(): void {
    for (const { serverId } of this.store.fleet.listMembers()) this.watch(serverId);
  }

  stop(): void {
    for (const timer of this.offlineTimers.values()) clearTimeout(timer);
    this.offlineTimers.clear();
  }

  private forward(serverId: string, event: AlertEvent): void {
    const name = this.managedName(serverId);
    if (!name) return;
    const nowMs = Date.now();
    // A digest, because the limiter keeps its keys and this text is long.
    const same = `same:${serverId}:${sha256Base64Url(JSON.stringify(event))}`;
    if (
      !this.limiter.check(same, 1, REPEAT_WINDOW_MS, nowMs) ||
      !this.limiter.check(`all:${serverId}`, MAX_ALERTS_PER_WINDOW, WINDOW_MS, nowMs)
    ) {
      return;
    }
    this.send({
      kind: event.kind,
      title: `[${name}] ${plainText(event.title).replace(/^VPSAgent: /, "")}`,
      body: plainText(event.message),
      slug: event.slug,
      linkPath: alertLink(serverId, event),
    });
  }

  private watch(serverId: string): void {
    const name = this.managedName(serverId);
    if (name && !this.hub.isConnected(serverId)) {
      if (this.offlineTimers.has(serverId) || this.alerted().includes(serverId)) return;
      const timer = setTimeout(() => this.reportOffline(serverId), this.offlineAfterMs);
      timer.unref();
      this.offlineTimers.set(serverId, timer);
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

  private reportOffline(serverId: string): void {
    this.offlineTimers.delete(serverId);
    const name = this.managedName(serverId);
    if (!name || this.hub.isConnected(serverId)) return;
    this.store.setSetting(OFFLINE_SETTING, [...this.alerted(), serverId]);
    this.send({
      kind: "server_offline",
      title: `[${name}] Server cannot be reached`,
      body: `"${name}" has not been in contact for ${Math.round(this.offlineAfterMs / 60_000)} minutes. Its apps may still be running. Check the server and its internet connection.`,
      linkPath: "/#servers",
    });
  }

  private alerted(): string[] {
    return this.store.getSetting<string[]>(OFFLINE_SETTING) ?? [];
  }

  /** Null for servers that were removed, blocked or are watch only. */
  private managedName(serverId: string): string | null {
    const member = this.store.fleet.getMember(serverId);
    return member?.relayOpenedAt && (member.status === "active" || member.status === "paused")
      ? member.label
      : null;
  }

  private send(event: NotificationMessageEvent): void {
    void this.notifier.sendMessage(event).catch(() => {});
  }
}

function alertLink(serverId: string, { kind, slug }: AlertEvent): string {
  if (kind === "approval") return "/#approvals";
  if (kind === "backup_failed") return `/${serverPageHash(serverId, "settings/backups")}`;
  if (!slug) return `/${serverPageHash(serverId, "apps")}`;
  const section = kind === "deploy_failed" ? "deployments" : "security";
  return `/${serverPageHash(serverId, `apps/${encodeURIComponent(slug)}/${section}`)}`;
}

/** Text from another server must not ping a whole chat channel or fake its formatting. */
function plainText(text: string): string {
  return redactSecrets(text)
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/</g, "‹")
    .replace(/>/g, "›")
    .replace(/@(?=everyone|here)/gi, "@ ");
}
