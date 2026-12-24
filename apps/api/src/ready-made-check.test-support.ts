import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { AppTemplateDefinition } from "@vpsagent/shared";
import { makeRunnable } from "./runnable.test-support.js";

/** Ways the stand-in Docker or app can misbehave, to see that the check notices. */
export interface Faults {
  extraCapability?: boolean;
  hiddenFolder?: boolean;
  rootProcess?: boolean;
  /** The app writes next to its kept folder, so a new container starts empty. */
  forgetsWithContainer?: boolean;
  /** From the first restart on, the container runs with another value for this setting. */
  otherValueFor?: string;
  crash?: boolean;
}

interface Container {
  id: string;
  service: string;
  project: string;
  env: Record<string, string>;
  data: string;
}

/**
 * A stand-in for the `docker` program. It answers `inspect` from the Compose file the real
 * Runtime Bridge hands over, so the apartment check sees what Docker would be asked to do.
 */
const FAKE_DOCKER = String.raw`
const fs = require("node:fs");
const [stateFile, ...args] = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
const save = () => {
  fs.writeFileSync(stateFile + ".new", JSON.stringify(state));
  fs.renameSync(stateFile + ".new", stateFile);
};
const { containers, faults } = state;
const say = (text) => process.stdout.write(text + "\n");
const find = (key) => containers.find((c) => c.id === key || c.name === key);
const label = args.find((arg) => arg.startsWith("label=com.docker.compose.project="));
const inProject = (name) => containers.filter((c) => c.project === name);
state.calls.push(args.filter((arg) => !arg.includes("/")).join(" "));
const verb = args[0];

if (verb === "compose" && args.includes("version")) say("v2");
else if (verb === "compose") {
  const project = args[args.indexOf("-p") + 1];
  const doc = JSON.parse(fs.readFileSync(args[args.indexOf("-f") + 1], "utf8"));
  if (args.includes("up")) {
    for (const [service, config] of Object.entries(doc.services)) {
      const old = inProject(project).find((c) => c.service === service);
      if (old && JSON.stringify(old.config) === JSON.stringify(config)) {
        old.running = true;
        continue;
      }
      if (old) containers.splice(containers.indexOf(old), 1);
      const env = Object.fromEntries(
        Object.entries(config.environment ?? {}).map(([k, v]) => [k, v.replaceAll("$$", "$")]),
      );
      containers.push({
        id: "c" + ++state.count,
        name: config.container_name,
        service,
        project,
        config,
        env,
        data: config.volumes[0].split(":")[0],
        running: !faults.crash,
      });
    }
    save();
  } else if (args.includes("stop") || args.includes("restart")) {
    for (const c of inProject(project)) {
      c.running = args.includes("restart");
      if (c.running && c.env[faults.otherValueFor]) c.env[faults.otherValueFor] = "something-else";
    }
    save();
  } else if (args.includes("down")) {
    state.containers = containers.filter((c) => c.project !== project);
    save();
  } else if (args.includes("ps")) {
    for (const c of inProject(project)) {
      say(JSON.stringify({ Name: c.name, State: c.running ? "running" : "exited", ExitCode: 0 }));
    }
  }
} else if (verb === "ps") {
  for (const c of label ? inProject(label.split("=")[2]) : []) say(c.id);
} else if (verb === "rm") {
  state.containers = containers.filter((c) => !args.includes(c.id));
  save();
} else if (verb === "logs") {
  const c = find(args.at(-1));
  say("Starting with " + Object.entries(c.env).map((pair) => pair.join("=")).join(" "));
} else if (verb === "top") {
  say("PID UID COMMAND");
  say("10 " + (faults.rootProcess ? "0" : find(args[1]).config.user.split(":")[0]) + " server");
} else if (verb === "inspect") {
  const found = args.slice(1).map(find).filter(Boolean);
  if (found.length === 0) process.exit(1);
  say(
    JSON.stringify(
      found.map(({ id, name, service, project, config, env, running }) => ({
        Id: id,
        Name: "/" + name,
        State: {
          Status: running ? "running" : "exited",
          Running: running,
          ExitCode: running ? 0 : 1,
          ...(config.healthcheck ? { Health: { Status: "healthy" } } : {}),
        },
        Config: {
          Image: config.image,
          User: config.user,
          Env: Object.entries(env).map((pair) => pair.join("=")),
          Labels: { "com.docker.compose.service": service },
          ...(config.healthcheck
            ? {
                Healthcheck: {
                  Test: config.healthcheck.test,
                  Interval: parseInt(config.healthcheck.interval, 10) * 1e9,
                },
              }
            : {}),
        },
        HostConfig: {
          CapDrop: config.cap_drop,
          CapAdd: faults.extraCapability ? ["NET_RAW"] : null,
          SecurityOpt: config.security_opt,
          Privileged: false,
          Devices: null,
          GroupAdd: null,
          PidMode: "",
          IpcMode: "private",
          UTSMode: "",
          UsernsMode: "",
          NetworkMode: project + "_app_net",
          PortBindings: {},
          PublishAllPorts: false,
          PidsLimit: config.pids_limit,
          Memory: parseInt(config.mem_limit, 10) * 1024 * 1024,
          NanoCpus: Number(config.cpus) * 1e9,
        },
        Mounts: [
          ...config.volumes.map((entry) => {
            const [Source, Destination, mode] = entry.split(":");
            return { Type: "bind", Source, Destination, RW: mode === "rw" };
          }),
          ...(faults.hiddenFolder
            ? [{ Type: "volume", Source: "/var/lib/docker/x", Destination: "/config", RW: true }]
            : []),
        ],
        NetworkSettings: {
          Ports: { "8080/tcp": null },
          Networks: { [project + "_app_net"]: { IPAddress: state.address } },
        },
      })),
    ),
  );
}
if (verb !== "inspect" && verb !== "ps") save();
`;

const json = (body: unknown, status = 200) => ({ status, text: JSON.stringify(body) });
type Answer = { status: number; text?: string; cookie?: string };
type Data = Record<string, string>;
type FakeApp = (
  call: { method: string; url: URL; body: string; headers: http.IncomingHttpHeaders },
  data: Data,
  env: Record<string, string>,
) => Answer;

/** What the makers' own servers answer, as far as the data checks use it. */
const FAKE_APPS: Record<string, () => FakeApp> = {
  "uptime-kuma": () => {
    const queues = new Map<string, string[]>();
    return ({ method, url, body }, data) => {
      if (!url.pathname.startsWith("/socket.io/")) return { status: 200, text: "<html>" };
      const sid = url.searchParams.get("sid");
      if (!sid) {
        const next = String(queues.size + 1);
        queues.set(next, []);
        return { status: 200, text: `0${JSON.stringify({ sid: next, upgrades: [] })}` };
      }
      const queue = queues.get(sid)!;
      if (method === "GET") {
        return { status: 200, text: queue.splice(0).join("\u001e") || "2" };
      }
      if (body === "40") queue.push('40{"sid":"x"}', '42["info",{}]');
      if (body.startsWith("421")) {
        const [event, first, second] = JSON.parse(body.slice(3));
        const ok =
          event === "setup"
            ? !data.password
            : first.username === data.user && first.password === data.password;
        if (event === "setup" && ok) Object.assign(data, { user: first, password: second });
        queue.push(`431${JSON.stringify([{ ok }])}`);
      }
      return { status: 200, text: "ok" };
    };
  },
  vaultwarden: () => ({ method, url, body, headers }, data, env) => {
    if (url.pathname === "/alive") return json("now");
    if (url.pathname === "/api/config") {
      return json({
        settings: { disableUserRegistration: false },
        environment: { vault: env.DOMAIN },
      });
    }
    if (url.pathname === "/identity/accounts/register/send-verification-email" && method === "POST") {
      const email = JSON.parse(body).email;
      const allowed = env.SIGNUPS_ALLOWED !== "false" || email === data.email;
      return allowed ? json("verify-token", 200) : json({ message: "Registration not allowed" }, 400);
    }
    if (url.pathname === "/admin" && method === "POST") {
      const ok = new URLSearchParams(body).get("token") === env.ADMIN_TOKEN;
      return ok ? { status: 200, cookie: "VW_ADMIN=yes; HttpOnly" } : { status: 401 };
    }
    if (headers.cookie !== "VW_ADMIN=yes") return { status: 401 };
    if (url.pathname === "/admin/invite") {
      data.email = JSON.parse(body).email;
      return json({});
    }
    return json(data.email ? [{ email: data.email }] : []);
  },
  miniflux: () => ({ method, url, body, headers }, data, env) => {
    if (url.pathname === "/healthcheck") return { status: 200, text: "OK" };
    const wanted = Buffer.from(`admin:${env.ADMIN_PASSWORD}`).toString("base64");
    if (headers.authorization !== `Basic ${wanted}` || !env.DATABASE_URL) return { status: 401 };
    if (method === "POST") data.title = JSON.parse(body).title;
    return method === "POST"
      ? json({ id: 2 }, 201)
      : json([{ title: "All" }, ...(data.title ? [{ title: data.title }] : [])]);
  },
  "actual-budget": () => ({ url, body }, data) => {
    if (url.pathname === "/health") return json({ status: "UP" });
    if (url.pathname === "/account/needs-bootstrap") {
      return json({ data: { bootstrapped: Boolean(data.password) } });
    }
    const { password } = JSON.parse(body);
    if (url.pathname === "/account/bootstrap") data.password = password;
    return data.password === password ? json({ data: { token: "t" } }) : json({}, 400);
  },
  trilium: () => ({ url, body }, data) => {
    if (url.pathname === "/api/setup/status") {
      return json({ isInitialized: Boolean(data.ready) });
    }
    if (url.pathname === "/api/setup/new-document") {
      data.ready = "yes";
      return { status: 204 };
    }
    if (url.pathname === "/set-password") {
      data.password = new URLSearchParams(body).get("password1") ?? "";
      return { status: 302 };
    }
    if (url.pathname === "/api/login/token") {
      return JSON.parse(body).password === data.password
        ? json({ token: "t" }, 200)
        : json({}, 401);
    }
    return json({ status: "ok" });
  },
};

/** One stand-in Docker program with one app behind it, on an address of its own. */
export async function startFakeDocker(
  dir: string,
  template: AppTemplateDefinition,
  faults: Faults = {},
) {
  const stateFile = path.join(dir, "docker-state.json");
  const dockerBin = path.join(dir, "fake-docker");
  const program = path.join(dir, "fake-docker.cjs");
  fs.writeFileSync(program, FAKE_DOCKER);
  fs.writeFileSync(dockerBin, `#!/bin/sh\nexec "${process.execPath}" "${program}" "${stateFile}" "$@"\n`);
  makeRunnable(dockerBin);

  const read = () =>
    JSON.parse(fs.readFileSync(stateFile, "utf8")) as {
      containers: Array<Container & { running: boolean }>;
      calls: string[];
    };
  const kept = new Map<string, Data>();
  const app = FAKE_APPS[template.id]!();
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (part) => (body += part));
    req.on("end", () => {
      const container = read().containers.find((c) => c.service === "app" && c.running);
      if (!container) return void req.socket.destroy();
      const place = faults.forgetsWithContainer ? container.id : container.data;
      const data = kept.get(place) ?? {};
      kept.set(place, data);
      const answer = app(
        {
          method: req.method ?? "GET",
          url: new URL(req.url ?? "/", "http://app"),
          body,
          headers: req.headers,
        },
        data,
        container.env,
      );
      res.writeHead(answer.status, answer.cookie ? { "set-cookie": answer.cookie } : {});
      res.end(answer.text ?? "");
    });
  });
  // Every test gets its own loopback address, so equal app ports never collide.
  const part = () => 2 + Math.floor(Math.random() * 250);
  const address = `127.${part()}.${part()}.${part()}`;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(template.internalPort, address, resolve);
  });
  fs.writeFileSync(
    stateFile,
    JSON.stringify({ address, containers: [], calls: [], count: 0, faults }),
  );
  return {
    dockerBin,
    read,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
