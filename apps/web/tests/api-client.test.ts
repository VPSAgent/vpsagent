import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createApi, createMainApi } from "../src/api/client.ts";
import { ApiHttpError, watchSessionEnd } from "../src/api/http.ts";

const realFetch = globalThis.fetch;
let requests: Array<{ url: string; method: string }> = [];
let respond: () => Response | Promise<Response>;

beforeEach(() => {
  requests = [];
  respond = () => Response.json({ apps: [] });
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    requests.push({ url, method: init?.method ?? "GET" });
    return respond();
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("client per server", () => {
  it("sends every call to the server it was made for", async () => {
    const london = createApi("srv_london");
    const main = createApi("main");
    await london.listApps();
    await main.listApps();
    await createApi(null).listApps();
    // Made first, used last: other clients in between must not matter.
    await london.deleteApp("shop");
    assert.deepEqual(requests, [
      { url: "/api/servers/srv_london/apps", method: "GET" },
      { url: "/api/apps", method: "GET" },
      { url: "/api/apps", method: "GET" },
      { url: "/api/servers/srv_london/apps/shop?removeFiles=true", method: "DELETE" },
    ]);
  });

  it("has no sign-in, key, linking or download calls for a single server", () => {
    const london = createApi("srv_london");
    const main = createMainApi();
    for (const name of [
      "login",
      "logout",
      "changePassword",
      "disableTwoFactor",
      "claimSetup",
      "createToken",
      "listTokens",
      "getFleetServers",
      "setTailscaleServe",
      "downloadAppBackup",
      "downloadSystemBackup",
    ]) {
      assert.equal(name in london, false, name);
      assert.equal(name in main, true, name);
    }
  });

  it("shares identical running reads per server, never across servers", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    respond = async () => {
      await gate;
      return Response.json({ apps: [] });
    };
    const london = createApi("srv_london");
    const all = [
      london.listApps(),
      createApi("srv_london").listApps(),
      createApi("srv_paris").listApps(),
      createApi(null).listApps(),
    ];
    release();
    await Promise.all(all);
    assert.deepEqual(requests.map((r) => r.url).sort(), [
      "/api/apps",
      "/api/servers/srv_london/apps",
      "/api/servers/srv_paris/apps",
    ]);
    await london.listApps();
    assert.equal(requests.length, 4);
  });

  it("never shares changes and passes on the server's message", async () => {
    const london = createApi("srv_london");
    await Promise.all([
      london.appAction("shop", "restart"),
      london.appAction("shop", "restart"),
    ]);
    assert.equal(requests.length, 2);

    respond = () => Response.json({ error: "Not connected right now." }, { status: 503 });
    await assert.rejects(
      london.listApps(),
      (err) =>
        err instanceof ApiHttpError &&
        err.status === 503 &&
        err.message === "Not connected right now.",
    );
  });
});

describe("approvals", () => {
  it("reads the full request and sends the proof to the same server", async () => {
    const bodies: unknown[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      requests.push({ url, method: init?.method ?? "GET" });
      bodies.push(init?.body ? JSON.parse(String(init.body)) : null);
      return Response.json({});
    }) as typeof fetch;
    const paris = createApi("srv_paris");
    await paris.getApproval("a/1");
    await paris.approveRequest("a1", { reviewedInFull: true });
    await paris.approveRequest("a1", null);
    assert.deepEqual(requests, [
      { url: "/api/servers/srv_paris/approvals/a%2F1", method: "GET" },
      { url: "/api/servers/srv_paris/approvals/a1/approve?async=true", method: "POST" },
      { url: "/api/servers/srv_paris/approvals/a1/approve?async=true", method: "POST" },
    ]);
    assert.deepEqual(bodies, [null, { async: true, reviewedInFull: true }, { async: true }]);
  });
});

describe("reads and changes together", () => {
  it("never answers a read after a change with one from before it", async () => {
    const waiting: Array<(res: Response) => void> = [];
    globalThis.fetch = ((_url: string, init?: RequestInit) =>
      init?.method
        ? Promise.resolve(Response.json({}))
        : new Promise((resolve) => waiting.push(resolve))) as typeof fetch;
    const api = createApi("main");
    const before = api.listApps();
    await api.deleteApp("shop");
    const after = api.listApps();
    assert.equal(waiting.length, 2);
    waiting[0]!(Response.json({ apps: ["old"] }));
    waiting[1]!(Response.json({ apps: ["new"] }));
    assert.deepEqual([await before, await after], [{ apps: ["old"] }, { apps: ["new"] }]);
  });
});

describe("the end of a session", () => {
  it("is noticed, but a wrong password is not one", async () => {
    let ended = 0;
    const stop = watchSessionEnd(() => ended++);
    const api = createApi("srv_paris");
    respond = () => Response.json({ error: "Incorrect password." }, { status: 401 });
    await assert.rejects(api.listApps(), ApiHttpError);
    assert.equal(ended, 0);
    respond = () => Response.json({ error: "Authentication required." }, { status: 401 });
    await assert.rejects(api.listApps(), ApiHttpError);
    assert.equal(ended, 1);
    stop();
    await assert.rejects(api.listApps(), ApiHttpError);
    assert.equal(ended, 1);
  });
});
