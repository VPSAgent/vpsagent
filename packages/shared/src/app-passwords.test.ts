import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { validateAppPassword, validateAppPasswordUser } from "./app-passwords.js";
import { HttpRuntimeBridgeClient } from "./runtime-bridge.js";
import { redactSecrets } from "./safety.js";
import { RegistryStore } from "./store.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const messageOf = (task: () => unknown): string => {
  try {
    task();
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error("Expected an error.");
};

describe("the password rules", () => {
  const context = { user: "visitor", slug: "team-wiki" };

  it("accepts long, plain passwords", () => {
    for (const good of ["maple-river-42-stone", "x7#Kq!m2$Vb9", "four words with spaces"]) {
      expect(validateAppPassword(good, context)).toBe(good);
    }
  });

  it("refuses short, easy and unusable ones without repeating them", () => {
    const bad = [
      "short-7",
      "a".repeat(73),
      "aaaaaaaaaaaaaaaa",
      "my-Password-2026",
      "Visitor-2026-ok",
      "the-team-wiki-door",
      "schön-und-lang-genug",
      " space-at-the-start",
      "line\nbreak-inside-it",
    ];
    for (const password of bad) {
      const message = messageOf(() => validateAppPassword(password, context));
      expect(message).not.toContain(password.trim());
    }
  });

  it("only accepts user names that are safe in a browser and in the web server's settings", () => {
    expect(validateAppPasswordUser("  anna.b@example.com ")).toBe("anna.b@example.com");
    const bad = ["", "two words", "a:b", "{env.HOME}", "import", "-x", "ä", "a".repeat(65), "a\nb"];
    for (const user of bad) {
      expect(() => validateAppPasswordUser(user)).toThrow(/user name/);
    }
  });
});

describe("the store", () => {
  it("keeps an app marked when it is changed, and when it is deleted and created again", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-passwords-"));
    const store = new RegistryStore(path.join(dir, "db.sqlite"));
    cleanups.push(() => {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const save = (domain: string | null) =>
      store.upsertApp({
        slug: "wiki",
        name: "Wiki",
        sourceType: "image",
        image: "nginx:alpine",
        gitRepoUrl: null,
        gitBranch: null,
        dockerfilePath: "Dockerfile",
        domain,
        folderPath: "/tmp/wiki",
        internalPort: 8080,
        status: "running",
        cpuLimit: "0.5",
        memoryLimitMb: 256,
        companions: [],
      });

    expect(save("wiki.example.com").passwordProtected).toBe(false);
    store.appPasswords.setUser("wiki", "anna");
    expect(store.getApp("wiki")!.passwordProtected).toBe(true);
    expect(save("other.example.com").passwordProtected).toBe(true);

    store.deleteApp("wiki");
    expect(save("wiki.example.com").passwordProtected).toBe(true);

    store.appPasswords.setUser("wiki", null);
    expect(store.listApps()[0]!.passwordProtected).toBe(false);
  });
});

describe("the Runtime Bridge client", () => {
  async function openClient(status: number, body: unknown) {
    const paths: string[] = [];
    const server = http.createServer((req, res) => {
      paths.push(req.url!);
      req.resume();
      req.on("end", () => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => server.close());
    const { port } = server.address() as AddressInfo;
    const client = new HttpRuntimeBridgeClient({
      baseUrl: `http://127.0.0.1:${port}`,
      runtimeToken: "t".repeat(32),
    });
    return { paths, client };
  }

  it("never routes an app with a password through a bridge that would ignore it", async () => {
    const { client, paths } = await openClient(404, { error: "Not found" });
    const outdated = { statusCode: 501, message: expect.stringMatching(/one-time update/) };
    await expect(
      client.routeCaddy({
        slug: "wiki",
        domain: "wiki.example.com",
        internalPort: 8080,
        requirePassword: true,
      }),
    ).rejects.toMatchObject(outdated);
    await expect(client.appPassword({ action: "status", slug: "wiki" })).rejects.toMatchObject(
      outdated,
    );
    await expect(client.checkAppAddresses("wiki", null)).rejects.toMatchObject(outdated);
    expect(paths).toEqual([
      "/v1/apps/route-protected",
      "/v1/apps/password",
      "/v1/apps/check-addresses",
    ]);
  });

  it("takes an app offline without asking for a password", async () => {
    const { client, paths } = await openClient(200, {
      ok: true,
      slug: "wiki",
      domain: null,
      routed: false,
    });
    await client.routeCaddy({
      slug: "wiki",
      domain: null,
      internalPort: 8080,
      requirePassword: true,
    });
    expect(paths).toEqual(["/v1/apps/route-caddy"]);
  });

  it("refuses address checks it cannot understand", async () => {
    const { client } = await openClient(200, {
      slug: "wiki",
      addresses: [{ domain: "a.com", redirect: false, state: "great", reason: "ok", pointsTo: [] }],
    });
    await expect(client.checkAppAddresses("wiki", "203.0.113.7")).rejects.toThrow();
  });
});

it("hides password hashes in logs and errors", () => {
  const secret = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ1";
  const out = redactSecrets(`Caddyfile:4: visitor $2a$10$${secret} is not valid`);
  expect(out).not.toContain("abcdefgh");
  expect(out).toContain("is not valid");
});
