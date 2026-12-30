import { randomUUID } from "node:crypto";
import {
  type McpTokenRecord,
  type RegistryStore,
  type RuntimeBridge,
  RuntimeBridgeError,
  isSlugAllowedForToken,
} from "@vpsagent/shared";

const SETTING = "vps_restart_recovery";
const BOOT_TIMEOUT_MS = 10 * 60_000;
const APP_TIMEOUT_MS = 5 * 60_000;

type AppCheck = "pending" | "stopped" | "unhealthy" | "unknown" | "running" | "healthy";

export type PowerAction = "restart" | "shutdown";

interface RestartRecord {
  id: string;
  /** Missing on records saved before shutting down was possible: those are restarts. */
  kind?: PowerAction;
  previousBootId: string;
  scheduled: boolean;
  requestedAt: string;
  bootConfirmedAt: string | null;
  finishedAt: string | null;
  apps: { slug: string; status: AppCheck }[];
}

function recovered(app: RestartRecord["apps"][number]): boolean {
  return app.status === "healthy" || app.status === "running";
}

/**
 * Follows one restart or shutdown at a time, until the server has started again and its apps
 * are back. After a shutdown that is whenever the owner turns the server on.
 */
export class RestartRecovery {
  private scheduling = false;
  private monitoring = false;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(
    private readonly store: RegistryStore,
    private readonly bridge: RuntimeBridge,
  ) {}

  stop() {
    this.stopped = true;
    this.monitoring = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private read() {
    return this.store.getSetting<RestartRecord>(SETTING);
  }

  status(token?: McpTokenRecord) {
    const record = this.read();
    if (!record) return null;
    const apps = record.apps.filter(app => !token || isSlugAllowedForToken(token, app.slug));
    const phase = !record.bootConfirmedAt
      ? record.finishedAt ? "unconfirmed" : record.scheduled ? "scheduled" : "uncertain"
      : apps.every(recovered) ? "recovered" : record.finishedAt ? "incomplete" : "checking";
    return {
      id: record.id,
      kind: record.kind ?? "restart",
      requestedAt: record.requestedAt,
      bootConfirmedAt: record.bootConfirmedAt,
      ...(token?.allowedSlugs.length ? {} : { finishedAt: record.finishedAt }),
      phase,
      apps,
    };
  }

  private assertNonePending() {
    const record = this.read();
    if (record?.finishedAt === null) {
      throw new RuntimeBridgeError(
        409,
        `A ${record.kind ?? "restart"} is already being checked. Do not retry.`,
      );
    }
    return record;
  }

  async schedule(kind: PowerAction = "restart") {
    const supported = kind === "shutdown" ? this.bridge.shutdownVps : this.bridge.restartVps;
    if (!supported || !this.bridge.getVpsBootId) {
      throw new RuntimeBridgeError(
        501,
        `Update the Runtime Bridge before ${kind === "shutdown" ? "shutting down" : "restarting"} the VPS.`,
      );
    }
    if (this.scheduling) {
      throw new RuntimeBridgeError(409, "A restart or shutdown is already being checked. Do not retry.");
    }
    this.assertNonePending();
    this.scheduling = true;
    try {
      const slugs = this.store.listApps().map(app => app.slug);
      const previousBootId = await this.bridge.getVpsBootId();
      const states = await this.bridge.getStatuses(slugs);
      if (!previousBootId || slugs.some(slug => !states[slug])) {
        throw new RuntimeBridgeError(409, `Could not check the server. No ${kind} was requested.`);
      }
      const record: RestartRecord = {
        id: randomUUID(),
        kind,
        previousBootId,
        scheduled: false,
        requestedAt: new Date().toISOString(),
        bootConfirmedAt: null,
        finishedAt: null,
        apps: slugs.filter(slug => states[slug] === "running").map(slug => ({ slug, status: "pending" })),
      };
      const previous = this.assertNonePending();
      this.store.setSetting(SETTING, record);
      try {
        const result = await supported.call(this.bridge);
        record.scheduled = true;
        this.store.setSetting(SETTING, record);
        return { ...result, restartId: record.id };
      } catch (error) {
        if (error instanceof RuntimeBridgeError && error.statusCode >= 400 && error.statusCode < 500) {
          this.store.setSetting(SETTING, previous);
          throw error;
        }
        throw new RuntimeBridgeError(503, `The ${kind} could not be confirmed. Check restart status before trying again.`);
      }
    } finally {
      this.scheduling = false;
      this.resume(5_000);
    }
  }

  resume(initialDelayMs = 0) {
    if (this.stopped || this.monitoring) return;
    let pending = false;
    try {
      pending = this.read()?.finishedAt === null;
    } catch {
      return;
    }
    if (!pending) return;
    this.monitoring = true;
    const poll = async () => {
      this.timer = null;
      if (this.stopped) {
        this.monitoring = false;
        return;
      }
      try {
        await this.check();
        if (!this.stopped && this.read()?.finishedAt === null) {
          this.timer = setTimeout(poll, 5_000);
          this.timer.unref();
          return;
        }
        this.monitoring = false;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        const code =
          typeof err === "object" && err !== null && "code" in err
            ? String((err as { code?: unknown }).code)
            : "";
        if (
          this.stopped ||
          code === "ERR_INVALID_STATE" ||
          /database is not open/i.test(msg)
        ) {
          this.monitoring = false;
          return;
        }
        // Keep retrying on transient errors (e.g. SQLITE_BUSY) until recovery finishes or stop() is called.
        this.timer = setTimeout(poll, 5_000);
        this.timer.unref();
      }
    };
    if (initialDelayMs > 0) {
      this.timer = setTimeout(poll, initialDelayMs);
      this.timer.unref();
    } else {
      void poll();
    }
  }

  async check() {
    const record = this.read();
    if (!record || record.finishedAt || this.scheduling) return;
    if (!record.bootConfirmedAt) {
      const bootId = (await this.bridge.getVpsBootId?.().catch(() => null)) ?? null;
      if (bootId && bootId !== record.previousBootId) {
        record.bootConfirmedAt = new Date().toISOString();
        this.store.setSetting(SETTING, record);
      } else {
        // After hours switched off, the bridge may start a little later than this. Only its answer
        // proves that a shutdown never happened.
        const isKnown = bootId !== null || record.kind !== "shutdown";
        if (isKnown && Date.now() - Date.parse(record.requestedAt) >= BOOT_TIMEOUT_MS) {
          record.finishedAt = new Date().toISOString();
          this.store.setSetting(SETTING, record);
        }
        return;
      }
    }
    const remaining = record.apps.filter(app => !recovered(app));
    for (let offset = 0; offset < remaining.length; offset += 4) {
      await Promise.all(remaining.slice(offset, offset + 4).map(async app => {
        app.status = await this.checkApp(app.slug).catch(() => "unknown" as const);
      }));
    }
    if (record.apps.every(recovered) || Date.now() - Date.parse(record.bootConfirmedAt) >= APP_TIMEOUT_MS) {
      record.finishedAt = new Date().toISOString();
    }
    this.store.setSetting(SETTING, record);
  }

  private async checkApp(slug: string): Promise<AppCheck> {
    const app = this.store.getApp(slug);
    if (!app) return "unknown";
    const { probeHttp, internalPort, probePath } = app;
    const result = await this.bridge.inspectWorkload(slug, { probeHttp, internalPort, probePath });
    if (result.status === "stopped") return "stopped";
    if (result.status !== "running" || !result.containers.length ||
        result.containers.some(container => !container.running || container.healthStatus === "unhealthy") ||
        (probeHttp && !result.httpProbe?.ok)) return "unhealthy";
    if (result.containers.some(container => container.healthStatus === "starting")) return "pending";
    const primary = result.containers.find(
      container => container.name === `vpsagent-app-${slug}`,
    );
    return probeHttp || primary?.healthStatus === "healthy" ? "healthy" : "running";
  }
}
