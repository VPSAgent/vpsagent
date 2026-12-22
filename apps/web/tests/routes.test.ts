import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  formatRoute,
  isServerPage,
  parseRoute,
  routeOnServer,
  type Route,
} from "../src/server/routes.ts";

describe("dashboard addresses", () => {
  it("keeps the original addresses working for the main server", () => {
    const main = (route: Omit<Route, "scope">) => ({ scope: "main", ...route });
    assert.deepEqual(parseRoute("#approvals"), main({ page: "approvals" }));
    assert.deepEqual(parseRoute("#/apps/"), main({ page: "apps" }));
    assert.deepEqual(parseRoute("#performance"), main({ page: "monitor" }));
    assert.deepEqual(parseRoute("#settings"), main({ page: "keys" }));
    assert.deepEqual(parseRoute("#new-app"), main({ page: "apps", newApp: true }));
    assert.deepEqual(
      parseRoute("#apps/shop/env"),
      main({ page: "apps", app: { slug: "shop", section: "env" } }),
    );
    assert.deepEqual(
      parseRoute("#/apps/shop/deployments"),
      main({ page: "apps", app: { slug: "shop", section: "deployments" } }),
    );
    assert.deepEqual(
      parseRoute("#keys/updates"),
      main({ page: "keys", settings: "updates" }),
    );
  });

  it("reads the server from the address", () => {
    assert.deepEqual(parseRoute("#servers/srv_london/apps/shop/env"), {
      scope: "srv_london",
      page: "apps",
      app: { slug: "shop", section: "env" },
    });
    assert.deepEqual(parseRoute("#servers/srv_london"), {
      scope: "srv_london",
      page: "overview",
    });
    assert.deepEqual(parseRoute("#servers/main/apps"), { scope: "main", page: "apps" });
    assert.deepEqual(parseRoute("#servers"), { scope: "all", page: "servers" });
  });

  it("never opens a page about the whole dashboard on another server", () => {
    assert.equal(parseRoute("#servers/srv_london/access")?.scope, "main");
    assert.equal(parseRoute("#servers/srv_london/keys/access")?.scope, "main");
    assert.equal(isServerPage("access"), false);
    assert.equal(isServerPage("apps"), true);
  });

  it("refuses broken or unsafe addresses", () => {
    for (const hash of [
      "",
      "#",
      "#nonsense",
      "#apps/Bad_Slug!/env",
      "#apps/shop/unknown",
      "#apps/shop/env/extra",
      "#servers/../apps",
      "#servers/a%2Fb/apps",
      "#servers/all/apps",
      "#servers/srv_london/nonsense",
      "#keys/unknown",
      "#claim=abc",
    ]) {
      assert.equal(parseRoute(hash), null, hash);
    }
  });

  it("writes addresses that read back the same", () => {
    const pages: Array<Omit<Route, "scope">> = [
      { page: "overview" },
      { page: "apps" },
      { page: "apps", newApp: true },
      { page: "apps", app: { slug: "shop", section: "logs" } },
      { page: "apps", app: { slug: "shop", section: "deployments", deploymentId: "dep_1" } },
      { page: "keys", settings: "backups" },
    ];
    for (const page of pages) {
      for (const scope of ["main", "srv_london"]) {
        const route = { scope, ...page };
        assert.deepEqual(parseRoute(formatRoute(route)), route);
      }
    }
    assert.equal(formatRoute({ scope: "main", page: "apps" }), "#apps");
    assert.equal(
      formatRoute({ scope: "srv_london", page: "apps" }),
      "#servers/srv_london/apps",
    );
  });

  it("drops the open app and form when switching server", () => {
    assert.deepEqual(
      routeOnServer(
        { scope: "main", page: "apps", app: { slug: "shop", section: "env" } },
        "srv_london",
      ),
      { scope: "srv_london", page: "apps" },
    );
    assert.deepEqual(routeOnServer({ scope: "all", page: "servers" }, "srv_london"), {
      scope: "srv_london",
      page: "overview",
    });
  });
});
