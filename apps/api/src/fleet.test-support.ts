import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RELAY_HEADER, RegistryStore, type RuntimeBridge } from "@vpsagent/shared";
import { type VpsAgentAppOptions, createVpsAgentApp } from "./app.js";
import type { FleetHttpTransport } from "./fleet-transport.js";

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
    local,
    close: () => {
      node.relayClient.stop();
      node.relayHub.close();
      node.fleetService.stopMemberReporter();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function waitFor(check: () => boolean | Promise<boolean>, ms = 5_000) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for a condition.");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
