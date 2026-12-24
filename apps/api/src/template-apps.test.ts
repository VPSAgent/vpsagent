import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AppRecord,
  MINIFLUX_TEMPLATE,
  READY_MADE_APPS,
  type RuntimeBridge,
  VAULTWARDEN_TEMPLATE,
  templateNextSteps,
} from "@vpsagent/shared";
import {
  type TestNode,
  createInProcessHubTransport,
  createNode,
  createPass,
  joinAndConnect,
  tool,
} from "./fleet.test-support.js";
import { assertAgentLeavesTemplateSecrets, readyMadeShelf } from "./template-apps.js";

const cleanups: Array<() => void> = [];
const routes: Array<{ domain: string | null }> = [];
const readiness: Array<{ timeoutSeconds?: number; probePath?: string }> = [];
let failStart = false;
let failReady = false;

const lifecycle = vi.fn(async (slug: string) => {
  if (failStart) throw new Error("docker is busy");
  return { slug, status: "running" };
});
const bridge = {
  lifecycle,
  removeWorkload: async (slug: string) => ({ ok: true, slug }),
  waitForReadiness: async (slug: string, options: (typeof readiness)[number]) => {
    readiness.push(options);
    return {
      ready: !failReady,
      slug,
      status: "running",
      attempts: 1,
      elapsedMs: 1,
      httpProbe: null,
      reason: failReady ? "The app did not answer." : null,
    };
  },
  routeCaddy: async (route: { slug: string; domain: string | null }) => {
    routes.push(route);
    return { ok: true, slug: route.slug, domain: route.domain, routed: Boolean(route.domain) };
  },
  execInApp: async () => {
    throw new Error("a ready-made app must never be asked for its T3 version");
  },
} as unknown as Partial<RuntimeBridge>;

let node: TestNode;
beforeEach(async () => {
  routes.length = 0;
  readiness.length = 0;
  failStart = false;
  failReady = false;
  lifecycle.mockClear();
  node = await createNode({ domain: "vps.example.com", bridge });
  cleanups.push(node.close);
});
afterEach(() => {
  for (const close of cleanups.splice(0).reverse()) close();
});

const imageOf = (template: { source: { type: string } }) =>
  (template.source as unknown as { image: string }).image;
const env = (slug: string) => node.store.getAppEnvMapForRuntime(slug);
const launch = (body: Record<string, unknown>) => node.call("POST", "/api/apps", body);
const setDomain = (slug: string, domain: string | null) =>
  node.call("PUT", `/api/apps/${slug}/domain`, { domain });

async function installed(
  template: string,
  slug: string,
  domain?: string | null,
) {
  const def = READY_MADE_APPS.find((t) => t.id === template);
  const chosenDomain =
    domain !== undefined ? domain : def?.firstVisitorAdmin ? null : `${slug}.example.com`;
  const res = await launch({
    template,
    slug,
    domain: chosenDomain,
    ...(chosenDomain === null ? { noDomain: true } : {}),
    createOnly: true,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return node.store.getApp(slug)!;
}

/** Pretends the app was installed by an older VPSAgent that offered another version. */
function runsVersion(slug: string, image: string, more: Partial<AppRecord> = {}) {
  const app = node.store.getApp(slug)!;
  node.store.upsertApp({ ...app, image, ...more });
}

describe("launching a ready-made app", () => {
  it.each(READY_MADE_APPS)("starts $name with its own settings", async (template) => {
    const app = await installed(template.id, "my-app");
    const expectedDomain = template.firstVisitorAdmin ? null : "my-app.example.com";
    expect(app).toMatchObject({
      name: template.name,
      status: "running",
      sourceType: "image",
      image: imageOf(template),
      internalPort: template.internalPort,
      domain: expectedDomain,
      runtimeOptions: template.runtimeOptions,
      companions: template.companions,
    });
    expect(env("my-app")).toMatchObject(template.fixedEnv);
    expect(readiness).toEqual([
      expect.objectContaining({ timeoutSeconds: 60, probePath: template.probePath }),
    ]);
    if (template.addressEnv && expectedDomain) {
      expect(env("my-app")[template.addressEnv]).toBe(`https://${expectedDomain}`);
    }
    if (template.firstVisitorAdmin) {
      const pub = await launch({
        template: template.id,
        slug: "too-open",
        domain: "too-open.example.com",
        createOnly: true,
      });
      expect(pub.status).toBe(400);
      expect(pub.body.error).toContain("start private");
    }
  });

  it("makes up a new password for every app and never sends it along", async () => {
    await installed("vaultwarden", "one");
    const res = await launch({ template: "vaultwarden", slug: "two", domain: "two.example.com" });
    const secrets = [env("one").ADMIN_TOKEN!, env("two").ADMIN_TOKEN!];
    expect(new Set(secrets).size).toBe(2);
    for (const secret of secrets) expect(secret).toMatch(/^[\w-]{32}$/);
    const page = await node.call("GET", "/api/apps/two");
    const everything = JSON.stringify([
      res.body,
      page.body,
      node.store.listAuditEvents({ limit: 100 }),
      node.store.listDeployments(),
    ]);
    for (const secret of secrets) expect(everything).not.toContain(secret);
    expect(page.body.envVars).toContainEqual(
      expect.objectContaining({ key: "ADMIN_TOKEN", isSecret: true, maskedValue: "••••••••" }),
    );
  });

  it("connects the database and works without an address at first", async () => {
    await installed("miniflux", "news", null);
    expect(env("news")).toMatchObject({
      ADMIN_USERNAME: "admin",
      POSTGRES_DB: "app_news",
      DATABASE_URL: expect.stringContaining("@postgres:5432/app_news"),
    });
    expect(env("news").BASE_URL).toBeUndefined();
    const { body } = await node.call("GET", "/api/apps/news/first-steps");
    expect(body.steps[0]).toContain("Give the app a web address first");
  });

  it("leaves nothing behind when the first start fails", async () => {
    failReady = true;
    expect((await launch({ template: "trilium", slug: "notes" })).status).toBe(502);
    expect(node.store.getApp("notes")).toBeNull();
  });
});

describe("keeping data and passwords", () => {
  it("never replaces a password on a rebuild, a settings change or another deploy", async () => {
    await installed("miniflux", "news");
    const before = env("news");
    expect((await node.call("POST", "/api/apps/news/rebuild")).status).toBe(200);
    expect((await node.call("PATCH", "/api/apps/news", { memoryLimitMb: 512 })).status).toBe(200);
    expect((await launch({ template: "miniflux", slug: "news" })).status).toBe(201);
    expect(env("news")).toEqual(before);
  });

  it("does not bring back a password the owner removed on purpose", async () => {
    await installed("vaultwarden", "safe");
    await node.call("PUT", "/api/apps/safe/env", { deleteKeys: ["ADMIN_TOKEN"] });
    expect(env("safe").ADMIN_TOKEN).toBeUndefined();
    expect((await launch({ template: "vaultwarden", slug: "safe" })).status).toBe(201);
    expect(env("safe").ADMIN_TOKEN).toBeUndefined();
    expect((await node.call("GET", "/api/apps/safe/first-steps")).body.passwordLabel).toBeNull();
    expect((await node.call("POST", "/api/apps/safe/first-password")).status).toBe(404);
  });

  it("puts back a missing safe default but keeps the owner's own choice", async () => {
    await installed("vaultwarden", "safe");
    await node.call("PUT", "/api/apps/safe/env", {
      vars: [{ key: "SIGNUPS_ALLOWED", value: "true" }],
      deleteKeys: ["IP_HEADER"],
    });
    await launch({ template: "vaultwarden", slug: "safe" });
    expect(env("safe")).toMatchObject({ SIGNUPS_ALLOWED: "true", IP_HEADER: "X-Forwarded-For" });
  });
});

describe("the app's own address", () => {
  it("tells the app its new address and restarts it once", async () => {
    await installed("vaultwarden", "safe");
    lifecycle.mockClear();
    expect((await setDomain("safe", "vault.example.org")).status).toBe(200);
    expect(env("safe").DOMAIN).toBe("https://vault.example.org");
    expect(lifecycle).toHaveBeenCalledTimes(1);
    // The same address again, or none at all, changes nothing in the app.
    await setDomain("safe", "vault.example.org");
    await setDomain("safe", null);
    expect(lifecycle).toHaveBeenCalledTimes(1);
    expect(env("safe").DOMAIN).toBe("https://vault.example.org");
  });

  it("leaves apps alone that do not need to know it", async () => {
    await installed("trilium", "notes");
    lifecycle.mockClear();
    expect((await setDomain("notes", "notes.example.org")).status).toBe(200);
    expect(lifecycle).not.toHaveBeenCalled();
  });

  it("says what to do when the app cannot restart, and a second try fixes it", async () => {
    await installed("miniflux", "news");
    failStart = true;
    const res = await setDomain("news", "read.example.org");
    expect(res.status).toBe(502);
    expect(res.body.error).toContain("The address is now read.example.org");
    expect(res.body.error).toContain("set BASE_URL to https://read.example.org");
    expect(env("news").BASE_URL).toBe("https://news.example.com");
    failStart = false;
    expect((await setDomain("news", "read.example.org")).status).toBe(200);
    expect(env("news").BASE_URL).toBe("https://read.example.org");
  });
});

describe("updating a ready-made app", () => {
  const older = "ghcr.io/miniflux/miniflux:2.2.9";

  it("keeps name, limits, address, settings and passwords, and can go back", async () => {
    await installed("miniflux", "news");
    const before = env("news");
    runsVersion("news", older, { name: "Morning news", memoryLimitMb: 1024, cpuLimit: "1" });
    node.store.updateSetupState({ appsBaseDomain: "apps.example.net" });

    expect((await node.call("GET", "/api/apps/news/first-steps")).body).toMatchObject({
      installedVersion: "2.2.9",
      offeredVersion: "2.3.6",
      update: "normal",
    });
    // A rebuild is not an update.
    await node.call("POST", "/api/apps/news/rebuild");
    expect(node.store.getApp("news")?.image).toBe(older);

    expect((await launch({ template: "miniflux", slug: "news" })).status).toBe(201);
    expect(node.store.getApp("news")).toMatchObject({
      image: imageOf(MINIFLUX_TEMPLATE),
      name: "Morning news",
      memoryLimitMb: 1024,
      cpuLimit: "1",
      domain: "news.example.com",
      rollbackAvailable: true,
      previousImage: older,
    });
    expect(env("news")).toEqual(before);

    expect((await node.call("POST", "/api/apps/news/rollback")).status).toBe(200);
    expect(node.store.getApp("news")).toMatchObject({
      image: older,
      runtimeOptions: MINIFLUX_TEMPLATE.runtimeOptions,
    });
  });

  it("asks before a big step, never goes back, and never replaces another app", async () => {
    await installed("miniflux", "news");
    const again = (more: Record<string, unknown> = {}) =>
      launch({ template: "miniflux", slug: "news", ...more });

    runsVersion("news", "ghcr.io/miniflux/miniflux:1.9.0");
    const big = await again();
    expect([big.status, big.body.error]).toEqual([
      409,
      expect.stringContaining("from Miniflux 1.9.0 to 2.3.6, a big step"),
    ]);
    expect(node.store.getApp("news")?.image).toBe("ghcr.io/miniflux/miniflux:1.9.0");
    expect((await again({ allowMajorUpdate: true })).status).toBe(201);

    runsVersion("news", "ghcr.io/miniflux/miniflux:9.0.0");
    for (const more of [{}, { allowMajorUpdate: true }]) {
      const back = await again(more);
      expect([back.status, back.body.error]).toEqual([
        409,
        expect.stringContaining("Update VPSAgent first"),
      ]);
    }
    const other = await launch({ template: "trilium", slug: "news" });
    expect([other.status, other.body.error]).toEqual([
      409,
      expect.stringContaining("already the short name of another app"),
    ]);
  });

  it("does not make a public app look private", async () => {
    await installed("miniflux", "news");
    const res = await launch({ template: "miniflux", slug: "news", domain: null });
    expect(res.status).toBe(409);
    expect(res.body.error).toContain("still public at https://news.example.com");
    expect(res.body.error).not.toContain("private by default");
  });

  it("keeps template secrets classified as secret on redeploy even if envSecretFlags tries to clear them", async () => {
    await installed("vaultwarden", "safe");
    const res = await launch({
      slug: "safe",
      name: "Vaultwarden",
      sourceType: "image",
      image: imageOf(VAULTWARDEN_TEMPLATE),
      internalPort: VAULTWARDEN_TEMPLATE.internalPort,
      envSecretFlags: { ADMIN_TOKEN: false },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const stored = node.store.listAppEnvVars("safe").find((v) => v.key === "ADMIN_TOKEN");
    expect(stored?.isSecret).toBe(true);
  });

  it("fixes version, port and database in the settings, but not the rest", async () => {
    await installed("miniflux", "news");
    const patch = (body: Record<string, unknown>) => node.call("PATCH", "/api/apps/news", body);
    for (const [body, reason] of [
      [{ image: "ghcr.io/miniflux/miniflux:latest" }, "its version is fixed"],
      [{ internalPort: 9000 }, "its port and database are fixed"],
      [{ companions: [] }, "its port and database are fixed"],
      [{ companions: [{ type: "postgres", version: "18-alpine" }] }, "its port and database"],
    ] as const) {
      const res = await patch(body);
      expect([res.status, res.body.error]).toEqual([400, expect.stringContaining(reason)]);
    }
    const app = node.store.getApp("news")!;
    // The settings form always sends the fixed values along.
    const saved = await patch({
      name: "Reader",
      image: app.image,
      internalPort: app.internalPort,
      companions: app.companions,
      memoryLimitMb: 384,
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(node.store.getApp("news")).toMatchObject({ name: "Reader", memoryLimitMb: 384 });
  });
});

describe("the owner's pages", () => {
  it("shows the shelf with what each app needs", async () => {
    const { status, body } = await node.call("GET", "/api/apps/_ready-made");
    expect(status).toBe(200);
    expect(body.apps).toEqual(JSON.parse(JSON.stringify(readyMadeShelf(READY_MADE_APPS))));
    expect(body.apps).toContainEqual(
      expect.objectContaining({ id: "miniflux", memoryMb: 512, databases: ["Postgres"] }),
    );
    expect(body.apps.map((app: { id: string }) => app.id)).not.toContain("t3-code");
  });

  it("shows the made-up password to the owner only, and writes that down", async () => {
    await installed("vaultwarden", "safe");
    const steps = await node.call("GET", "/api/apps/safe/first-steps");
    expect(steps.body).toMatchObject({ passwordLabel: "Admin page password", update: "none" });
    expect(JSON.stringify(steps.body)).not.toContain(env("safe").ADMIN_TOKEN);

    const shown = await node.call("POST", "/api/apps/safe/first-password");
    expect(shown.body).toEqual({
      label: "Admin page password",
      password: env("safe").ADMIN_TOKEN,
    });
    const audit = node.store.listAuditEvents({ limit: 5 });
    expect(audit[0]?.summary).toBe('Showed the ADMIN_TOKEN of "safe" on the dashboard');
    expect(JSON.stringify(audit)).not.toContain(env("safe").ADMIN_TOKEN);

    const stranger = await node.app.request("https://vps.example.com/api/apps/safe/first-password", {
      method: "POST",
      headers: { host: "vps.example.com", "x-forwarded-proto": "https" },
    });
    expect(stranger.status).toBe(401);
  });

  it("has no first steps for other apps", async () => {
    await launch({ slug: "plain", name: "Plain", sourceType: "image", image: "nginx:1.29.1" });
    for (const slug of ["plain", "missing"]) {
      expect((await node.call("GET", `/api/apps/${slug}/first-steps`)).status).toBe(404);
      expect((await node.call("POST", `/api/apps/${slug}/first-password`)).status).toBe(404);
    }
  });
});

describe("an AI with the shelf", () => {
  it("launches an app and passes the steps on, but never sees the password", async () => {
    const pass = await createPass(node, { scope: "auto-approve" });
    const res = await tool(node, pass.raw, "deploy_app", {
      template: "vaultwarden",
      slug: "safe",
      domain: "safe.example.com",
    });
    expect(res.isError, res.text).toBe(false);
    const { firstStepsUrl, pairingDashboardUrl, afterDeploySteps } = res.data.result;
    expect(firstStepsUrl).toBe("https://vps.example.com/#apps/safe/start");
    expect(pairingDashboardUrl).toBeUndefined();
    expect(afterDeploySteps).toEqual(templateNextSteps(VAULTWARDEN_TEMPLATE, "safe.example.com"));
    const secret = env("safe").ADMIN_TOKEN!;
    const texts = [res.text];
    for (const [name, args] of [
      ["get_app", { slug: "safe" }],
      ["list_apps", {}],
      ["list_deployments", { slug: "safe" }],
    ] as const) {
      texts.push((await tool(node, pass.raw, name, args)).text);
    }
    for (const text of texts) expect(text).not.toContain(secret);
  });

  it("may not replace or remove the owner's password", async () => {
    await installed("vaultwarden", "safe");
    const before = env("safe");
    const pass = await createPass(node, { scope: "approval-required" });
    for (const args of [
      { vars: [{ key: "ADMIN_TOKEN", value: "known-to-the-ai" }] },
      { deleteKeys: ["ADMIN_TOKEN"] },
    ]) {
      const res = await tool(node, pass.raw, "update_app_env", { slug: "safe", ...args });
      expect(res.isError).toBe(true);
      expect(res.text).toContain("Only the owner can change or remove ADMIN_TOKEN");
    }
    const mine = await tool(node, pass.raw, "deploy_app", {
      template: "vaultwarden",
      slug: "other",
      envVars: { ADMIN_TOKEN: "known-to-the-ai" },
    });
    expect(mine.text).toContain("sets ADMIN_TOKEN itself");
    // Even without passing `template`, an AI cannot overwrite the server-generated secret.
    const bypass = await tool(node, pass.raw, "deploy_app", {
      slug: "safe",
      name: "Vaultwarden",
      sourceType: "image",
      image: imageOf(VAULTWARDEN_TEMPLATE),
      internalPort: VAULTWARDEN_TEMPLATE.internalPort,
      envVars: { ADMIN_TOKEN: "known-to-the-ai" },
    });
    expect(bypass.isError).toBe(true);
    expect(bypass.text).toContain("Only the owner can change or remove ADMIN_TOKEN");
    expect(node.store.listApprovals()).toEqual([]);
    expect(env("safe")).toEqual(before);
    expect(() => assertAgentLeavesTemplateSecrets(null, ["ADMIN_TOKEN"])).not.toThrow();
  });

  it("shows the owner in plain words what an approval does", async () => {
    await installed("miniflux", "news");
    runsVersion("news", "ghcr.io/miniflux/miniflux:1.9.0", { name: "Morning news" });
    const pass = await createPass(node, { scope: "approval-required" });
    const ask = (args: Record<string, unknown>) =>
      tool(node, pass.raw, "deploy_app", { template: "miniflux", ...args });

    const early = await ask({ slug: "news" });
    expect(early.isError).toBe(true);
    expect(early.text).toContain("allowMajorUpdate: true");
    expect(node.store.listApprovals()).toEqual([]);

    await ask({ slug: "news", allowMajorUpdate: true });
    await ask({ slug: "fresh" });
    expect(node.store.listApprovals().map((a) => a.summary).sort()).toEqual([
      'Install the ready-made app Miniflux 2.3.6 as "Miniflux" (fresh)',
      'Update Miniflux "Morning news" (news) from 1.9.0 to 2.3.6. This is a big step: save a recovery point first',
    ]);
    const update = node.store.listApprovals().find((a) => a.targetSlug === "news")!;
    const approved = await node.call("POST", `/api/approvals/${update.id}/approve`, {});
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    await expect.poll(() => node.store.getApp("news")?.image).toBe(imageOf(MINIFLUX_TEMPLATE));
    const waited = await tool(node, pass.raw, "wait_for_approval", { approvalId: update.id });
    expect(waited.data.firstStepsUrl).toContain("#apps/news/start");
    expect(waited.data.pairingDashboardUrl).toBeUndefined();
  });

  it("tells a pass for one app nothing about other apps", async () => {
    await installed("vaultwarden", "safe");
    runsVersion("safe", imageOf(VAULTWARDEN_TEMPLATE), { name: "Family secrets" });
    const pass = await createPass(node, { scope: "auto-approve", allowedSlugs: ["news"] });
    for (const [name, args] of [
      ["deploy_app", { template: "miniflux", slug: "safe" }],
      ["update_app_env", { slug: "safe", deleteKeys: ["ADMIN_TOKEN"] }],
    ] as const) {
      const res = await tool(node, pass.raw, name, args);
      expect(res.isError).toBe(true);
      expect(res.text).toContain("Permission denied");
      expect(res.text).not.toContain("Family secrets");
    }
  });

  it("explains that a managed server is too old for an app", async () => {
    const london = await createNode({
      domain: "london.example.com",
      transport: createInProcessHubTransport(node.app),
      bridge,
    });
    cleanups.push(london.close);
    await joinAndConnect(node, london, "London");
    const pass = await createPass(node, { scope: "auto-approve", serverAccess: "all" });
    // A template this server does not know either gets the very answer an older one gives.
    const res = await tool(node, pass.raw, "deploy_app", {
      template: "from-the-future",
      slug: "app",
      server: "London",
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('Server "London"');
    expect(res.text).toContain("Nothing was changed. Ask the owner to update VPSAgent on that server");
    expect(london.store.listApps()).toEqual([]);

    const known = await tool(node, pass.raw, "deploy_app", {
      template: "uptime-kuma",
      slug: "status",
      server: "London",
    });
    expect(known.isError, known.text).toBe(false);
    expect(london.store.getApp("status")?.runtimeOptions.template).toBe("uptime-kuma");
  });

  it("requires owner approval before an AI publishes a private first-visitor-admin app", async () => {
    const pass = await createPass(node, { scope: "safe-auto-deploy" });
    const created = await tool(node, pass.raw, "deploy_app", {
      template: "uptime-kuma",
      slug: "status",
    });
    expect(created.isError, created.text).toBe(false);
    expect(node.store.getApp("status")?.domain).toBeNull();

    // Even with Safe Auto-Deploy, connecting a public domain for the first time requires owner approval.
    const publish = await tool(node, pass.raw, "set_app_domain", {
      slug: "status",
      domain: "status.example.com",
    });
    expect(publish.isError, publish.text).toBe(false);
    expect(publish.data.status).toBe("pending_approval");
    expect(node.store.getApp("status")?.domain).toBeNull();

    // Once the owner approves, publishing succeeds.
    const approved = await node.call(
      "POST",
      `/api/approvals/${publish.data.approvalId}/approve`,
      {},
    );
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(node.store.getApp("status")?.domain).toBe("status.example.com");
  });

  it("keeps template secret designation even across repeated ordinary redeploys", async () => {
    await installed("vaultwarden", "safe");
    const secretBefore = env("safe").ADMIN_TOKEN;
    // First ordinary redeploy drops the template label.
    await node.executor.deployApp(
      {
        slug: "safe",
        name: "Vaultwarden",
        sourceType: "image",
        image: imageOf(VAULTWARDEN_TEMPLATE),
        internalPort: 8080,
        domain: "safe.example.com",
        envVars: {},
      },
      "user",
    );
    expect(node.store.getApp("safe")?.runtimeOptions.template).toBeNull();
    // Second ordinary redeploy attempting to unset isSecret still keeps ADMIN_TOKEN secret.
    await node.executor.deployApp(
      {
        slug: "safe",
        name: "Vaultwarden",
        sourceType: "image",
        image: imageOf(VAULTWARDEN_TEMPLATE),
        internalPort: 8080,
        domain: "safe.example.com",
        envVars: {},
        envSecretFlags: { ADMIN_TOKEN: false },
      },
      "user",
    );
    const stored = node.store.listAppEnvVars("safe").find((v) => v.key === "ADMIN_TOKEN");
    expect(stored?.isSecret).toBe(true);
    expect(env("safe").ADMIN_TOKEN).toBe(secretBefore);
  });

  it("blocks an AI from publishing a first-visitor-admin image via ordinary image deploy", async () => {
    const pass = await createPass(node, { scope: "safe-auto-deploy" });
    const res = await tool(node, pass.raw, "deploy_app", {
      slug: "raw-kuma",
      name: "Raw Kuma",
      sourceType: "image",
      image: imageOf(READY_MADE_APPS.find((t) => t.id === "uptime-kuma")!),
      internalPort: 3001,
      domain: "raw-kuma.example.com",
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("must start private");
    expect(node.store.getApp("raw-kuma")).toBeNull();

    // Launching privately works, and subsequent set_app_domain still requires owner approval.
    const priv = await tool(node, pass.raw, "deploy_app", {
      slug: "raw-kuma",
      name: "Raw Kuma",
      sourceType: "image",
      image: imageOf(READY_MADE_APPS.find((t) => t.id === "uptime-kuma")!),
      internalPort: 3001,
      noDomain: true,
    });
    expect(priv.isError, priv.text).toBe(false);
    const publish = await tool(node, pass.raw, "set_app_domain", {
      slug: "raw-kuma",
      domain: "raw-kuma.example.com",
    });
    expect(publish.isError, publish.text).toBe(false);
    expect(publish.data.status).toBe("pending_approval");
    expect(node.store.getApp("raw-kuma")?.domain).toBeNull();

    // Equivalent registry/case image names are also caught.
    const alias = await tool(node, pass.raw, "deploy_app", {
      slug: "alias-kuma",
      name: "Alias Kuma",
      sourceType: "image",
      image: "docker.io/LOUIslam/Uptime-Kuma:2.5.13",
      internalPort: 3001,
      domain: "alias-kuma.example.com",
    });
    expect(alias.isError).toBe(true);
    expect(alias.text).toContain("must start private");

    // Replacing an existing public ordinary app with a first-visitor-admin image is also blocked.
    await launch({
      slug: "public-plain",
      name: "Public Plain",
      sourceType: "image",
      image: "nginx:1.29.1",
      domain: "public-plain.example.com",
    });
    const replacePublic = await tool(node, pass.raw, "deploy_app", {
      slug: "public-plain",
      name: "Public Plain",
      sourceType: "image",
      image: "docker.io/louislam/uptime-kuma:2.5.13",
      internalPort: 3001,
      domain: "public-plain.example.com",
    });
    expect(replacePublic.isError).toBe(true);
    expect(replacePublic.text).toContain("must start private");

    // Replacing an existing private template app (vaultwarden) with a first-visitor-admin image + domain is also blocked.
    await launch({ template: "vaultwarden", slug: "priv-vw", domain: null, noDomain: true });
    const replacePrivate = await tool(node, pass.raw, "deploy_app", {
      slug: "priv-vw",
      name: "Priv VW",
      sourceType: "image",
      image: "louislam/uptime-kuma:2.5.13",
      internalPort: 3001,
      domain: "priv-vw.example.com",
    });
    expect(replacePrivate.isError).toBe(true);
    expect(replacePrivate.text).toContain("must start private");

    // Replacing an existing public ordinary app using noDomain: true (which keeps existing.domain) is also blocked.
    const replacePublicNoDomain = await tool(node, pass.raw, "deploy_app", {
      slug: "public-plain",
      name: "Public Plain",
      sourceType: "image",
      image: "louislam/uptime-kuma:2.5.13",
      internalPort: 3001,
      noDomain: true,
    });
    expect(replacePublicNoDomain.isError, replacePublicNoDomain.text).toBe(false);
    expect(replacePublicNoDomain.data.status).toBe("pending_approval");
    expect(node.store.getApp("public-plain")?.image).toBe("nginx:1.29.1");

    // Changing a public app's image via update_app_settings to a first-visitor-admin image requires approval / is blocked.
    const switchImage = await tool(node, pass.raw, "update_app_settings", {
      slug: "public-plain",
      image: "louislam/uptime-kuma:2.5.13",
    });
    expect(switchImage.isError, switchImage.text).toBe(false);
    expect(switchImage.data.status).toBe("pending_approval");
    expect(node.store.getApp("public-plain")?.image).toBe("nginx:1.29.1");

    // Rolling back a now-public app to a previously private first-visitor-admin image also requires approval.
    await launch({
      slug: "rb-kuma",
      name: "RB Kuma",
      sourceType: "image",
      image: "louislam/uptime-kuma:2.5.13",
      internalPort: 3001,
      noDomain: true,
    });
    await launch({
      slug: "rb-kuma",
      name: "RB Kuma",
      sourceType: "image",
      image: "nginx:1.29.1",
      internalPort: 80,
      domain: "rb-kuma.example.com",
    });
    const rollback = await tool(node, pass.raw, "rollback_app", { slug: "rb-kuma" });
    expect(rollback.isError, rollback.text).toBe(false);
    expect(rollback.data.status).toBe("pending_approval");
    expect(node.store.getApp("rb-kuma")?.image).toBe("nginx:1.29.1");

    // Direct unapproved rollback fails cleanly WITHOUT setting the running app status to error.
    await expect(node.executor.rollbackApp("rb-kuma", "agent")).rejects.toThrow(/must start private|approve publishing/);
    expect(node.store.getApp("rb-kuma")?.status).toBe("running");

    // Approving the queued rollback succeeds once the owner explicitly approves it.
    const approvedRb = await node.call(
      "POST",
      `/api/approvals/${rollback.data.approvalId}/approve`,
      {},
    );
    expect(approvedRb.status, JSON.stringify(approvedRb.body)).toBe(200);
    expect(node.store.getApp("rb-kuma")?.image).toBe("louislam/uptime-kuma:2.5.13");
  });
});
