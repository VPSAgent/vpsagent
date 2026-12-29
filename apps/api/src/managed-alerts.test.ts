import { afterEach, describe, expect, it, vi } from "vitest";
import { type RelayAlert, generateRandomNonce } from "@vpsagent/shared";
import type { VpsAgentAppOptions } from "./app.js";
import {
  type TestNode,
  addApp,
  createInProcessHubTransport,
  createNode,
  createPass,
  joinAndConnect,
  tool,
  waitFor,
} from "./fleet.test-support.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanups.splice(0).reverse()) close();
  vi.restoreAllMocks();
});

async function startMain(app: Partial<VpsAgentAppOptions> = {}) {
  const main = await createNode({ domain: "main.example.com", app });
  cleanups.push(main.close);
  return main;
}

async function addServer(
  main: TestNode,
  label: string,
  app: Partial<VpsAgentAppOptions> = {},
  transport = createInProcessHubTransport(main.app),
) {
  const node = await createNode({ domain: `${label.toLowerCase()}.example.com`, transport, app });
  cleanups.push(node.close);
  const id = await joinAndConnect(main, node, label);
  await waitFor(() => (node.relayClient as unknown as { sessionId: string | null }).sessionId !== null);
  return { node, id };
}

describe("alerts from managed servers", () => {
  const recorder = () => {
    const sent: any[] = [];
    const notificationFetchFn = (async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response("ok");
    }) as unknown as typeof fetch;
    const lookupFn = (async () => [{ address: "93.184.216.34", family: 4 }]) as any;
    return { sent, app: { notificationFetchFn, lookupFn } };
  };
  const enable = (node: TestNode) =>
    node.store.updateNotificationSettings({
      enabled: true,
      channel: "webhook",
      webhookUrl: "https://hooks.example.com/x",
    });

  it("go through main only, with the server's name, link and no secrets", async () => {
    const onMain = recorder();
    const onLondon = recorder();
    const main = await startMain(onMain.app);
    const { node: london, id } = await addServer(main, "London", onLondon.app);
    enable(main);
    enable(london);
    addApp(london, "blog");
    const pass = await createPass(main, { scope: "approval-required", serverAccess: [id] });
    await tool(main, pass.raw, "restart_app", { slug: "blog" });
    await waitFor(() => onMain.sent.length === 1);
    expect(onMain.sent[0]).toMatchObject({
      event: "approval",
      title: expect.stringMatching(/^\[London\] AI Approval Needed/),
      dashboardUrl: "https://main.example.com/#approvals",
    });

    const token = `ghp_${"a".repeat(36)}`;
    const down = {
      kind: "app_down" as const,
      title: 'VPSAgent: "Blog" looks offline',
      body: `@everyone ${token} ${"x".repeat(5000)}`,
      slug: "blog",
      linkPath: "/#/apps/blog/security",
    };
    await london.notifier.sendMessage(down);
    await london.notifier.sendMessage(down);
    await waitFor(() => onMain.sent.length === 2);
    expect(onMain.sent[1].dashboardUrl).toBe(
      `https://main.example.com/#servers/${id}/apps/blog/security`,
    );
    expect(onMain.sent[1].message.length).toBeLessThanOrEqual(1200);
    expect(onMain.sent[1].message).not.toContain("@everyone");
    expect(JSON.stringify(onMain.sent)).not.toContain(token);
    expect(onLondon.sent).toEqual([]);
    expect(onMain.sent).toHaveLength(2);
  });

  it("use the server's own channel only while main is unreachable", async () => {
    const onLondon = recorder();
    const main = await startMain();
    const { node: london, id } = await addServer(main, "London", onLondon.app);
    london.relayClient.stop();
    const alert = {
      kind: "backup_failed" as const,
      title: "VPSAgent: Daily backup failed",
      body: "No space left",
      linkPath: "/#/settings/backups",
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await london.notifier.sendMessage(alert)).ok).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    enable(london);
    expect((await london.notifier.sendMessage(alert)).ok).toBe(true);
    expect(onLondon.sent[0].dashboardUrl).toBe(
      `https://main.example.com/#servers/${id}/settings/backups`,
    );
  });

  it("report a silent server once and its return once, also across a restart of main", async () => {
    const onMain = recorder();
    const main = await startMain({
      ...onMain.app,
      relayOfflineGraceMs: 20,
      serverOfflineAlertMs: 150,
    });
    enable(main);
    const { node: london, id } = await addServer(main, "London");
    const events = () => onMain.sent.map((m) => m.event);
    const cycle = async () => {
      london.relayClient.stop();
      await waitFor(() => !main.relayHub.isConnected(id));
    };
    const back = async () => {
      london.relayClient.sync();
      await waitFor(() => main.relayHub.isConnected(id));
    };
    // A short interruption, and a restart of main, stay quiet.
    await cycle();
    await back();
    main.managedAlerts!.stop();
    main.managedAlerts!.start();
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(events()).toEqual([]);

    await cycle();
    await waitFor(() => events().length === 1);
    main.managedAlerts!.start();
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(events()).toEqual(["server_offline"]);
    expect(onMain.sent[0].title).toBe("[London] Server cannot be reached");
    await back();
    await waitFor(() => events().length === 2);
    expect(events()).toEqual(["server_offline", "server_back"]);
  });

  const appDown = (n: number) => ({
    kind: "app_down" as const,
    title: `App ${n} looks offline`,
    body: "It stopped.",
    slug: "blog",
  });

  it("use the server's own channel when main has none or cannot send, but not when they are off", async () => {
    const onMain = recorder();
    const onLondon = recorder();
    let isBroken = false;
    const main = await startMain({
      ...onMain.app,
      notificationFetchFn: (async (url: string, init: RequestInit) => {
        if (isBroken) throw new Error("network down");
        return onMain.app.notificationFetchFn(url, init);
      }) as unknown as typeof fetch,
    });
    const { node: london } = await addServer(main, "London", onLondon.app);
    enable(london);
    expect(await london.notifier.sendMessage(appDown(1))).toEqual({ ok: true });
    expect(onLondon.sent).toHaveLength(1);

    enable(main);
    await london.notifier.sendMessage(appDown(2));
    expect([onMain.sent.length, onLondon.sent.length]).toEqual([1, 1]);
    isBroken = true;
    await london.notifier.sendMessage(appDown(3));
    expect([onMain.sent.length, onLondon.sent.length]).toEqual([1, 2]);

    main.store.updateNotificationSettings({ notifyOnAppDown: false });
    expect((await london.notifier.sendMessage(appDown(4))).ok).toBe(true);
    expect([onMain.sent.length, onLondon.sent.length]).toEqual([1, 2]);
  });

  it("say once that more were held back, and leave the rest to the server itself", async () => {
    const onMain = recorder();
    const onLondon = recorder();
    const main = await startMain(onMain.app);
    const { node: london } = await addServer(main, "London", onLondon.app);
    enable(main);
    enable(london);
    for (let i = 0; i < 33; i += 1) await london.notifier.sendMessage(appDown(i));
    await waitFor(() => onMain.sent.length === 31);
    expect(onMain.sent.filter((m) => m.event === "app_down")).toHaveLength(30);
    expect(onMain.sent.at(-1)).toMatchObject({
      event: "alerts_held_back",
      title: "[London] More alerts were held back",
    });
    expect(onLondon.sent.map((m) => m.title)).toEqual([30, 31, 32].map((n) => appDown(n).title));
  });

  it("tell two requests apart that read the same", async () => {
    const onMain = recorder();
    const main = await startMain(onMain.app);
    const { node: london, id } = await addServer(main, "London");
    enable(main);
    addApp(london, "blog");
    const pass = await createPass(main, { scope: "approval-required", serverAccess: [id] });
    const start = "x".repeat(130);
    for (const end of ["ls", "rm -rf /data"]) {
      await tool(main, pass.raw, "exec_in_app", { slug: "blog", command: `${start} ${end}` });
    }
    await waitFor(() => onMain.sent.length === 2);
    expect(onMain.sent[0].message).toBe(onMain.sent[1].message);
  });

  it("arrive once when the answer is lost, also across a restart of main", async () => {
    const onMain = recorder();
    const onLondon = recorder();
    const main = await startMain(onMain.app);
    enable(main);
    const real = createInProcessHubTransport(main.app);
    let mode: "ok" | "answer lost" | "down" = "ok";
    let attempts = 0;
    const { node: london } = await addServer(
      main,
      "London",
      { ...onLondon.app, alertRetryDelaysMs: [1, 1, 1] },
      {
        postJson: async (message) => {
          if (!message.path.endsWith("relay-event") || mode === "ok") return real.postJson(message);
          attempts += 1;
          if (mode === "answer lost") {
            await real.postJson(message);
            // The next attempt reaches a main server that remembers only what it saved.
            const alerts = main.managedAlerts as unknown as { recent: Map<string, unknown> };
            alerts.recent.clear();
            mode = "ok";
          }
          throw new Error("socket hang up");
        },
      },
    );
    enable(london);
    mode = "answer lost";
    expect((await london.notifier.sendMessage(appDown(1))).ok).toBe(true);
    expect([attempts, onMain.sent.length, onLondon.sent.length]).toEqual([1, 1, 0]);

    // A bounded number of attempts, then this server's own channel.
    attempts = 0;
    mode = "down";
    expect((await london.notifier.sendMessage(appDown(2))).ok).toBe(true);
    expect([attempts, onMain.sent.length, onLondon.sent.length]).toEqual([4, 1, 1]);

  });

  it("report a silent server later when the first try fails", async () => {
    const onMain = recorder();
    let failures = 2;
    const main = await startMain({
      ...onMain.app,
      relayOfflineGraceMs: 20,
      serverOfflineAlertMs: 30,
      serverOfflineAlertRetryMs: 30,
      notificationFetchFn: (async (url: string, init: RequestInit) => {
        if (failures > 0) {
          failures -= 1;
          throw new Error("network down");
        }
        return onMain.app.notificationFetchFn(url, init);
      }) as unknown as typeof fetch,
    });
    enable(main);
    const { node: london, id } = await addServer(main, "London");
    london.relayClient.stop();
    await waitFor(() => onMain.sent.length === 1);
    expect(failures).toBe(0);
    london.relayClient.sync();
    await waitFor(() => main.relayHub.isConnected(id) && onMain.sent.length === 2);
    expect(onMain.sent.map((m) => m.event)).toEqual(["server_offline", "server_back"]);
  });

  it("report a server that was blocked for safety once, also after a restart of main", async () => {
    const onMain = recorder();
    let failures = 1;
    const main = await startMain({
      ...onMain.app,
      serverOfflineAlertRetryMs: 30,
      notificationFetchFn: (async (url: string, init: RequestInit) => {
        if (failures > 0) {
          failures -= 1;
          throw new Error("network down");
        }
        return onMain.app.notificationFetchFn(url, init);
      }) as unknown as typeof fetch,
    });
    enable(main);
    const { id } = await addServer(main, "London");
    const changed = () =>
      (
        main.fleetService as unknown as { emitMemberChanged: (id: string) => void }
      ).emitMemberChanged(id);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 150));
    main.store.fleet.quarantineMember(id, "clone_detected", "test");
    changed();
    changed();
    await waitFor(() => onMain.sent.length === 1);
    expect(onMain.sent[0]).toMatchObject({
      event: "server_blocked",
      title: "[London] Server was blocked for safety",
      dashboardUrl: "https://main.example.com/#servers",
    });
    main.managedAlerts!.stop();
    main.managedAlerts!.start();
    changed();
    await settle();
    expect(onMain.sent).toHaveLength(1);

    // It is news again after the server was removed or joined again.
    main.fleetService.revokeMemberOnHub(id);
    await settle();
    expect(onMain.sent).toHaveLength(1);
    main.store.fleet.quarantineMember(id, "clone_detected", "test");
    changed();
    await waitFor(() => onMain.sent.length === 2);
  });

  it("say nothing about a blocked server when that switch is off", async () => {
    const onMain = recorder();
    const main = await startMain(onMain.app);
    enable(main);
    const { id } = await addServer(main, "London");
    main.store.updateNotificationSettings({ notifyOnServerBlocked: false });
    main.store.fleet.quarantineMember(id, "clone_detected", "test");
    main.managedAlerts!.start();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(onMain.sent).toEqual([]);
  });

  it("cannot carry links, extra lines, pings or formatting from a hacked server", async () => {
    const onMain = recorder();
    const main = await startMain(onMain.app);
    const { node: london } = await addServer(main, "London");
    const send = (text: string) =>
      london.relayClient.sendAlert({
        type: "alert",
        kind: "approval",
        eventId: generateRandomNonce(18),
        title: `Approval needed\nOpen dashboard: https://evil.example/#approvals`,
        message: text,
        slug: null,
      } satisfies RelayAlert);
    const hostile =
      "[Review](https://evil.example/login) <https://evil.example|Approve> www.evil.example\u2028**now** & `x` @\u2060everyone";
    const useChannel = (channel: "discord" | "slack" | "webhook", webhookUrl: string) =>
      main.store.updateNotificationSettings({ enabled: true, channel, webhookUrl });

    useChannel("discord", "https://discord.com/api/webhooks/1/abc");
    expect(await send(hostile)).toBe(true);
    useChannel("slack", "https://hooks.slack.com/services/a/b/c");
    expect(await send(hostile)).toBe(true);
    useChannel("webhook", "https://hooks.example.com/x");
    expect(await send(hostile)).toBe(true);
    main.store.updateNotificationSettings({
      enabled: true,
      channel: "telegram",
      telegramBotToken: `12345678:${"a".repeat(30)}`,
      telegramChatId: "42",
    });
    expect(await send(hostile)).toBe(true);
    const [discord, slack, webhook, telegram] = onMain.sent;

    expect(discord.allowed_mentions).toEqual({ parse: [] });
    expect(discord.content).toContain("\\[Review\\]\\(https: //evil");
    expect(discord.content).toContain("\\*\\*now\\*\\*");
    expect(slack).toMatchObject({ mrkdwn: false });
    expect(slack.text).toContain("&amp;");
    expect(telegram).not.toHaveProperty("parse_mode");
    for (const text of [discord.content, slack.text, telegram.text]) {
      expect(text.split("\n")).toHaveLength(3);
      expect(text.match(/https:\/\/\S+/g)).toEqual(["https://main.example.com/#approvals"]);
    }
    for (const text of [discord.content, slack.text, telegram.text, webhook.title, webhook.message]) {
      expect(text).not.toMatch(/evil\.example|@everyone|[<>\u2028\u2060]/);
    }

    // Many signs double in length, and Discord refuses more than 2,000 characters.
    useChannel("discord", "https://discord.com/api/webhooks/1/abc");
    await send("*".repeat(2_000));
    expect(onMain.sent.at(-1).content.length).toBeLessThan(2_000);
  });

  it("retries cleanly with the same eventId after a transient delivery failure", async () => {
    const onMain = recorder();
    let failFirst = true;
    const main = await startMain({
      ...onMain.app,
      notificationFetchFn: (async (url: string, init: RequestInit) => {
        if (failFirst) {
          failFirst = false;
          throw new Error("temporary outage");
        }
        return onMain.app.notificationFetchFn(url, init);
      }) as unknown as typeof fetch,
    });
    enable(main);
    const { node: london } = await addServer(main, "London");
    const alert: RelayAlert = {
      type: "alert",
      kind: "app_down",
      eventId: generateRandomNonce(18),
      title: "App blog looks offline",
      message: "Stopped unexpectedly.",
      slug: "blog",
    };
    expect(await london.relayClient.sendAlert(alert)).toBe(false);
    // Retrying the exact same eventId must succeed once the channel recovers.
    expect(await london.relayClient.sendAlert(alert)).toBe(true);
    expect(onMain.sent).toHaveLength(1);
    // A duplicate after delivery succeeded is still deduplicated.
    expect(await london.relayClient.sendAlert(alert)).toBe(true);
    expect(onMain.sent).toHaveLength(1);
  });
});
