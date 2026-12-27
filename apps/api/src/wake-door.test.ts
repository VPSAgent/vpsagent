import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { WakeResult } from "./sleeping-apps.js";
import { createWakeDoor } from "./wake-door.js";

const PAGE = { accept: "text/html,application/xhtml+xml", "x-forwarded-method": "GET" };
const API = { accept: "application/json", "x-forwarded-method": "POST" };

let door: http.Server;
let asked: string[];
afterEach(() => {
  door.closeAllConnections();
  door.close();
});

async function open(answer: (slug: string) => Promise<WakeResult>, longestWaitMs?: number) {
  asked = [];
  door = createWakeDoor(
    {
      wake: (slug) => {
        asked.push(slug);
        return answer(slug);
      },
    },
    longestWaitMs,
  );
  await new Promise<void>((resolve) => door.listen(0, "127.0.0.1", resolve));
  const { port } = door.address() as AddressInfo;
  return (path: string, headers: Record<string, string>, signal?: AbortSignal) =>
    fetch(`http://127.0.0.1:${port}${path}`, { headers, signal: signal ?? null });
}

const never = () => new Promise<WakeResult>(() => {});

describe("wake door", () => {
  it("shows a person a page that opens the app by itself", async () => {
    const ask = await open(never);
    const res = await ask("/wake/shop?next=%2Fcart", PAGE);
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("2");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const html = await res.text();
    expect(html).toContain("This app is waking up");
    expect(html).toContain('http-equiv="refresh"');
    expect(html).not.toContain("cart");
    expect(asked).toEqual(["shop"]);
  });

  it("holds an API call until the app is awake, then lets it pass", async () => {
    let wakeUp!: (result: WakeResult) => void;
    const ask = await open(() => new Promise((resolve) => (wakeUp = resolve)));
    let isDone = false;
    const answer = ask("/wake/shop", API).then((res) => {
      isDone = true;
      return res;
    });
    await expect.poll(() => asked.length).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(isDone).toBe(false);
    wakeUp({ state: "awake" });
    expect((await answer).status).toBe(204);
  });

  it.each([
    ["an upload of a form", { ...PAGE, "x-forwarded-method": "POST" }],
    ["data a page loads", { ...PAGE, "sec-fetch-dest": "empty" }],
  ])("holds %s instead of showing the page", async (_name, headers) => {
    const ask = await open(never, 40);
    const res = await ask("/wake/shop", headers);
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("10");
    expect(await res.text()).not.toContain("<html");
  });

  it("says so when the server is full or the app does not start", async () => {
    let state: "no_memory" | "failed" = "no_memory";
    const ask = await open(async () => ({ state, reason: "secret detail" }));
    const full = await (await ask("/wake/shop", PAGE)).text();
    expect(full).toContain("The server is full right now");
    state = "failed";
    const failed = await (await ask("/wake/shop", PAGE)).text();
    expect(failed).toContain("could not wake up");
    expect(full + failed).not.toContain("secret detail");
    expect((await ask("/wake/shop", API)).headers.get("retry-after")).toBe("60");
  });

  it("answers like a stopped app when the app is not asleep", async () => {
    const ask = await open(async () => ({ state: "not_asleep" }));
    expect((await ask("/wake/shop", PAGE)).status).toBe(502);
    expect((await ask("/wake/shop", API)).status).toBe(502);
  });

  it("knows no other request", async () => {
    const ask = await open(never);
    for (const path of ["/", "/wake/", "/wake/Shop", "/wake/shop/stop", "/wake/a%2Fb", "/api/apps"]) {
      expect((await ask(path, API)).status, path).toBe(502);
    }
    expect(asked).toEqual([]);
  });

  it("lets only so many wait for one app, and frees the place of who leaves", async () => {
    const ask = await open(never, 5_000);
    const leave = new AbortController();
    const held = Array.from({ length: 50 }, () => ask("/wake/shop", API, leave.signal).catch(() => null));
    await expect.poll(() => asked.length).toBe(50);
    expect((await ask("/wake/shop", API)).status).toBe(503);
    leave.abort();
    await Promise.all(held);
    const again = new AbortController();
    await expect
      .poll(async () => {
        const quick = await Promise.race([
          ask("/wake/shop", API, again.signal).then(() => "sent away", () => "left"),
          new Promise((resolve) => setTimeout(resolve, 40, "waits")),
        ]);
        return quick;
      })
      .toBe("waits");
    again.abort();
  });
});
