import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  formatRoute,
  isServerPage,
  parseRoute,
  settleRoute,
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

  it("has pages for all servers together", () => {
    assert.deepEqual(parseRoute("#all"), { scope: "all", page: "overview" });
    assert.deepEqual(parseRoute("#all/new-app"), { scope: "all", page: "apps", newApp: true });
    assert.deepEqual(parseRoute("#all/keys/alerts"), {
      scope: "all",
      page: "keys",
      settings: "alerts",
    });
    // One app always belongs to one server, and use is measured per server.
    assert.deepEqual(parseRoute("#all/apps/shop/env"), { scope: "all", page: "apps" });
    assert.deepEqual(parseRoute("#all/monitor"), { scope: "all", page: "overview" });
    assert.deepEqual(parseRoute("#all/activity"), { scope: "all", page: "overview" });
    for (const hash of ["#add-server", "#join-main-server", "#all/apps", "#all/new-app"]) {
      assert.equal(formatRoute(parseRoute(hash)!), hash);
    }
  });

  it("continues adding a server from its address, but never keeps a secret there", () => {
    const hash = `#add-server/inv_${"0a".repeat(10)}`;
    assert.equal(parseRoute(hash)?.joinRequest, hash.split("/")[1]);
    assert.equal(formatRoute(settleRoute(parseRoute(hash)!, true)), hash);
    assert.equal(formatRoute(settleRoute(parseRoute(hash)!, false)), hash);
    for (const other of ["vpsjoin_abc", "inv_short", `inv_${"0a".repeat(10)}/x`]) {
      assert.equal(formatRoute(parseRoute(`#add-server/${other}`)!), "#add-server");
    }
  });

  it("opens every link used in alerts and AI messages", () => {
    const open = (hash: string) => formatRoute(settleRoute(parseRoute(hash)!, true));
    assert.equal(open("#approvals"), "#all/approvals");
    assert.equal(open("#servers"), "#servers");
    for (const path of [
      "overview",
      "apps",
      "keys/github",
      "apps/shop/env",
      "apps/shop/pairing",
      "apps/shop/deployments",
      "apps/shop/security",
    ]) {
      assert.equal(open(`#servers/srv_paris/${path}`), `#servers/srv_paris/${path}`);
    }
    assert.equal(
      open("#servers/srv_paris/settings/backups"),
      "#servers/srv_paris/keys/backups",
    );
    // GitHub of the main server is shared, so it lives with the shared settings.
    assert.equal(open("#keys/github"), "#all/keys/github");
  });

  it("moves shared pages to where they live", () => {
    const approvals: Route = { scope: "srv_london", page: "approvals" };
    assert.deepEqual(settleRoute(approvals, true), { scope: "all", page: "approvals" });
    const account: Route = { scope: "srv_london", page: "keys", settings: "account" };
    assert.equal(settleRoute(account, true).scope, "all");
    const network: Route = { scope: "all", page: "keys", settings: "network" };
    assert.equal(settleRoute(network, true).scope, "main");
    // With one server there is no "all".
    assert.deepEqual(settleRoute({ scope: "all", page: "apps" }, false), {
      scope: "main",
      page: "apps",
    });
    assert.equal(settleRoute({ scope: "all", page: "servers" }, false).scope, "all");
  });

  it("parses and formats docs routes for guides and sections", () => {
    assert.deepEqual(parseRoute("#docs"), { scope: "all", page: "docs" });
    assert.deepEqual(parseRoute("#docs/dashboard-guide"), {
      scope: "all",
      page: "docs",
      doc: { guide: "dashboard-guide" },
    });
    assert.deepEqual(parseRoute("#docs/dashboard-guide/two-step-login-2fa"), {
      scope: "all",
      page: "docs",
      doc: { guide: "dashboard-guide", section: "two-step-login-2fa" },
    });
    assert.equal(parseRoute("#servers/srv_london/docs")?.scope, "all");
    assert.equal(isServerPage("docs"), false);
    assert.equal(parseRoute("#docs/unknown-guide"), null);
    assert.equal(parseRoute("#docs/dashboard-guide/bad/extra"), null);
    for (const hash of [
      "#docs",
      "#docs/getting-started",
      "#docs/dashboard-guide/temporary-previews",
    ]) {
      assert.equal(formatRoute(parseRoute(hash)!), hash);
    }
  });
});
