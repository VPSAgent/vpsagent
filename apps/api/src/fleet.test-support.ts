import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RELAY_HEADER, RegistryStore, type RuntimeBridge } from "@vpsagent/shared";
import { type ServerType, serve } from "@hono/node-server";
import { type VpsAgentAppOptions, createVpsAgentApp } from "./app.js";
import { type FleetHttpTransport, openWebSocket } from "./fleet-transport.js";
import { handleWebSocketUpgrades, webSocketServerOptions } from "./web-sockets.js";

type App = ReturnType<typeof createVpsAgentApp>["app"];
type WireMessage = Parameters<FleetHttpTransport["postJson"]>[0];

/** Delivers member messages straight into the main server's app, like HTTPS would. */
export function createInProcessHubTransport(
  hubApp: App | (() => App),
  onSend?: (message: WireMessage) => void,
): FleetHttpTransport {
  return {
    async postJson(message) {
      onSend?.(message);
      const app = "request" in hubApp ? hubApp : hubApp();
      const signal = message.signal
        ? AbortSignal.any([message.signal, AbortSignal.timeout(message.timeoutMs)])
        : AbortSignal.timeout(message.timeoutMs);
      const res = await app.request(`${message.origin}${message.path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(message.body)),
          host: new URL(message.origin).host,
          "x-forwarded-proto": "https",
          ...(message.relayHeader ? { [RELAY_HEADER]: message.relayHeader } : {}),
        },
        body: message.body,
        signal,
      });
      signal.throwIfAborted();
      const retryAfterSeconds = Number.parseInt(res.headers.get("retry-after") ?? "", 10);
      const relayHeader = res.headers.get(RELAY_HEADER);
      return {
        status: res.status,
        bodyText: await res.text(),
        ...(retryAfterSeconds > 0 ? { retryAfterSeconds } : {}),
        ...(relayHeader ? { relayHeader } : {}),
      };
    },
  };
}

/** Real connections to a node, as they come from Caddy. WebSockets need this. */
export async function listen(node: TestNode): Promise<{ port: number; close: () => void }> {
  let server: ServerType;
  const port = await new Promise<number>((resolve) => {
    server = serve(
      { fetch: node.app.fetch, port: 0, hostname: "127.0.0.1", serverOptions: webSocketServerOptions },
      (info) => resolve(info.port),
    );
    handleWebSocketUpgrades(server, node.app);
  });
  return { port, close: () => void server.close() };
}

/** Adds WebSockets to the transport: they need the main server to `listen`. */
export function withSockets(transport: FleetHttpTransport, port: () => number): FleetHttpTransport {
  return {
    ...transport,
    openSocket: (request) =>
      openWebSocket(`ws://127.0.0.1:${port()}${request.path}`, {
        headers: {
          ...request.headers,
          host: new URL(request.origin).host,
          "x-forwarded-proto": "https",
        },
        handshakeTimeout: request.timeoutMs,
      }),
  };
}

export const CLAIM_TOKEN = "test-claim-token-for-the-installer";

export interface TestNode extends ReturnType<typeof createVpsAgentApp> {
  store: RegistryStore;
  domain: string;
  passphrase: string;
  call: (
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
  ) => Promise<{ status: number; body: any; headers: Headers }>;
  /** The owner's sign-in. */
  cookie: string;
  /** Same calls through the loopback-only listener. */
  local: App;
  close: () => void;
}

export async function createNode(options: {
  domain: string;
  claimed?: boolean;
  transport?: FleetHttpTransport;
  bridge?: Partial<RuntimeBridge>;
  app?: Partial<VpsAgentAppOptions>;
}): Promise<TestNode> {
  const { domain } = options;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-relay-"));
  const passphrase = `Owner-of-${domain}`;
  const secret = `encryption-secret-for-${domain}`;
  const store = new RegistryStore(path.join(dir, "registry.db"), { encryptionSecret: secret });
  const notUsed = async () => {
    throw new Error("not used");
  };
  const bridge = {
    health: async () => ({ ok: true, hostAdminEnabled: false }),
    getHostStats: notUsed,
    getStatuses: async () => ({}),
    getLogs: async (slug: string) => ({ slug, lines: [] }),
    ...options.bridge,
  } as unknown as RuntimeBridge;
  const base: VpsAgentAppOptions = {
    store,
    bridge,
    appsRoot: path.join(dir, "apps"),
    sessionSecret: secret,
    claimToken: CLAIM_TOKEN,
    trustProxy: true,
    fleetTransport: options.transport,
    fleetKeyFilePath: path.join(dir, "fleet-link.key"),
    ...options.app,
  };
  const node = createVpsAgentApp(base);
  const local = createVpsAgentApp({
    ...base,
    trustProxy: false,
    isLocalListener: true,
    fleetService: node.fleetService,
    shared: { ...node, serverDirectory: node.serverDirectory },
  }).app;

  let cookie = "";
  const call: TestNode["call"] = async (method, reqPath, body, headers = {}) => {
    const res = await node.app.request(`https://${domain}${reqPath}`, {
      method,
      headers: {
        cookie,
        host: domain,
        origin: `https://${domain}`,
        "x-forwarded-proto": "https",
        "content-type": "application/json",
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // keep text
    }
    return { status: res.status, body: parsed, headers: res.headers };
  };

  if (options.claimed !== false) {
    store.updateSetupState({
      claimed: true,
      domain,
      httpsActive: true,
      tlsStatus: "active",
    });
    store.setAdminPassphrase(passphrase);
    const login = await call("POST", "/api/auth/login", { passphrase });
    cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  }

  return {
    ...node,
    store,
    domain,
    passphrase,
    call,
    cookie,
    local,
    close: () => {
      node.screenViewers.close();
      node.screenRelay.close();
      node.relayClient.stop();
      node.relayHub.close();
      node.managedAlerts?.stop();
      node.fleetService.stopMemberReporter();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function waitFor(check: () => boolean | Promise<boolean>, ms = 20_000) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for a condition.");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function expectOk(res: { status: number; body: unknown }): void {
  if (res.status !== 200) throw new Error(`HTTP ${res.status}: ${JSON.stringify(res.body)}`);
}

export async function createJoinCode(main: TestNode, label = "London") {
  const res = await main.call("POST", "/api/fleet/join-codes", {
    label,
    passphrase: main.passphrase,
  });
  expectOk(res);
  return res.body as { inviteId: string; joinCode: string; installCommand: string };
}

export const memberId = (member: TestNode) => member.fleetService.getManagedIdentity()!.key.serverId;

export async function joinAndConnect(main: TestNode, member: TestNode, label = "London") {
  const { inviteId, joinCode } = await createJoinCode(main, label);
  const joined = await member.call("POST", "/api/fleet/member/join", {
    joinCode,
    passphrase: member.passphrase,
  });
  expectOk(joined);
  expectOk(await main.call("POST", `/api/fleet/invites/${inviteId}/confirm`));
  expectOk(await member.call("POST", "/api/fleet/member/confirm"));
  const serverId = memberId(member);
  await waitFor(() => main.relayHub.isConnected(serverId));
  return serverId;
}

export function addApp(node: TestNode, slug: string, extra: Record<string, unknown> = {}) {
  node.store.upsertApp({
    slug,
    name: slug,
    sourceType: "git",
    image: `vpsagent-app-${slug}:latest`,
    gitRepoUrl: `https://github.com/acme/${slug}`,
    gitBranch: "main",
    dockerfilePath: "auto",
    domain: null,
    folderPath: `/tmp/${slug}`,
    internalPort: 3000,
    status: "running",
    cpuLimit: "0.5",
    memoryLimitMb: 512,
    companions: [],
    ...extra,
  } as Parameters<typeof node.store.upsertApp>[0]);
}

/** Creates an AI pass on the main server. */
export async function createPass(main: TestNode, body: Record<string, unknown> = {}) {
  const res = await main.call("POST", "/api/mcp/tokens", {
    name: "Cursor",
    scope: "auto-approve",
    ...body,
  });
  if (res.status !== 201) throw new Error(`HTTP ${res.status}: ${JSON.stringify(res.body)}`);
  return { id: res.body.token.id as string, token: res.body.token, raw: res.body.rawToken as string };
}

export async function rpc(node: TestNode, raw: string, method: string, params: unknown = {}) {
  const res = await node.app.request(`https://${node.domain}/mcp`, {
    method: "POST",
    headers: {
      host: node.domain,
      "x-forwarded-proto": "https",
      "content-type": "application/json",
      authorization: `Bearer ${raw}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: res.status, body: (await res.json()) as any };
}

export async function tool(node: TestNode, raw: string, name: string, args: Record<string, unknown> = {}) {
  const { status, body } = await rpc(node, raw, "tools/call", { name, arguments: args });
  const content: string[] = body.result?.content?.map((c: any) => c.text) ?? [];
  let data: any = null;
  try {
    data = JSON.parse(content[0]!);
  } catch {
    // an error message
  }
  return { status, error: body.error, isError: body.result?.isError, text: content.join("\n"), data };
}
