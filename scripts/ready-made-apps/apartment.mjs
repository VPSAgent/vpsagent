// Checks a running container against the Locked Apartment rules, using what Docker itself
// reports ("docker inspect" and "docker top"), not what the Compose file asked for.

const companionFolders = {
  postgres: { user: "70:70", target: "/var/lib/postgresql/data" },
  redis: { user: "999:999", target: "/data" },
};

/** What each container of an app must look like, by Compose service name. */
export function expectedContainers(template, slug, appDir) {
  const expected = {
    app: {
      image: template.source.image,
      user: template.runtimeOptions.runAsUser,
      mounts: { [template.runtimeOptions.dataMountTarget ?? "/app/data"]: `${appDir}/data` },
      memoryMb: template.memoryLimitMb,
      healthcheck: template.healthcheck,
    },
  };
  for (const { type } of template.companions) {
    const { user, target } = companionFolders[type];
    expected[type] = { user, mounts: { [target]: `${appDir}/data/${type}` } };
  }
  for (const rules of Object.values(expected)) rules.network = `vpsagent-${slug}_app_net`;
  return expected;
}

/**
 * Lists every broken rule in plain words; an empty list means the container is locked down.
 * The texts never contain a container's variables, because those hold secrets.
 */
export function apartmentProblems(info, expected) {
  const problems = [];
  const must = (ok, problem) => ok || problems.push(problem);
  const config = info.Config ?? {};
  const host = info.HostConfig ?? {};
  const none = (list) => !Array.isArray(list) || list.length === 0;

  must(/^[1-9]\d*:[1-9]\d*$/.test(config.User ?? ""), "does not run as a numeric non-root user");
  must(config.User === expected.user, `runs as "${config.User}" instead of "${expected.user}"`);
  if (expected.image) must(config.Image === expected.image, "does not run the pinned image");
  must(
    (host.CapDrop ?? []).some((cap) => cap.toUpperCase() === "ALL"),
    "keeps Linux capabilities (extra system rights)",
  );
  must(none(host.CapAdd), "has added Linux capabilities (extra system rights)");
  const security = (host.SecurityOpt ?? []).map((option) => option.toLowerCase());
  must(
    security.some((option) => /^no-new-privileges([:=]true)?$/.test(option)),
    "may gain new rights while running",
  );
  must(
    !security.some((option) => option.includes("unconfined") || option.includes("disable")),
    "switches off one of Docker's own protections",
  );
  must(host.Privileged === false, "is privileged");
  must(none(host.Devices), "can use a device of the server");
  must(none(host.GroupAdd), "belongs to extra groups");
  for (const [field, label] of [
    ["PidMode", "processes"],
    ["IpcMode", "shared memory"],
    ["UTSMode", "host name"],
    ["UsernsMode", "users"],
  ]) {
    must(!/^(host|container:)/.test(host[field] ?? ""), `shares the server's ${label}`);
  }
  must(
    host.NetworkMode === expected.network &&
      Object.keys(info.NetworkSettings?.Networks ?? {}).join() === expected.network,
    "is not on its own private network only",
  );
  const published = [
    ...Object.values(host.PortBindings ?? {}),
    ...Object.values(info.NetworkSettings?.Ports ?? {}),
  ].some((bindings) => !none(bindings));
  must(!published && host.PublishAllPorts !== true, "opens a port on the server");
  must(host.PidsLimit > 0, "has no limit on the number of processes");
  must(host.Memory > 0, "has no memory limit");
  if (expected.memoryMb) {
    must(host.Memory === expected.memoryMb * 1024 * 1024, "has another memory limit than planned");
  }
  must(host.NanoCpus > 0, "has no CPU limit");

  if (expected.healthcheck) {
    must(
      config.Healthcheck?.Interval === expected.healthcheck.intervalSeconds * 1e9 &&
        (config.Healthcheck.Test ?? []).join() === expected.healthcheck.test.join(),
      "does not use the planned health check",
    );
  }

  // A folder Docker made up by itself (type "volume") would hold data that no recovery point
  // contains, so only the planned folders are allowed.
  const mounts = info.Mounts ?? [];
  for (const mount of mounts) {
    must(
      mount.Type === "bind" && expected.mounts[mount.Destination] === mount.Source,
      `has an unplanned folder: ${mount.Type} ${mount.Destination}`,
    );
    must(!/docker\.sock/.test(`${mount.Source} ${mount.Destination}`), "can reach Docker itself");
  }
  for (const target of Object.keys(expected.mounts)) {
    must(
      mounts.some((mount) => mount.Destination === target && mount.RW === true),
      `misses its kept folder ${target}`,
    );
  }
  return problems;
}

/** `docker top <container> -eo pid,uid,comm`: no process may belong to root. */
export function rootProcesses(topOutput) {
  const rows = topOutput
    .trim()
    .split("\n")
    .slice(1)
    .map((line) => line.trim().split(/\s+/));
  if (rows.length === 0) throw new Error("Docker listed no processes.");
  return rows.filter(([, uid]) => !/^[1-9]\d*$/.test(uid ?? "")).map(([, , name]) => name ?? "?");
}
