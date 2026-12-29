import crypto from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { serve } from "@hono/node-server";
import {
  FLEET_LINK_KEY_FILENAME,
  RegistryStore,
  createRuntimeBridgeFromEnv,
} from "@vpsagent/shared";
import { createVpsAgentApp } from "./app.js";
import { EarlyWarnings } from "./early-warnings.js";
import { closeServers } from "./shutdown.js";
import { createWakeDoor } from "./wake-door.js";
import { handleWebSocketUpgrades, webSocketServerOptions } from "./web-sockets.js";

export * from "./admission-controller.js";
export * from "./app.js";
export * from "./auth.js";
export * from "./capacity-summary.js";
export * from "./dashboard-links.js";
export * from "./early-warnings.js";
export * from "./executor.js";
export * from "./fleet-service.js";
export * from "./github.js";
export * from "./managed-alerts.js";
export * from "./mcp-clients.js";
export * from "./mcp-gateway.js";
export * from "./mcp-resources.js";
export * from "./mcp-tools.js";
export * from "./notifications.js";
export * from "./relay-client.js";
export * from "./relay-executor.js";
export * from "./relay-hub.js";
export * from "./server-directory.js";
export * from "./sleeping-apps.js";
export * from "./telemetry.js";

const SHUTDOWN_GRACE_MS = 5_000;

function startServerFromEnv(): void {
  const port = Number.parseInt(process.env.PORT ?? "3001", 10);
  const localSetupPort = Number.parseInt(
    process.env.VPSAGENT_LOCAL_SETUP_PORT ?? "3002",
    10,
  );
  const dbPath =
    process.env.VPSAGENT_DB_PATH?.trim() || "/var/lib/vpsagent/data/registry.db";
  const appsRoot =
    process.env.VPSAGENT_APPS_ROOT?.trim() || "/var/lib/vpsagent/apps";
  const hostAppsRoot =
    process.env.VPSAGENT_HOST_APPS_ROOT?.trim() || undefined;
  const encryptionSecret =
    process.env.VPSAGENT_ENCRYPTION_SECRET?.trim() ||
    process.env.VPSAGENT_SESSION_SECRET?.trim() ||
    crypto.randomBytes(32).toString("hex");
  const sessionSecret =
    process.env.VPSAGENT_SESSION_SECRET?.trim() || encryptionSecret;

  const bridge = createRuntimeBridgeFromEnv(process.env);
  if (!bridge) {
    throw new Error(
      "VPSAGENT_RUNTIME_SOCKET or VPSAGENT_RUNTIME_URL must be configured.",
    );
  }

  const store = new RegistryStore(dbPath, { encryptionSecret });

  // Record pre-configured installer domain as pending until a live TLS check confirms it
  const initialDomain = process.env.VPSAGENT_DOMAIN?.trim();
  const initialEmail = process.env.VPSAGENT_ACME_EMAIL?.trim() || null;
  if (
    initialDomain &&
    initialDomain !== "localhost" &&
    !store.getSetupState().domain
  ) {
    store.updateSetupState({
      domain: initialDomain,
      acmeEmail: initialEmail,
      httpsActive: false,
      tlsStatus: "pending",
      tlsError: null,
    });
  }

  // Sync initial Tailscale Serve state on startup so /mcp accepts Tailscale HTTPS immediately
  if (bridge.getTailscaleStatus) {
    void bridge
      .getTailscaleStatus()
      .then((ts) => {
        const nextDomain = ts.dnsName || null;
        const nextEnabled = Boolean(ts.serveEnabled && ts.dnsName);
        const cur = store.getSetupState();
        if (
          cur.tailscaleDomain !== nextDomain ||
          cur.tailscaleServeEnabled !== nextEnabled
        ) {
          store.updateSetupState({
            tailscaleDomain: nextDomain,
            tailscaleServeEnabled: nextEnabled,
          });
        }
      })
      .catch(() => {
        // Non-fatal: Tailscale may not be installed or bridge may still be starting
      });
  }

  // 1. Primary Caddy-fronted server (strictly requires HTTPS via X-Forwarded-Proto)
  const {
    app,
    sessions,
    signInAlerts,
    executor,
    mcpSessions,
    assetCache,
    notifier,
    healthAlerter,
    telemetryCollector,
    previewSweeper,
    backupScheduler,
    admissionController,
    fleetService,
    relayHub,
    relayClient,
    serverDirectory,
    passSync,
    screenViewers,
    screenRelay,
    managedAlerts,
    generatedClaimToken,
  } = createVpsAgentApp({
    store,
    bridge,
    appsRoot,
    hostAppsRoot,
    sessionSecret,
    fleetKeyEncryptionSecret: encryptionSecret,
    fleetKeyFilePath:
      dbPath !== ":memory:"
        ? path.join(path.dirname(dbPath), FLEET_LINK_KEY_FILENAME)
        : null,
    claimToken: process.env.VPSAGENT_CLAIM_TOKEN,
    webDistDir: process.env.VPSAGENT_WEB_DIST,
    publicIp: process.env.VPSAGENT_PUBLIC_IP,
    trustProxy: process.env.VPSAGENT_TRUST_PROXY === "true",
    isLocalListener: false,
  });

  const earlyWarnings = new EarlyWarnings({ store, bridge, notifier, telemetryCollector });
  executor.restartRecovery.resume();
  void admissionController.reconcileOnStartup().catch(() => {});
  fleetService.markHubRestartStale();
  if (store.fleet.getMemberLink()?.status === "active") {
    fleetService.startMemberReporter();
  }
  relayClient.sync();
  fleetService.finishJoinInBackground();
  managedAlerts?.start();
  if (process.env.VPSAGENT_ALERT_POLL_MS !== "0") {
    healthAlerter.start();
    earlyWarnings.start();
  }
  if (process.env.VPSAGENT_TELEMETRY_POLL_MS !== "0") {
    telemetryCollector.start();
  } else {
    admissionController.ensureTelemetryRunningForEnforcement();
  }
  if (process.env.VPSAGENT_PREVIEW_SWEEP_MS !== "0") {
    previewSweeper.start();
  }
  if (process.env.VPSAGENT_BACKUP_SCHEDULER !== "0") {
    backupScheduler.start();
  }
  executor.tasks.runner.start({ schedule: process.env.VPSAGENT_TASK_SCHEDULER !== "0" });

  if (generatedClaimToken) {
    console.log(
      `[vpsagent-api] First-boot setup link ready (open via HTTPS or SSH tunnel): /#claim=${generatedClaimToken}`,
    );
  }

  const serverOptions = webSocketServerOptions;
  const servers = [serve({ fetch: app.fetch, port, serverOptions }, (info) => {
    console.log(`[vpsagent-api] Primary server listening on :${info.port}`);
  })];
  handleWebSocketUpgrades(servers[0]!, app);

  // 2. Dedicated loopback-only local setup listener (published ONLY on host 127.0.0.1:3002)
  // Shares sessions, deploy locks, MCP session store, and static cache to avoid duplicate RAM.
  if (Number.isFinite(localSetupPort) && localSetupPort > 0 && localSetupPort !== port) {
    const { app: localApp } = createVpsAgentApp({
      store,
      bridge,
      appsRoot,
      hostAppsRoot,
      sessionSecret,
      claimToken: process.env.VPSAGENT_CLAIM_TOKEN,
      webDistDir: process.env.VPSAGENT_WEB_DIST,
      publicIp: process.env.VPSAGENT_PUBLIC_IP,
      trustProxy: false,
      isLocalListener: true,
      executor,
      notifier,
      healthAlerter,
      telemetryCollector,
      previewSweeper,
      backupScheduler,
      admissionController,
      fleetService,
      shared: {
        sessions,
        signInAlerts,
        executor,
        mcpSessions,
        assetCache,
        relayHub,
        relayClient,
        serverDirectory,
        passSync,
        screenViewers,
        screenRelay,
      },
    });
    const localServer = serve(
      { fetch: localApp.fetch, port: localSetupPort, serverOptions },
      (info) => {
        console.log(
          `[vpsagent-api] Local-only SSH-tunnel setup listener on :${info.port}`,
        );
      },
    );
    handleWebSocketUpgrades(localServer, localApp);
    servers.push(localServer);
  }

  // Where Caddy asks to wake a sleeping app. Never published: only Caddy shares this network.
  // The number is also in `WAKE_UPSTREAM` in bootstrap/runtime-bridge.py.
  const wakeDoor = createWakeDoor(executor.sleeping);
  wakeDoor.on("error", (error) => {
    console.error("[vpsagent-api] Sleeping apps cannot be woken by a visit:", error.message);
  });
  // Without this door nothing may fall asleep.
  wakeDoor.on("listening", () => executor.sleeping.start());
  wakeDoor.listen(Number.parseInt(process.env.VPSAGENT_WAKE_PORT ?? "3004", 10));

  // Release waiting relay polls at once so managed servers reconnect without a long wait,
  // stop background timers, give running requests a moment to answer, and close SQLite cleanly.
  const shutdown = () => {
    // First, while the bridge still answers, so that no key or mouse button stays down.
    screenViewers.close();
    screenRelay.close();
    executor.sleeping.stop();
    executor.tasks.runner.stop();
    relayClient.stop();
    relayHub.close();
    managedAlerts?.stop();
    fleetService.stopMemberReporter();
    telemetryCollector.stop();
    healthAlerter.stop();
    earlyWarnings.stop();
    previewSweeper.stop();
    backupScheduler.stop();
    wakeDoor.close();
    wakeDoor.closeAllConnections();
    void closeServers(servers, SHUTDOWN_GRACE_MS).finally(() => {
      try {
        bridge?.close();
      } catch {
        // Ignore bridge cleanup error on exit.
      }
      try {
        store.close();
      } catch {
        // Ignore DB close error on exit.
      }
      process.exit(0);
    });
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

const isEntrypoint =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  startServerFromEnv();
}
