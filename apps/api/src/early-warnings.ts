import {
  EARLY_WARNING_SWITCH,
  type OwnWarningKind,
  type RegistryStore,
  type RuntimeBridge,
  type RuntimeCoreUpdateStatus,
  type RuntimeHostStatsResult,
  type RuntimeTlsCheckResult,
  type TelemetrySample,
} from "@vpsagent/shared";
import type { NotificationMessageEvent, NotificationService } from "./notifications.js";
import type { TelemetryCollector } from "./telemetry.js";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** The first number starts a warning, the second ends it. In between nothing changes. */
const DISK_PERCENT = { warn: 90, clear: 85 };
const MEMORY_PERCENT = { warn: 90, clear: 85 };
/** Memory must stay on one side of its limit for this long. */
const MEMORY_WINDOW_MS = 15 * MINUTE_MS;
/** With a longer hole in the measurements nobody knows what happened in between. */
const MAX_MEASUREMENT_GAP_MS = 3 * MINUTE_MS;
/**
 * Certificates are renewed with a third of their life left. One with less than a week, or
 * for short-lived ones less than a sixth, is late.
 */
const CERTIFICATE_LEFT_MS = 7 * DAY_MS;
const CERTIFICATE_LEFT_SHARE = 1 / 6;
const CERTIFICATE_CHECK_MS = 6 * 60 * MINUTE_MS;
/** One failed try can be a hiccup. */
const CERTIFICATE_FAILURES = 2;
const UPDATE_CHECK_MS = 30 * MINUTE_MS;
/** Without a visit to the Updates page nobody else looks for a new version. */
const UPDATE_LOOKUP_MS = DAY_MS;
/** After a message could not be delivered, or for another look at something odd. */
const RETRY_MS = 30 * MINUTE_MS;

const SETTING = "early_warnings";

interface SavedState {
  /** Warnings the owner knows about and that are not over, with what they were about. */
  told: Record<string, string>;
  /** Addresses whose certificate worked before. A new one may still be waiting for its first. */
  worked: string[];
}

/** Null is "unknown" or "between the limits": it neither starts nor ends a warning. */
type Verdict = "bad" | "ok" | null;

interface Finding {
  key: string;
  verdict: Verdict;
  /** Another value makes it news again, for example the next version of VPSAgent. */
  about?: string;
}

type Message = Pick<NotificationMessageEvent, "title" | "body" | "slug">;

/** The dashboard page, below its server, that helps with a warning. */
export function warningPage(kind: OwnWarningKind, slug: string | null | undefined): string {
  switch (kind) {
    case "disk_full":
    case "memory_low":
      return "monitor";
    case "certificate_problem":
      return slug ? `apps/${encodeURIComponent(slug)}/domain` : "overview";
    case "update_waiting":
      return "settings/updates";
    case "restart_needed":
      return "settings/general";
  }
}

const judge = (percent: number, { warn, clear }: { warn: number; clear: number }): Verdict =>
  percent >= warn ? "bad" : percent <= clear ? "ok" : null;

/** Every disk by what it is used for, which stays the same across restarts. */
function readDisks({ disk, filesystems = [] }: RuntimeHostStatsResult) {
  const disks: { name: string; percent: number }[] = filesystems
    .filter((d) => d.totalMb > 0)
    .map((d) => ({ name: d.coveredRoles[0]!, percent: (1 - d.freeMb / d.totalMb) * 100 }));
  const isKnown = filesystems.some((d) => d.deviceId === disk.deviceId);
  // An older bridge does not say which disk this is. It is most likely one of the others.
  if (disk.totalGb > 0 && !isKnown && (disk.deviceId !== undefined || disks.length === 0)) {
    disks.push({ name: "system", percent: disk.usedPercent });
  }
  return disks;
}

function judgeMemory(samples: readonly TelemetrySample[], nowMs: number): Verdict {
  const measured = samples
    // The bridge reports all memory as used when it could not read it.
    .filter((s) => s.memoryTotalMb > 0 && s.memoryUsedMb < s.memoryTotalMb)
    .map((s) => ({ atMs: Date.parse(s.collectedAt), percent: s.memoryPercent }));
  // From the last measurement before the window on, so that it is covered from its start.
  const first = measured.findLastIndex((s) => s.atMs <= nowMs - MEMORY_WINDOW_MS);
  if (first < 0) return null;
  const inWindow = measured.slice(first);
  const times = [...inWindow.map((s) => s.atMs), nowMs];
  if (times.some((atMs, i) => i > 0 && atMs - times[i - 1]! > MAX_MEASUREMENT_GAP_MS)) return null;
  const verdicts = new Set(inWindow.map((s) => judge(s.percent, MEMORY_PERCENT)));
  return verdicts.size === 1 ? [...verdicts][0]! : null;
}

function judgeUpdate(status: RuntimeCoreUpdateStatus): Omit<Finding, "key"> {
  const isGit = status.updateSource === "git";
  const isUnknown =
    status.state === "updating" ||
    !status.checkedAt ||
    // Also with an answer from Git: taking turns between the two would tell the same news twice.
    status.releaseStatus === "unavailable" ||
    (isGit ? !status.latestCommit : status.releaseStatus === "unchecked");
  if (isUnknown) return { verdict: null };
  // An update by hand on the server leaves the last answer about the newest version behind.
  const isInstalled = !isGit && !!status.latestVersion && status.latestVersion === status.currentVersion;
  if (!status.updateAvailable || isInstalled) return { verdict: "ok" };
  return {
    verdict: "bad",
    // The branch of a source checkout can move every day. That is not news every day.
    about: isGit ? "git" : (status.latestReleaseTag ?? status.latestVersion ?? "release"),
  };
}

/**
 * Tells the owner before something breaks, once each time it happens. Every server looks only
 * at itself; a managed one sends through the main server like all its alerts.
 */
export class EarlyWarnings {
  private readonly store: RegistryStore;
  private readonly bridge: RuntimeBridge;
  private readonly notifier: NotificationService;
  private readonly telemetryCollector: TelemetryCollector;
  private readonly now: () => number;
  private readonly state: SavedState;
  private readonly retryAt = new Map<OwnWarningKind, number>();
  private readonly certificateFailures = new Map<string, number>();
  private nextCertificateCheckAt = 0;
  private nextUpdateCheckAt = 0;
  private timer: NodeJS.Timeout | null = null;
  private readonly busy = new Set<string>();

  constructor(options: {
    store: RegistryStore;
    bridge: RuntimeBridge;
    notifier: NotificationService;
    telemetryCollector: TelemetryCollector;
    now?: () => number;
  }) {
    this.store = options.store;
    this.bridge = options.bridge;
    this.notifier = options.notifier;
    this.telemetryCollector = options.telemetryCollector;
    this.now = options.now ?? Date.now;
    const saved = this.store.getSetting<Partial<SavedState>>(SETTING);
    this.state = { told: { ...saved?.told }, worked: [...(saved?.worked ?? [])] };
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.checkNow(), MINUTE_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Side by side, so that a slow network never holds up a warning about a full disk. */
  async checkNow(): Promise<void> {
    await Promise.all([
      this.run("server", () => this.checkServer()),
      this.run("certificates", () => this.checkCertificates()),
      this.run("update", () => this.checkUpdate()),
    ]);
  }

  private async run(name: string, check: () => Promise<void>): Promise<void> {
    if (this.busy.has(name)) return;
    this.busy.add(name);
    try {
      await check();
    } catch {
      // No answer is "unknown". The next round tries again.
    } finally {
      this.busy.delete(name);
    }
  }

  private async checkServer(): Promise<void> {
    const nowMs = this.now();
    await this.settle(
      "memory_low",
      [
        {
          key: "memory",
          verdict: judgeMemory(
            this.store.listTelemetrySamples({
              sinceIso: new Date(
                nowMs - MEMORY_WINDOW_MS - MAX_MEASUREMENT_GAP_MS,
              ).toISOString(),
            }),
            nowMs,
          ),
        },
      ],
      () => ({
        title: "VPSAgent: Server is short on memory",
        body: `Memory has been at least ${MEMORY_PERCENT.warn}% full for ${MEMORY_WINDOW_MS / MINUTE_MS} minutes. Apps can become slow or stop. What to do: open Monitor to see which app uses the most, then stop or restart it, or get a server with more memory.`,
      }),
    );

    const { latestStats, receivedAgeSeconds } =
      this.telemetryCollector.getRawCapacityTelemetry(nowMs);
    if (!latestStats || (receivedAgeSeconds ?? Infinity) * 1000 > MAX_MEASUREMENT_GAP_MS) return;
    const disks = readDisks(latestStats);
    await this.settle(
      "disk_full",
      disks.map((d) => ({ key: `disk:${d.name}`, verdict: judge(d.percent, DISK_PERCENT) })),
      (due) => {
        const fullest = Math.max(
          ...disks.filter((d) => due.includes(`disk:${d.name}`)).map((d) => d.percent),
        );
        return {
          title: "VPSAgent: Disk is almost full",
          body: `The disk is ${Math.floor(fullest)}% full. When it is full, apps, backups and updates stop working. What to do: delete apps and previews you no longer need, ask your AI to clean up unused Docker files, or get a bigger disk from your hosting company.`,
        };
      },
    );
    const { restartRequired } = latestStats;
    await this.settle(
      "restart_needed",
      [
        {
          key: "restart",
          verdict: restartRequired === undefined ? null : restartRequired ? "bad" : "ok",
        },
      ],
      () => ({
        title: "VPSAgent: Server needs a restart",
        body: "The operating system installed updates, usually security fixes, that only work after a restart. What to do: pick a quiet moment, open Settings > General and click Restart server. If that is switched off, restart it at your hosting company. Your apps are offline for a few minutes and start again by themselves.",
      }),
    );
  }

  private async checkCertificates(): Promise<void> {
    const nowMs = this.now();
    if (!this.bridge.checkCoreTls || !this.isWanted("certificate_problem")) return;
    if (nowMs < this.nextCertificateCheckAt) return;
    this.nextCertificateCheckAt = nowMs + CERTIFICATE_CHECK_MS;

    const { domain: dashboard, tlsStatus } = this.store.getSetupState();
    const slugs = new Map<string, string | null>();
    for (const app of this.store.listApps()) {
      if (!app.domain) continue;
      for (const domain of [app.domain, ...app.extraDomains.map((d) => d.domain)]) {
        slugs.set(domain, app.slug);
      }
    }
    if (dashboard && dashboard !== "localhost") slugs.set(dashboard, null);
    this.forgetOtherAddresses(slugs);

    const findings: Finding[] = [];
    for (const domain of slugs.keys()) {
      const hasWorked =
        this.state.worked.includes(domain) || (domain === dashboard && tlsStatus === "active");
      const checked = await this.bridge.checkCoreTls(domain).catch(() => null);
      findings.push({
        key: `certificate:${domain}`,
        verdict: checked && this.judgeCertificate(domain, checked, hasWorked),
      });
    }
    const isSettled = await this.settle("certificate_problem", findings, (due) => {
      const domains = due.map((key) => key.slice("certificate:".length));
      const slug = domains.length === 1 ? slugs.get(domains[0]!) : null;
      return {
        title:
          domains.length === 1
            ? `VPSAgent: Certificate problem for ${domains[0]}`
            : `VPSAgent: Certificate problem for ${domains.length} addresses`,
        body: `The certificate, which makes https:// work, was not renewed in time for: ${listDomains(domains)}. Without a valid one, browsers show a warning instead of the page. What to do: check that the address still points to this server and that ports 80 and 443 are open. VPSAgent then renews it by itself.`,
        slug: slug ?? null,
      };
    });
    const isUnsure = [...this.certificateFailures.values()].some((n) => n < CERTIFICATE_FAILURES);
    if (!isSettled || isUnsure) {
      this.nextCertificateCheckAt = this.now() + RETRY_MS;
    }
  }

  private judgeCertificate(
    domain: string,
    { tlsStatus, tlsError, issuedAt, expiresAt }: RuntimeTlsCheckResult,
    hasWorked: boolean,
  ): Verdict {
    if (tlsStatus === "active") {
      this.certificateFailures.delete(domain);
      if (!this.state.worked.includes(domain)) {
        this.state.worked.push(domain);
        this.save();
      }
      const endMs = Date.parse(expiresAt ?? "");
      const lifeMs = endMs - Date.parse(issuedAt ?? "");
      if (!(lifeMs > 0)) return null;
      const limitMs = Math.min(CERTIFICATE_LEFT_MS, lifeMs * CERTIFICATE_LEFT_SHARE);
      const leftMs = endMs - this.now();
      return leftMs <= limitMs ? "bad" : leftMs > 2 * limitMs ? "ok" : null;
    }
    // "pending" is a server that did not answer, which says nothing about its certificate.
    if (tlsStatus !== "failed") return null;
    if (/certificate has expired/i.test(tlsError ?? "")) return "bad";
    if (!hasWorked) return null;
    const failures = (this.certificateFailures.get(domain) ?? 0) + 1;
    this.certificateFailures.set(domain, failures);
    return failures >= CERTIFICATE_FAILURES ? "bad" : null;
  }

  /** An address that is no longer used has no certificate to worry about. */
  private forgetOtherAddresses(used: ReadonlyMap<string, unknown>): void {
    const { told, worked } = this.state;
    const isGone = (key: string) =>
      key.startsWith("certificate:") && !used.has(key.slice("certificate:".length));
    const goneKeys = Object.keys(told).filter(isGone);
    const stillWorked = worked.filter((domain) => used.has(domain));
    for (const domain of this.certificateFailures.keys()) {
      if (!used.has(domain)) this.certificateFailures.delete(domain);
    }
    if (goneKeys.length === 0 && stillWorked.length === worked.length) return;
    for (const key of goneKeys) delete told[key];
    this.state.worked = stillWorked;
    this.save();
  }

  private async checkUpdate(): Promise<void> {
    const nowMs = this.now();
    if (!this.bridge.getCoreUpdateStatus || !this.isWanted("update_waiting")) return;
    if (nowMs < this.nextUpdateCheckAt) return;
    this.nextUpdateCheckAt = nowMs + UPDATE_CHECK_MS;

    let status = await this.bridge.getCoreUpdateStatus();
    const ageMs = nowMs - Date.parse(status.checkedAt ?? "");
    if (status.state !== "updating" && !(ageMs < UPDATE_LOOKUP_MS) && this.bridge.checkCoreUpdate) {
      status = await this.bridge.checkCoreUpdate();
    }
    const finding = judgeUpdate(status);
    const version = finding.about === "git" ? null : finding.about;
    const isSettled = await this.settle("update_waiting", [{ key: "update", ...finding }], () => ({
      title: version
        ? `VPSAgent: Version ${version.replace(/^v/i, "")} is ready to install`
        : "VPSAgent: An update is ready to install",
      body: "A new version of VPSAgent is available, often with fixes and security improvements. What to do: open Settings > Updates and click Update now. It takes 1 to 2 minutes and your apps keep running.",
    }));
    if (!isSettled) this.nextUpdateCheckAt = this.now() + RETRY_MS;
  }

  /**
   * Ends the warnings that are over and sends one message about those that are new. They count
   * as told only once the message was accepted. False when it has to be tried again.
   */
  private async settle(
    kind: OwnWarningKind,
    findings: readonly Finding[],
    describe: (dueKeys: string[]) => Message,
  ): Promise<boolean> {
    const { told } = this.state;
    const over = findings.filter((f) => f.verdict === "ok" && f.key in told);
    if (over.length > 0) {
      for (const { key } of over) delete told[key];
      this.save();
    }
    const due = findings.filter((f) => f.verdict === "bad" && told[f.key] !== (f.about ?? ""));
    if (due.length === 0) return true;
    if (!this.isWanted(kind)) return true;
    if ((this.retryAt.get(kind) ?? 0) > this.now()) return false;

    const message = describe(due.map((f) => f.key));
    const { ok } = await this.notifier
      .sendMessage({ kind, ...message, linkPath: `/#/${warningPage(kind, message.slug)}` })
      .catch(() => ({ ok: false }));
    if (!ok) {
      this.retryAt.set(kind, this.now() + RETRY_MS);
      return false;
    }
    this.retryAt.delete(kind);
    for (const { key, about } of due) told[key] = about ?? "";
    this.save();
    return true;
  }

  /** On a managed server the switches of the main server decide. */
  private isWanted(kind: OwnWarningKind): boolean {
    if (this.notifier.sendsToMainServer()) return true;
    const settings = this.store.getNotificationSettings();
    return settings.enabled && settings.channel !== "none" && settings[EARLY_WARNING_SWITCH[kind]];
  }

  private save(): void {
    this.store.setSetting(SETTING, this.state);
  }
}

const MAX_LISTED = 5;

function listDomains(domains: readonly string[]): string {
  const more = domains.length - MAX_LISTED;
  return `${domains.slice(0, MAX_LISTED).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}
