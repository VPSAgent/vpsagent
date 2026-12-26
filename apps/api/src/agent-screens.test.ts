import { Duplex } from "node:stream";
import { RuntimeBridgeError, SCREEN_DATA, ScreenMessageReader, encodeScreenMessage } from "@vpsagent/shared";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import type { VpsAgentAppOptions } from "./app.js";
import {
  type TestNode,
  addApp,
  createInProcessHubTransport,
  createNode,
  createPass,
  joinAndConnect,
  listen,
  rpc,
  waitFor,
  withSockets,
} from "./fleet.test-support.js";

const ID = "abcdefghijklmnopqrstu-";
const OTHER_ID = "zyxwvutsrqponmlkjihgf_";
const HELLO = Buffer.concat([Buffer.from("RFB 003.008\n"), Buffer.from([1, 1])]);
const key = (code: number, down = true) => Buffer.from([4, down ? 1 : 0, 0, 0, 0, 0, 0, code]);

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** Stands in for the bridge and the program in the app: one screen that several viewers can open. */
class FakeScreen {
  readonly views: Array<{ stream: Duplex; got: Buffer[]; notes: string[]; ended: boolean }> = [];
  controlledBy: Duplex | null = null;
  /** What "take" is answered with. Null: not at all. */
  refusal: string | null | undefined;
  /** The program in the app has not confirmed "give back" yet. */
  confirmLater: Array<() => void> | null = null;

  readonly bridge = {
    list: async () => ({ supported: true, limit: 2, screens: [] }),
    open: async (slug: string, id: string) => {
      if (slug !== "t3") throw new RuntimeBridgeError(404, "wrong app");
      return this.open(id);
    },
  };

  get input(): Buffer {
    return Buffer.concat(this.views.flatMap(({ got }) => got));
  }

  private open(id: string): Duplex {
    const reader = new ScreenMessageReader();
    const view = { got: [] as Buffer[], notes: [] as string[], ended: false };
    const answer = (note: unknown) => stream.push(encodeScreenMessage(1, JSON.stringify(note)));
    const stream = new Duplex({
      read: () => {},
      write: (chunk: Buffer, _encoding, done) => {
        for (const { kind, content } of reader.push(chunk)) {
          if (kind === SCREEN_DATA) view.got.push(content);
          else {
            view.notes.push(content.toString());
            if (content.toString() === "give back") {
              if (this.controlledBy === stream) this.controlledBy = null;
              const confirm = () => answer({ type: "control", on: false });
              if (this.confirmLater) this.confirmLater.push(confirm);
              else confirm();
            } else if (this.refusal) answer({ type: "control", on: false, problem: this.refusal });
            else if (this.refusal === undefined) {
              const isFree = this.controlledBy === null || this.controlledBy === stream;
              if (isFree) this.controlledBy = stream;
              answer({ type: "control", on: isFree, ...(isFree ? {} : { problem: "in_use" }) });
            }
          }
        }
        done();
      },
      final: (done) => {
        view.ended = true;
        if (this.controlledBy === stream) this.controlledBy = null;
        done();
        stream.push(null);
      },
    });
    this.views.push(Object.assign(view, { stream }));
    if (id === ID) {
      answer({ type: "open" });
      stream.push(encodeScreenMessage(0, Buffer.from("RFB 003.008\n")));
    } else answer({ type: "closed" });
    return stream;
  }
}

class Page {
  readonly notices: any[] = [];
  readonly pictures: Buffer[] = [];
  status = 101;
  closed = false;

  constructor(readonly ws: WebSocket) {
    ws.on("message", (data: Buffer, isBinary) => {
      if (isBinary) this.pictures.push(data);
      else this.notices.push(JSON.parse(data.toString()));
    });
    ws.on("unexpected-response", (req, res) => {
      this.status = res.statusCode ?? 0;
      this.closed = true;
      req.destroy();
    });
    ws.on("error", () => {});
    ws.on("close", () => {
      this.closed = true;
    });
    cleanups.push(() => ws.terminate());
  }

  async next(match: Record<string, unknown>) {
    const fits = (notice: any) => Object.entries(match).every(([name, value]) => notice[name] === value);
    await waitFor(() => this.notices.some(fits), 5_000);
    return this.notices.splice(0, this.notices.findIndex(fits) + 1).at(-1);
  }

  async start(): Promise<this> {
    await this.next({ type: "open" });
    this.ws.send(HELLO);
    return this;
  }

  take(force = false): void {
    this.ws.send(JSON.stringify({ type: "take", force }));
  }

  giveBack(): void {
    this.ws.send(JSON.stringify({ type: "give_back" }));
  }
}

const live = (id = ID, slug = "t3") => `/api/apps/${slug}/screens/${id}/live`;

async function start(options: Partial<VpsAgentAppOptions> = {}) {
  const screen = new FakeScreen();
  const node = await createNode({
    domain: "main.example.com",
    bridge: { agentScreens: screen.bridge },
    app: { agentScreens: { checkAccessMs: 30 }, ...options },
  });
  cleanups.push(node.close);
  addApp(node, "t3", { runtimeOptions: { template: "t3-code" } });
  addApp(node, "shop");
  return { node, screen, open: await opener(node) };
}

async function opener(node: TestNode) {
  const server = await listen(node);
  cleanups.push(server.close);
  const open = (path: string, headers: Record<string, string | undefined> = {}) => {
    const all = {
      host: node.domain,
      origin: `https://${node.domain}`,
      cookie: node.cookie,
      "x-forwarded-proto": "https",
      ...headers,
    };
    const given = Object.entries(all).filter(([, value]) => value !== undefined);
    return new Page(
      new WebSocket(`ws://127.0.0.1:${server.port}${path}`, {
        headers: Object.fromEntries(given) as Record<string, string>,
      }),
    );
  };
  return Object.assign(open, { port: server.port });
}

const actions = (node: TestNode) =>
  node.store.listAuditEvents({ limit: 50 }).filter(({ action }) => action.startsWith("agent_screen."));

describe("watching and using agent screens", () => {
  it("opens only for the signed-in owner on the dashboard's own HTTPS page", async () => {
    const { node, screen, open } = await start();
    const { raw } = await createPass(node);
    const cases: Array<[string, number, string, Record<string, string | undefined>]> = [
      ["not signed in", 401, live(), { cookie: undefined }],
      ["an AI pass", 401, live(), { cookie: undefined, authorization: `Bearer ${raw}` }],
      ["another website", 403, live(), { origin: "https://evil.example" }],
      ["no origin", 403, live(), { origin: undefined }],
      ["without HTTPS", 403, live(), { "x-forwarded-proto": "http" }],
      ["an app without screens", 400, live(ID, "shop"), {}],
      ["an unknown app", 404, live(ID, "nope"), {}],
      ["not an id", 400, live("1"), {}],
      ["an unknown server", 404, `/api/servers/srv_nope/apps/t3/screens/${ID}/live`, {}],
      ["not a WebSocket route", 200, "/api/apps/t3/screens", {}],
    ];
    for (const [what, status, path, headers] of cases) {
      const page = open(path, headers);
      await waitFor(() => page.closed);
      expect([what, page.status]).toEqual([what, status]);
    }
    expect(screen.views).toHaveLength(0);
    expect((await node.call("GET", live())).status).toBe(426);
    expect((await node.call("GET", "/api/apps/t3/screens")).body).toMatchObject({ supported: true });
    expect((await node.call("GET", "/api/apps/shop/screens")).status).toBe(400);
    expect((await node.call("GET", "/api/apps/nope/screens")).body.code).toBe("app_not_found");
  });

  it("is not offered to AI agents", async () => {
    const { node } = await start();
    const { raw } = await createPass(node);
    const { body } = await rpc(node, raw, "tools/list");
    expect(body.result.tools.length).toBeGreaterThan(5);
    expect(body.result.tools.filter(({ name }: { name: string }) => /screen/i.test(name))).toEqual([]);
  });

  it("only shows until control is taken, and lets go of the keys when it is given back", async () => {
    const { node, screen, open } = await start();
    const page = await open(live()).start();
    page.ws.send(key(1));
    page.take();
    await page.next({ type: "control", on: true });
    page.ws.send(key(2));
    page.giveBack();
    await page.next({ type: "control", on: false });
    page.ws.send(key(3));
    page.take();
    await page.next({ type: "control", on: true });
    page.ws.send(key(4));
    page.ws.send(key(4, false));
    page.giveBack();
    await page.next({ type: "control", on: false });
    await waitFor(() => screen.controlledBy === null);
    expect(page.pictures[0]!.toString()).toBe("RFB 003.008\n");
    expect(screen.input).toEqual(Buffer.concat([HELLO, key(2), key(2, false), key(4), key(4, false)]));
    expect(screen.views[0]!.notes).toEqual(["take", "give back", "take", "give back"]);
    expect(actions(node).map(({ action }) => action.split(".")[1]).reverse()).toEqual([
      "control_taken", "control_given_back", "control_taken", "control_given_back",
    ]);
  });

  it("has one window in control, and moves control only when asked to", async () => {
    const { screen, open } = await start();
    const one = await open(live()).start();
    const two = await open(live()).start();
    one.take();
    await one.next({ type: "control", on: true });
    one.ws.send(key(1));
    two.take();
    await two.next({ on: false, problem: "in_use" });
    two.take(true);
    await one.next({ on: false, reason: "taken_over" });
    await two.next({ type: "control", on: true });
    one.ws.send(key(2));
    two.ws.send(key(3));
    await waitFor(() => screen.input.includes(key(3)));
    expect(screen.views[0]!.got.at(-1)).toEqual(key(1, false));
    expect(screen.input.includes(key(2))).toBe(false);
  });

  it("says when the agent does not let go", async () => {
    const { screen, open } = await start();
    const page = await open(live()).start();
    for (const [refusal, problem] of [["agent_busy", "agent_busy"], ["<b>", "failed"]] as const) {
      screen.refusal = refusal;
      page.take();
      await page.next({ on: false, problem });
    }
    page.ws.send(key(1));
    screen.refusal = undefined;
    page.take();
    await page.next({ on: true });
    expect(screen.input).toEqual(HELLO);
  });

  it("gives back what was no longer wanted when the answer came", async () => {
    const { screen, open } = await start();
    screen.refusal = null;
    const page = await open(live()).start();
    page.take();
    await waitFor(() => screen.views[0]!.notes.length === 1);
    page.giveBack();
    page.ws.send(key(1));
    await waitFor(() => page.ws.bufferedAmount === 0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    screen.confirmLater = [];
    screen.views[0]!.stream.push(encodeScreenMessage(1, '{"type":"control","on":true}'));
    await waitFor(() => screen.confirmLater!.length === 1);
    page.giveBack(); // Impatient, but the app has still not confirmed it.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(page.notices).toEqual([]);
    screen.confirmLater[0]!();
    await page.next({ type: "control", on: false });
    expect(screen.views[0]!.notes).toEqual(["take", "give back"]);
    expect(screen.input).toEqual(HELLO);
  });

  it("says that the agent has control only when the app confirms it, and forgets a cancelled takeover", async () => {
    const { screen, open } = await start();
    const one = await open(live()).start();
    const two = await open(live()).start();
    one.take();
    await one.next({ on: true });
    screen.confirmLater = [];
    two.take(true);
    await waitFor(() => screen.confirmLater!.length === 1);
    two.giveBack();
    await two.next({ on: false });
    expect(one.notices).toEqual([]);
    screen.confirmLater[0]!();
    await one.next({ on: false, reason: "taken_over" });
    expect(screen.views[1]!.notes).toEqual([]);
  });

  it("gives back control that nobody uses, and control of a page that is gone", async () => {
    const { node, screen, open } = await start({ agentScreens: { idleControlMs: 80 } });
    const page = await open(live()).start();
    page.take();
    await page.next({ on: true });
    page.ws.send(key(1));
    await page.next({ on: false, reason: "idle" });
    expect(screen.controlledBy).toBeNull();
    page.take();
    await page.next({ on: true });
    page.ws.send(key(2));
    await waitFor(() => screen.input.includes(key(2)));
    page.ws.terminate();
    await waitFor(() => screen.views[0]!.ended);
    expect(screen.views[0]!.got.at(-1)).toEqual(key(2, false));
    expect(actions(node)).toHaveLength(4);
  });

  it("ends when the screen closes or the owner signs out", async () => {
    const { node, screen, open } = await start();
    const closed = await open(live()).start();
    screen.views[0]!.stream.push(encodeScreenMessage(1, '{"type":"closed"}'));
    await closed.next({ type: "end", reason: "closed" });
    await open(live(OTHER_ID)).next({ type: "end", reason: "closed" });

    const signedOut = await open(live()).start();
    await node.call("POST", "/api/auth/logout", {});
    await signedOut.next({ type: "end", reason: "no_access" });
    await waitFor(() => signedOut.closed);

    // The cookie itself stays valid until it expires, but not for screens.
    await open(live()).next({ type: "end", reason: "no_access" });
    node.store.bumpSessionVersion();
    const refused = open(live());
    await waitFor(() => refused.closed);
    expect(refused.status).toBe(401);
    await waitFor(() => screen.views.every(({ ended }) => ended));
  });

  it("keeps two sign-ins of the same second apart", async () => {
    const { node, open } = await start();
    const cookie = `vpsagent_session=${node.sessions.createSessionToken()}`;
    const other = await open(live(), { cookie }).start();
    const own = await open(live()).start();
    await node.call("POST", "/api/auth/logout", {});
    await own.next({ type: "end", reason: "no_access" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(other.closed).toBe(false);
  });

  it("ends a view whose app is deleted", async () => {
    const { node, open } = await start();
    const page = await open(live()).start();
    node.store.deleteApp("t3");
    await page.next({ type: "end", reason: "closed" });
  });

  it("ends the view at messages it does not understand", async () => {
    const { screen, open } = await start();
    for (const message of [Buffer.from([99]), "{oops", '{"type":"x"}', `{"type":"take","x":"${"x".repeat(5000)}"}`]) {
      const page = await open(live()).start();
      page.ws.send(message);
      await page.next({ type: "end", reason: "failed" });
    }
    await waitFor(() => screen.views.every(({ ended }) => ended));
  });

  it("shows a limited number at once", async () => {
    const { open } = await start();
    const pages = await Promise.all(Array.from({ length: 8 }, () => open(live()).start()));
    await open(live()).next({ type: "end", reason: "busy" });
    pages[0]!.ws.terminate();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await open(live()).start();
  });

  it("says that an older bridge has to be updated", async () => {
    const node = await createNode({ domain: "old.example.com" });
    cleanups.push(node.close);
    addApp(node, "t3", { runtimeOptions: { template: "t3-code" } });
    const res = await node.call("GET", "/api/apps/t3/screens");
    expect([res.status, res.body.error]).toEqual([501, expect.stringContaining("Update VPSAgent")]);
  });
});

describe("agent screens of a managed server", () => {
  async function startBoth() {
    let port = 0;
    const main = await createNode({
      domain: "main.example.com",
      app: { agentScreens: { checkAccessMs: 30 } },
    });
    cleanups.push(main.close);
    const open = await opener(main);
    port = open.port;
    const screen = new FakeScreen();
    const transport = withSockets(createInProcessHubTransport(main.app), () => port);
    const home = await createNode({
      domain: "home.example.com",
      transport,
      bridge: { agentScreens: screen.bridge },
      app: { agentScreens: { checkAccessMs: 30, idleControlMs: 5_000 } },
    });
    cleanups.push(home.close);
    addApp(home, "t3", { runtimeOptions: { template: "t3-code" } });
    const serverId = await joinAndConnect(main, home, "HomePC");
    return { main, home, screen, open, serverId, transport, path: `/api/servers/${serverId}${live().slice(4)}` };
  }

  it("shows them through the main server, with the same rules", async () => {
    const { main, home, screen, open, path, serverId } = await startBoth();
    expect((await main.call("GET", `/api/servers/${serverId}/apps/t3/screens`)).body.limit).toBe(2);
    for (const [status, headers] of [
      [401, { cookie: undefined }],
      [403, { origin: "https://home.example.com" }],
      [403, { origin: undefined }],
    ] as const) {
      const refused = open(path, headers);
      await waitFor(() => refused.closed);
      expect(refused.status).toBe(status);
    }
    expect(screen.views).toHaveLength(0);

    const page = await open(path).start();
    page.ws.send(key(1));
    page.take();
    await page.next({ on: true });
    page.ws.send(key(2));
    await waitFor(() => screen.input.includes(key(2)));
    page.ws.terminate();
    await waitFor(() => screen.views[0]!.ended && screen.controlledBy === null);
    expect(screen.input).toEqual(Buffer.concat([HELLO, key(2), key(2, false)]));
    // The managed server's own list says who it was, once.
    const summaries = actions(home).map(({ summary }) => summary);
    expect(summaries).toHaveLength(2);
    for (const summary of summaries) expect(summary.match(/main server/g)).toHaveLength(1);
  });

  it("ends when the owner signs out at the main server", async () => {
    const { main, open, path, screen } = await startBoth();
    const page = await open(path).start();
    await main.call("POST", "/api/auth/logout", {});
    await page.next({ type: "end", reason: "no_access" });
    await waitFor(() => screen.views[0]!.ended);
  });

  it("lets go of a call back whose answer got lost", async () => {
    const { main, open, path, screen } = await startBoth();
    const send = main.relayHub.send.bind(main.relayHub);
    main.relayHub.send = async (...args) => {
      const outcome = await send(...args);
      if (args[1].kind !== "http" || !args[1].path.endsWith("/call-back")) return outcome;
      await waitFor(() => screen.views.length === 1);
      return { kind: "unknown" };
    };
    await open(path).next({ type: "end", reason: "lost" });
    await waitFor(() => screen.views[0]!.ended);
  });

  it("ends when either side disconnects the servers", async () => {
    for (const side of ["main", "home"] as const) {
      const { main, home, open, path, screen, serverId } = await startBoth();
      const page = await open(path).start();
      const url = side === "main" ? `/api/fleet/members/${serverId}/revoke` : "/api/fleet/member/revoke";
      const node = side === "main" ? main : home;
      const res = await node.call("POST", url, { passphrase: node.passphrase });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      await waitFor(() => page.closed && screen.views[0]!.ended, 5_000);
    }
  });

  it("accepts a call back only once, signed, and from the server that was asked", async () => {
    const { main, home, open, transport } = await startBoth();
    const door = "/api/fleet/ingress/relay-screen";
    const ticket = "t".repeat(43);
    for (const headers of [{}, { "x-vpsagent-screen-ticket": ticket }]) {
      const page = open(door, { ...headers, cookie: main.cookie });
      await waitFor(() => page.closed);
      expect(page.status).toBeGreaterThanOrEqual(400);
    }
    // Signed by a real managed server, but nobody asked for it.
    await expect(home.relayClient.openScreen(ticket)).rejects.toThrow();
    // The owner of the managed server cannot start one either.
    const asked = await home.call("POST", `/api/apps/t3/screens/${ID}/call-back`, { ticket });
    expect(asked.status).toBe(403);

    // One used ticket, sent again exactly as it was.
    const sent: Array<Parameters<NonNullable<typeof transport.openSocket>>[0]> = [];
    const original = transport.openSocket!;
    transport.openSocket = (request) => {
      sent.push(request);
      return original(request);
    };
    const { serverId } = home.fleetService.getManagedIdentity()!.key;
    await open(`/api/servers/${serverId}${live().slice(4)}`).start();
    expect(sent).toHaveLength(1);
    await expect(original(sent[0]!)).rejects.toThrow();
  });

  it("explains that an older managed server has to be updated", async () => {
    const { main, open, path } = await startBoth();
    const send = main.relayHub.send.bind(main.relayHub);
    main.relayHub.send = async (...args) => {
      const outcome = await send(...args);
      return { ...outcome, kind: "answered", response: { status: 404, body: '{"error":"Not found"}' } } as Awaited<ReturnType<typeof send>>;
    };
    const { message } = await open(path).next({ type: "end", reason: "failed" });
    expect(message).toContain("Update VPSAgent on this server");
  });
});
