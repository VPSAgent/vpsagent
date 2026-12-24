// Starts ready-made apps for real and checks what the unit tests cannot: that each one runs
// inside the unchanged Locked Apartment, answers, and keeps its data and secrets.
//
//   pnpm build && sudo env "PATH=$PATH" node scripts/ready-made-apps/check.mjs [app ...]
//
// It uses VPSAgent's own deploy code and Runtime Bridge with Docker. Only the web address
// part (Caddy) is left out. Everything it creates has a random name of its own and is removed
// at the end, except the downloaded images. It never prints a password.
import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { apartmentProblems, expectedContainers, rootProcesses } from "./apartment.mjs";
import { PROOFS } from "./proofs.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
/** What still has to be removed when somebody stops the check half-way. */
const unfinished = new Set();
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs Docker without ever putting its output into an error message. */
export function dockerCli(dockerBin) {
  return (args, { check = true, timeout = 60_000 } = {}) =>
    new Promise((resolve, reject) => {
      execFile(
        dockerBin,
        args,
        { timeout, maxBuffer: 32 * 1024 * 1024 },
        (error, stdout, stderr) => {
          if (error && check) {
            reject(new Error(`"docker ${args[0]}" did not work (exit code ${error.code}).`));
          } else resolve({ stdout, stderr });
        },
      );
    });
}

/** Starts the real Runtime Bridge on a private socket inside `root`. */
export async function startBridge({ root, dockerBin = "docker" }) {
  const socketPath = path.join(root, "runtime.sock");
  const runtimeToken = crypto.randomBytes(24).toString("hex");
  const folders = ["apps", "caddy/apps.d", "caddy/core.d"].map((name) => path.join(root, name));
  for (const folder of folders) fs.mkdirSync(folder, { recursive: true });
  const child = spawn(
    "python3",
    [
      "-u",
      path.join(REPO_ROOT, "bootstrap/runtime-bridge.py"),
      ...["--socket", socketPath, "--apps-root", folders[0]],
      ...["--caddy-apps-dir", folders[1], "--caddy-core-dir", folders[2]],
      ...["--caddy-container", "vpsagent-check-without-caddy", "--vpsagent-root", root],
      ...["--docker-bin", dockerBin],
    ],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, VPSAGENT_RUNTIME_TOKEN: runtimeToken },
    },
  );
  // It writes a line for every request; only its last words matter, when it does not start.
  let messages = "";
  child.stderr.on("data", (data) => {
    messages = `${messages}${data}`.slice(-2_000);
  });
  await new Promise((resolve, reject) => {
    const stopped = (what) => reject(new Error(`The Runtime Bridge ${what}. ${messages}`));
    const timer = setTimeout(() => stopped("did not start in time"), 20_000);
    child.stdout.on("data", (data) => {
      if (!String(data).includes("LISTENING")) return;
      clearTimeout(timer);
      resolve();
    });
    child.once("error", reject);
    child.once("exit", (code) => stopped(`stopped with exit code ${code}`));
  });
  return {
    socketPath,
    runtimeToken,
    appsRoot: folders[0],
    close: async () => {
      if (child.exitCode !== null) return;
      const ended = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
      await ended;
      clearTimeout(timer);
    },
  };
}

/** One request straight to a container, over a fresh connection: it may just have restarted. */
export function requestTo(host, port) {
  return (pathAndQuery, { method = "GET", headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const request = http.request(
        {
          host,
          port,
          path: pathAndQuery,
          method,
          agent: false,
          timeout: 45_000,
          headers: {
            ...headers,
            ...(body === undefined ? {} : { "content-length": Buffer.byteLength(body) }),
          },
        },
        (response) => {
          let text = "";
          response.setEncoding("utf8");
          response.on("data", (part) => {
            text += part;
            if (text.length > 4_000_000) request.destroy(new Error("The answer is too long."));
          });
          response.on("error", reject);
          response.on("end", () =>
            resolve({
              status: response.statusCode ?? 0,
              headers: {
                ...response.headers,
                "set-cookie": (response.headers["set-cookie"] ?? []).join(", "),
              },
              text,
            }),
          );
        },
      );
      request.on("timeout", () => request.destroy(new Error("The app took too long to answer.")));
      request.on("error", reject);
      request.end(body);
    });
}

/**
 * Takes one app through its whole life: install, restart, a fresh container, a new address,
 * the same version once more, and removal. Throws at the first thing that is not right.
 *
 * `vps` holds the pieces under test: { store, bridge, AppExecutor, keepInstalledTemplateValues,
 * scrubSecretValuesFromText, appsRoot }.
 */
export async function checkReadyMadeApp({ template, vps, docker, log, sleep = defaultSleep }) {
  const { store, appsRoot } = vps;
  const slug = `check-${template.id}-${crypto.randomBytes(3).toString("hex")}`;
  const project = `vpsagent-${slug}`;
  const ofProject = ["--filter", `label=com.docker.compose.project=${project}`];
  const owner = { password: `Kept-${crypto.randomBytes(12).toString("hex")}-9`, secrets: {} };
  const proof = PROOFS[template.id];
  if (!proof) throw new Error(`There is no data check for "${template.id}" yet.`);

  let domain = `${slug}.example.com`;
  let keptSecrets = {};
  const env = () => store.getAppEnvMapForRuntime(slug);
  const secretEnv = () =>
    Object.fromEntries(
      store
        .listAppEnvVars(slug)
        .filter((entry) => entry.isSecret)
        .map(({ key }) => [key, env()[key]]),
    );
  const hideSecrets = (text) =>
    vps.scrubSecretValuesFromText(text, [
      ...Object.values(secretEnv()),
      ...Object.values(keptSecrets),
      owner.password,
    ]);

  const containerIds = async () =>
    (await docker(["ps", "-aq", ...ofProject])).stdout.split("\n").filter(Boolean);
  const showLogs = async () => {
    for (const id of await containerIds()) {
      const { stdout, stderr } = await docker(["logs", "--tail", "80", id], { check: false });
      log(hideSecrets(`--- last messages of container ${id}\n${stdout}${stderr}`));
    }
  };

  // Caddy is not part of this check. A failed first install removes the containers at once,
  // so their messages are shown just before that.
  let expectRemoval = false;
  const bridge = new Proxy(vps.bridge, {
    get(target, name) {
      if (name === "routeCaddy") {
        return async (route) => ({ ok: true, ...route, routed: route.domain !== null });
      }
      if (name === "removeWorkload" && !expectRemoval) {
        return async (...args) => {
          await showLogs();
          return target.removeWorkload(...args);
        };
      }
      const value = target[name];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const executor = new vps.AppExecutor({ store, bridge, appsRoot });

  const inspectAll = async () => {
    const ids = await containerIds();
    if (ids.length === 0) throw new Error("No container is running.");
    return JSON.parse((await docker(["inspect", ...ids])).stdout);
  };
  const serviceOf = (info) => info.Config?.Labels?.["com.docker.compose.service"];
  const appContainer = async () => {
    const info = (await inspectAll()).find((container) => serviceOf(container) === "app");
    if (!info) throw new Error("The app's container is missing.");
    return info;
  };

  /** A database may need a moment longer than the app after a restart, so this asks again. */
  const waitUntilReady = async () => {
    const deadline = Date.now() + 180_000;
    for (;;) {
      const answer = await bridge.waitForReadiness(slug, {
        internalPort: template.internalPort,
        probeHttp: template.probeHttp,
        probePath: template.probePath,
        timeoutSeconds: 60,
      });
      if (answer.ready) return;
      if (Date.now() > deadline) {
        throw new Error(`The app does not answer any more: ${hideSecrets(answer.reason ?? "")}`);
      }
      await sleep(2_000);
    }
  };

  const request = async (...args) => {
    const info = await appContainer();
    const address = info.NetworkSettings.Networks[`${project}_app_net`]?.IPAddress;
    if (!address) throw new Error("The app's container has no network address.");
    return requestTo(address, template.internalPort)(...args);
  };

  const checkApartment = async () => {
    const expected = expectedContainers(template, slug, path.join(appsRoot, slug));
    const containers = await inspectAll();
    const found = containers.map(serviceOf).sort().join(", ");
    if (found !== Object.keys(expected).sort().join(", ")) {
      throw new Error(`Other containers than planned are running: ${found}.`);
    }
    for (const info of containers) {
      const service = serviceOf(info);
      const problems = apartmentProblems(info, expected[service]);
      const { stdout } = await docker(["top", info.Id, "-eo", "pid,uid,comm"]);
      const root = rootProcesses(stdout);
      if (root.length > 0) problems.push(`runs programs as root: ${root.join(", ")}`);
      if (problems.length > 0) {
        throw new Error(`The "${service}" container breaks the rules: ${problems.join("; ")}.`);
      }
    }
  };

  /** The app must run with exactly the settings and secrets VPSAgent keeps for it. */
  const checkSettings = async () => {
    const saved = env();
    const running = Object.fromEntries(
      (await appContainer()).Config.Env.map((entry) => {
        const split = entry.indexOf("=");
        return [entry.slice(0, split), entry.slice(split + 1)];
      }),
    );
    for (const [key, value] of Object.entries(keptSecrets)) {
      if (saved[key] !== value) throw new Error(`The secret ${key} was changed.`);
    }
    const wanted = {
      ...template.fixedEnv,
      ...(template.addressEnv ? { [template.addressEnv]: `https://${domain}` } : {}),
    };
    for (const [key, value] of Object.entries(wanted)) {
      if (saved[key] !== value) throw new Error(`The setting ${key} is not as planned.`);
    }
    const mustArrive = [
      ...Object.keys(wanted),
      ...template.secrets.map((secret) => secret.key),
      ...template.companions.map((companion) => companion.envKey),
    ];
    for (const key of mustArrive) {
      if (!saved[key] || running[key] !== saved[key]) {
        throw new Error(`The app does not run with the saved ${key}.`);
      }
    }
  };

  const step = async (title, run) => {
    const start = Date.now();
    try {
      await run();
    } catch (error) {
      const reason = hideSecrets(error instanceof Error ? error.message : String(error));
      throw new Error(`${template.name}, step "${title}": ${reason}`);
    }
    log(`  ok  ${title} (${((Date.now() - start) / 1000).toFixed(1)} s)`);
  };

  const cleanUp = async () => {
    const ids = await containerIds();
    if (ids.length > 0) await docker(["rm", "-f", ...ids], { check: false });
    await docker(["network", "rm", `${project}_app_net`], { check: false });
    fs.rmSync(path.join(appsRoot, slug), { recursive: true, force: true });
  };

  const deploy = (chosenDomain) =>
    executor.deployApp(
      vps.keepInstalledTemplateValues(store, {
        template: template.id,
        slug,
        domain: chosenDomain,
        ...(chosenDomain === null ? { noDomain: true } : {}),
      }),
      "user",
    );
  const everythingIsStillThere = async () => {
    await waitUntilReady();
    if (store.getApp(slug)?.domain !== domain) throw new Error("The app has another address.");
    await checkApartment();
    await checkSettings();
    await proof.check(request, owner);
  };

  log(`${template.name} ${template.source.version}`);
  unfinished.add(cleanUp);
  try {
    await step("install and first answer", async () => {
      if (template.firstVisitorAdmin) {
        await deploy(null);
        await executor.setAppDomain(slug, { domain }, "user");
      } else {
        await deploy(domain);
      }
    });
    keptSecrets = secretEnv();
    owner.secrets = Object.fromEntries(
      template.secrets.map(({ key }) => [key, keptSecrets[key]]),
    );
    await step("apartment rules", checkApartment);
    await step("settings and secrets arrive", checkSettings);
    await step("save something in the app", () => proof.save(request, owner, { sleep }));
    await step("the saved data can be read", () => proof.check(request, owner));
    await step("restart", async () => {
      await executor.lifecycleApp(slug, "restart", "user");
      await everythingIsStillThere();
    });
    await step("throw the containers away and start again", async () => {
      await executor.lifecycleApp(slug, "stop", "user");
      const before = await containerIds();
      await docker(["rm", "-f", ...before]);
      await executor.lifecycleApp(slug, "start", "user");
      const after = await containerIds();
      if (after.some((id) => before.includes(id))) throw new Error("No new container started.");
      await everythingIsStillThere();
    });
    await step("move to another address", async () => {
      domain = `moved-${domain}`;
      await executor.setAppDomain(slug, { domain }, "user");
      await everythingIsStillThere();
      await proof.checkAddress?.(request, `https://${domain}`);
    });
    await step("deploy it once more, as an update does", async () => {
      await deploy(undefined);
      await everythingIsStillThere();
    });
    await step("remove the app", async () => {
      expectRemoval = true;
      await executor.deleteApp(slug, true, "user");
      if ((await containerIds()).length > 0) throw new Error("A container was left behind.");
      if (fs.existsSync(path.join(appsRoot, slug))) throw new Error("Its folder was left behind.");
    });
  } catch (error) {
    await showLogs().catch(() => {});
    throw error;
  } finally {
    await cleanUp().catch(() => log(`Please remove what is left of "${project}" by hand.`));
    unfinished.delete(cleanUp);
  }
}

/** The apps named on the command line, or the whole shelf. */
export function chooseApps(shelf, names) {
  const unknown = names.filter((name) => !shelf.some((app) => app.id === name));
  if (unknown.length > 0) {
    throw new Error(
      `Unknown app: ${unknown.join(", ")}. Choose from: ${shelf.map((app) => app.id).join(", ")}.`,
    );
  }
  return names.length === 0 ? [...shelf] : shelf.filter((app) => names.includes(app.id));
}

async function main() {
  const load = (file) => import(pathToFileURL(path.join(REPO_ROOT, file)).href);
  let shared;
  let executorModule;
  let templateApps;
  try {
    [shared, executorModule, templateApps] = await Promise.all([
      load("packages/shared/dist/index.js"),
      load("apps/api/dist/executor.js"),
      load("apps/api/dist/template-apps.js"),
    ]);
  } catch {
    throw new Error('Run "pnpm install" and "pnpm build" first.');
  }
  const apps = chooseApps(shared.READY_MADE_APPS, process.argv.slice(2));
  if (process.getuid?.() !== 0) {
    throw new Error(
      "Run this as root (sudo): each app's folder has to belong to that app's own non-root user.",
    );
  }
  const docker = dockerCli("docker");
  await docker(["compose", "version"]).catch(() => {
    throw new Error("Docker with Compose is needed, and does not work here.");
  });

  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-apps-")));
  let bridgeProcess;
  let store;
  const failed = [];
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, async () => {
      console.error("Stopping, and removing what was started...");
      await Promise.allSettled([...unfinished].map((cleanUp) => cleanUp()));
      fs.rmSync(root, { recursive: true, force: true });
      process.exit(130);
    });
  }
  try {
    bridgeProcess = await startBridge({ root });
    store = new shared.RegistryStore(path.join(root, "registry.db"), {
      encryptionSecret: crypto.randomBytes(32).toString("hex"),
    });
    const vps = {
      store,
      bridge: new shared.HttpRuntimeBridgeClient({
        socketPath: bridgeProcess.socketPath,
        runtimeToken: bridgeProcess.runtimeToken,
      }),
      appsRoot: bridgeProcess.appsRoot,
      AppExecutor: executorModule.AppExecutor,
      keepInstalledTemplateValues: templateApps.keepInstalledTemplateValues,
      scrubSecretValuesFromText: shared.scrubSecretValuesFromText,
    };
    for (const template of apps) {
      try {
        await checkReadyMadeApp({ template, vps, docker, log: console.log });
      } catch (error) {
        failed.push(template.name);
        console.error(`FAILED  ${error.message}`);
      }
    }
  } finally {
    store?.close();
    await bridgeProcess?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
  if (failed.length > 0) throw new Error(`Not everything works: ${failed.join(", ")}.`);
  console.log(`All good: ${apps.map((app) => app.name).join(", ")}.`);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
