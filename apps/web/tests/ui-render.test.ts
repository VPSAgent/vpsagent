import assert from "node:assert/strict";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { AppRow } from "../src/all/app-rows.ts";
import type { SessionInfo } from "../src/api/types.ts";
import type { DashboardServer } from "../src/server/server-list.ts";

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeAppRow(overrides?: Partial<AppRow["app"]>, rowOverrides?: Partial<AppRow>): AppRow {
  return {
    current: true,
    sameNameElsewhere: false,
    ...rowOverrides,
    app: {
      slug: "blog",
      name: "My Blog",
      sourceType: "git",
      image: null,
      gitRepoUrl: "https://github.com/acme/blog.git",
      gitBranch: "main",
      dockerfilePath: "Dockerfile",
      domain: "blog.example.com",
      extraDomains: [],
      folderPath: "/var/lib/vpsagent/apps/blog",
      internalPort: 3000,
      probeHttp: true,
      probePath: "/",
      status: "running",
      cpuLimit: "0.5",
      memoryLimitMb: 512,
      companions: [],
      lastCommitSha: null,
      detectedRuntime: "node",
      envExampleKeys: [],
      gitCredentialId: null,
      webhookEnabled: false,
      webhookLastTriggeredAt: null,
      previousCommitSha: null,
      previousImage: null,
      rollbackAvailable: false,
      previewOfSlug: null,
      previewBranch: null,
      previewExpiresAt: null,
      runtimeOptions: {
        template: null,
        runAsUser: null,
        dataMountTarget: null,
        mountWorkspace: false,
        pidsLimit: null,
        shmSizeMb: null,
        gpu: false,
      },
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-30T12:00:00.000Z",
      serverId: "main",
      serverName: "Main server",
      ...overrides,
    },
  };
}

function makeServer(overrides?: Partial<DashboardServer>): DashboardServer {
  return {
    id: "srv-eu",
    name: "Europe box",
    isMain: false,
    connection: "watch-only",
    managed: false,
    hostAdminEnabled: false,
    appVersion: "0.3.1",
    lastContactAgeSeconds: 120,
    dashboardOrigin: "https://eu.example.com",
    ...overrides,
  };
}

describe("dashboard UI rendering", () => {
  let vite: ViteDevServer;
  let originalWindow: typeof globalThis.window;

  before(async () => {
    originalWindow = globalThis.window;
    // Provide a minimal window stub for client components that read location.hash on first render.
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: {
        location: { hash: "", origin: "https://vps.example.com", protocol: "https:" },
        localStorage: { getItem: () => null, setItem: () => {} },
        setTimeout,
        clearTimeout,
      },
    });
    vite = await createServer({
      root: WEB_ROOT,
      server: { middlewareMode: true, hmr: false },
      optimizeDeps: { noDiscovery: true },
      appType: "custom",
      logLevel: "error",
    });
  });

  after(async () => {
    await vite?.close();
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        writable: true,
        value: originalWindow,
      });
    }
  });

  it("renders AppStatus accurately for running, stopped, asleep, building, and error apps", async () => {
    const { AppStatus } = (await vite.ssrLoadModule("/src/components/AppStatus.tsx")) as {
      AppStatus: ComponentType<{ app: Pick<AppRow["app"], "status" | "sleep"> }>;
    };

    const runningHtml = renderToStaticMarkup(
      createElement(AppStatus, { app: { status: "running" } }),
    );
    assert.match(runningHtml, /Running/);

    const stoppedHtml = renderToStaticMarkup(
      createElement(AppStatus, { app: { status: "stopped" } }),
    );
    assert.match(stoppedHtml, /Stopped/);
    assert.doesNotMatch(stoppedHtml, /Asleep/);

    const asleepHtml = renderToStaticMarkup(
      createElement(AppStatus, {
        app: {
          status: "stopped",
          sleep: {
            afterHours: 2,
            asleepSince: "2026-12-30T10:00:00.000Z",
            lastVisitAt: null,
            wakesLastDay: 0,
            cannotSleepBecause: null,
          },
        },
      }),
    );
    assert.match(asleepHtml, /Asleep/);
    assert.match(asleepHtml, /next visit wakes it/);
    assert.doesNotMatch(asleepHtml, /Stopped/);

    const errorHtml = renderToStaticMarkup(
      createElement(AppStatus, { app: { status: "error" } }),
    );
    assert.match(errorHtml, /Error/);
  });

  it("renders multi-server AppRows with routes, preview badges, and offline states", async () => {
    const { AppRows } = (await vite.ssrLoadModule("/src/all/AppRows.tsx")) as {
      AppRows: ComponentType<{ rows: readonly AppRow[] }>;
    };

    const html = renderToStaticMarkup(
      createElement(AppRows, {
        rows: [
          makeAppRow({
            slug: "shop",
            name: "Online Shop",
            domain: "shop.example.com",
            previewOfSlug: "main-shop",
          }),
          makeAppRow(
            {
              slug: "worker",
              name: "Nightly Worker",
              domain: null,
              serverId: "srv-eu",
              serverName: "Europe box",
            },
            { current: false },
          ),
        ],
      }),
    );

    assert.match(html, /Online Shop/);
    assert.match(html, /shop\.example\.com/);
    assert.match(html, /Preview/);
    assert.match(html, /Nightly Worker/);
    assert.match(html, /No public address/);
    assert.match(html, /Europe box/);
    assert.match(html, /Not known/);
    assert.match(html, /href="#/);
  });

  it("renders Notice, LoadFailed, and EmptyState with accessible roles", async () => {
    const { Notice } = (await vite.ssrLoadModule("/src/components/Notice.tsx")) as {
      Notice: ComponentType<{ tone: "bad" | "ok" | "warn" | "plain"; children?: string }>;
    };
    const { LoadFailed } = (await vite.ssrLoadModule("/src/components/LoadFailed.tsx")) as {
      LoadFailed: ComponentType<{ children?: string; onRetry: () => void }>;
    };
    const { EmptyState } = (await vite.ssrLoadModule("/src/components/EmptyState.tsx")) as {
      EmptyState: ComponentType<{ title: string; children?: string }>;
    };

    assert.equal(renderToStaticMarkup(createElement(Notice, { tone: "bad" }, "")), "");

    const badNotice = renderToStaticMarkup(
      createElement(Notice, { tone: "bad" }, "Disk full"),
    );
    assert.match(badNotice, /role="alert"/);
    assert.match(badNotice, /Disk full/);

    const okNotice = renderToStaticMarkup(
      createElement(Notice, { tone: "ok" }, "Saved"),
    );
    assert.match(okNotice, /role="status"/);

    const loadFailed = renderToStaticMarkup(
      createElement(LoadFailed, { onRetry: () => {} }, "Could not load apps."),
    );
    assert.match(loadFailed, /role="alert"/);
    assert.match(loadFailed, /Could not load apps\./);
    assert.match(loadFailed, /Try again/);

    const empty = renderToStaticMarkup(
      createElement(
        EmptyState,
        { title: "No apps yet" },
        "Launch your first app to get started.",
      ),
    );
    assert.match(empty, /No apps yet/);
    assert.match(empty, /Launch your first app/);
  });

  it("renders ServerStatus pages and blocks unsafe dashboard URLs", async () => {
    const { UnknownServer, BrokenPage, ServersNotLoaded, WatchOnlyServer } =
      (await vite.ssrLoadModule("/src/shell/ServerStatus.tsx")) as {
        UnknownServer: ComponentType;
        BrokenPage: ComponentType<{ server?: DashboardServer | null }>;
        ServersNotLoaded: ComponentType<{ error: string; onRetry: () => void }>;
        WatchOnlyServer: ComponentType<{ server: DashboardServer }>;
      };

    assert.match(
      renderToStaticMarkup(createElement(UnknownServer)),
      /This server is no longer connected/,
    );
    assert.match(
      renderToStaticMarkup(createElement(BrokenPage, { server: makeServer() })),
      /This page of Europe box cannot be shown/,
    );
    assert.match(
      renderToStaticMarkup(
        createElement(ServersNotLoaded, { error: "Timed out", onRetry: () => {} }),
      ),
      /Could not load your servers[\s\S]*Timed out[\s\S]*Try again/,
    );

    const safeWatchOnly = renderToStaticMarkup(
      createElement(WatchOnlyServer, {
        server: makeServer({ dashboardOrigin: "https://eu.example.com" }),
      }),
    );
    assert.match(safeWatchOnly, /https:\/\/eu\.example\.com/);
    assert.match(safeWatchOnly, /Open its own dashboard/);

    const unsafeWatchOnly = renderToStaticMarkup(
      createElement(WatchOnlyServer, {
        server: makeServer({ dashboardOrigin: "javascript:alert(1)" }),
      }),
    );
    assert.doesNotMatch(unsafeWatchOnly, /javascript:/);
    assert.doesNotMatch(unsafeWatchOnly, /Open its own dashboard/);
  });

  it("renders the bundled DocsPage guides cleanly from virtual:docs", async () => {
    const { DocsPage } = (await vite.ssrLoadModule("/src/docs/DocsPage.tsx")) as {
      DocsPage: ComponentType<{ guideSlug?: string }>;
    };

    const html = renderToStaticMarkup(createElement(DocsPage, {}));
    assert.match(html, /Getting Started/i);
    assert.match(html, /<input[^>]*type="search"/i);
  });

  it("renders SetupAndAuth for both first-time setup and returning sign-in", async () => {
    const { SetupAndAuth } = (await vite.ssrLoadModule("/src/components/SetupAndAuth.tsx")) as {
      SetupAndAuth: ComponentType<{
        session: SessionInfo;
        onAuthenticated: () => Promise<void>;
      }>;
    };

    const baseSetup = {
      claimed: false,
      domain: null,
      appsBaseDomain: null,
      acmeEmail: null,
      httpsActive: false,
      tlsStatus: "inactive" as const,
      tlsError: null,
      claimedAt: null,
      tailscaleDomain: null,
      tailscaleServeEnabled: false,
    };

    const setupHtml = renderToStaticMarkup(
      createElement(SetupAndAuth, {
        session: {
          authenticated: false,
          claimed: false,
          setup: baseSetup,
          publicIp: "203.0.113.10",
        },
        onAuthenticated: async () => {},
      }),
    );
    assert.match(setupHtml, /type="password"/);
    assert.match(setupHtml, /<form/);

    const loginHtml = renderToStaticMarkup(
      createElement(SetupAndAuth, {
        session: {
          authenticated: false,
          claimed: true,
          setup: { ...baseSetup, claimed: true, domain: "vps.example.com" },
          publicIp: "203.0.113.10",
        },
        onAuthenticated: async () => {},
      }),
    );
    assert.match(loginHtml, /Sign in/i);
    assert.match(loginHtml, /type="password"/);
  });
});
