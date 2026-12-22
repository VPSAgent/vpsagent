import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createApi, createMainApi } from "../src/api/client.ts";
import { ApiHttpError } from "../src/api/http.ts";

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
