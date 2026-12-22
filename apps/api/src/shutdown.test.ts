import http from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { closeServers } from "./shutdown.js";

it("does not wait for connections that a proxy keeps open, but does for a running request", async () => {
  let answer = () => {};
  const server = http.createServer((_req, res) => {
    answer = () => res.end("done");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const agent = new http.Agent({ keepAlive: true });
  const { port } = server.address() as AddressInfo;
  const received = new Promise<string>((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port, agent }, (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => resolve(text));
      })
      .on("error", reject);
  });
  await new Promise((resolve) => server.once("request", resolve));

  const startedAt = Date.now();
  let isClosed = false;
  const closed = closeServers([server], 4_000).then(() => {
    isClosed = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(isClosed).toBe(false);
  answer();
  expect(await received).toBe("done");
  await closed;
  expect(Date.now() - startedAt).toBeLessThan(2_000);
  agent.destroy();
});
