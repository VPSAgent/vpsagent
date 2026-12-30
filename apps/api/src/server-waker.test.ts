import type { RuntimeBridge, WakeCard } from "@vpsagent/shared";
import { RegistryStore } from "@vpsagent/shared";
import { afterEach, expect, it } from "vitest";
import {
  type TestNode,
  createInProcessHubTransport,
  createNode,
  joinAndConnect,
  waitFor,
} from "./fleet.test-support.js";
import type { RelayHub } from "./relay-hub.js";
import { ServerWaker } from "./server-waker.js";

const CARD: WakeCard = { mac: "52:54:00:12:34:56", ip: "192.168.1.20" };

const nodes: TestNode[] = [];
afterEach(() => {
  for (const node of nodes.splice(0).reverse()) node.close();
});

async function connect(memberBridge: Partial<RuntimeBridge>, isNearby: boolean) {
  const sent: WakeCard[] = [];
  const checked: WakeCard[] = [];
  const main = await createNode({
    domain: "main.example.com",
    app: { relayOfflineGraceMs: 20 },
    bridge: {
      isWakeTargetNearby: async (card) => {
        checked.push(card);
        return isNearby;
      },
      sendWakeSignal: async (card) => {
        sent.push(card);
      },
    },
  });
  nodes.push(main);
  const member = await createNode({
    domain: "london.example.com",
    transport: createInProcessHubTransport(main.app),
    bridge: memberBridge,
  });
  nodes.push(member);
  const serverId = await joinAndConnect(main, member);
  return { main, member, sent, checked, path: `/api/fleet/members/${serverId}/wake`, serverId };
}

it("turns on a server that is off, once it was seen on the same local network", async () => {
  const { main, member, sent, path, serverId } = await connect({ getWakeCard: async () => CARD }, true);
  await waitFor(async () => (await main.call("GET", path)).body.canWake === true);
  expect((await main.call("POST", path)).status).toBe(409);
  expect(sent).toEqual([]);

  nodes.splice(nodes.indexOf(member), 1);
  member.close();
  await waitFor(() => !main.relayHub.isConnected(serverId));
  expect((await main.call("POST", path, undefined, { cookie: "" })).status).toBe(401);
  expect((await main.call("POST", path)).status).toBe(202);
  expect(sent).toEqual([CARD]);
  expect(main.store.listAuditEvents().some((e) => e.action === "server.wake")).toBe(true);
});

it("does not offer it for a server on another network", async () => {
  const { main, checked, path } = await connect({ getWakeCard: async () => CARD }, false);
  await waitFor(() => checked.length > 0);
  expect((await main.call("GET", path)).body).toEqual({ canWake: false });
});

/** A waker with a pretend connection, for which each check on the network waits for an answer. */
function createWaker(attemptDelaysMs: number[]) {
  const store = new RegistryStore(":memory:", { encryptionSecret: "test-waker-encryption-secret" });
  let connect = (_serverId: string) => {};
  const answers: Array<(isNearby: boolean) => void> = [];
  const hub = {
    onConnectionChange: (listener: typeof connect) => void (connect = listener),
    isConnected: () => true,
    send: async () => ({
      kind: "answered",
      response: { status: 200, body: JSON.stringify({ card: CARD }) },
    }),
  } as unknown as RelayHub;
  const bridge = {
    isWakeTargetNearby: () => new Promise<boolean>((resolve) => answers.push(resolve)),
    sendWakeSignal: async () => {},
  } as unknown as RuntimeBridge;
  const waker = new ServerWaker(store, hub, bridge, attemptDelaysMs);
  waker.watch();
  return { store, waker, answers, connect: () => connect("srv_1") };
}

it("tries again when the first check misses the server", async () => {
  const { store, waker, answers, connect } = createWaker([0, 1]);
  connect();
  await waitFor(() => answers.length === 1);
  answers[0]!(false);
  await waitFor(() => answers.length === 2);
  answers[1]!(true);
  await waitFor(() => waker.canWake("srv_1"));
  store.close();
});

it("ignores a slow check of an older connection", async () => {
  const { store, waker, answers, connect } = createWaker([0]);
  connect();
  await waitFor(() => answers.length === 1);
  connect();
  await waitFor(() => answers.length === 2);
  answers[1]!(true);
  await waitFor(() => waker.canWake("srv_1"));
  answers[0]!(false);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(waker.canWake("srv_1")).toBe(true);
  store.close();
});
