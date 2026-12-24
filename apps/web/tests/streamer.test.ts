import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { createDisguise, type Disguise } from "../src/streamer/disguise.ts";
import { hideProps } from "../src/streamer/hide-props.ts";
import { collectOwnWording } from "../src/streamer/own-wording.ts";

const wording = collectOwnWording(fileURLToPath(new URL("../src", import.meta.url)));
const make = (seed = "one", data: unknown = null): Disguise => {
  const disguise = createDisguise(wording, seed);
  disguise.learn(data);
  return disguise;
};

describe("streamer mode: text", () => {
  it("keeps the dashboard's own wording, also with numbers", () => {
    const { text } = make();
    for (const own of [
      "Update available",
      "Connect your T3 Code app",
      "15 minutes (default)",
      "New password (8 characters or more)",
      "Turn on 2FA",
      "https://github.com/settings/personal-access-tokens/new",
    ]) {
      assert.equal(text(own), own);
    }
  });

  it("hides every word and number it does not know", () => {
    const { text } = make();
    assert.equal(text("Zorgblatt restarted 14 times"), "•••• restarted •• times");
    assert.equal(text("3.4 GB of 15.6 GB"), "•• GB of •• GB");
    assert.equal(text("2d 7h"), "••d ••h");
    assert.equal(text("a1b2c3d"), "••••");
  });

  it("gives names one stand-in everywhere, written like the original", () => {
    const { text } = make("one", {
      apps: [{ slug: "zorg-shop", name: "Zorg Shop" }],
      envExampleKeys: ["ZORG_SHOP"],
    });
    const slug = text("zorg-shop");
    assert.match(slug, /^[a-z]+-[a-z]+$/);
    const title = slug.split("-").map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ");
    assert.equal(text("Zorg Shop"), title);
    assert.equal(text("Delete “Zorg Shop”?"), `Delete “${title}”?`);
    assert.equal(text("ZORG_SHOP"), slug.toUpperCase().replace("-", "_"));
  });

  it("uses other stand-ins after switching it on again", () => {
    const names = Array.from({ length: 5 }, (_, i) => ({ slug: `zorg${i}` }));
    const read = (seed: string) => names.map(({ slug }) => make(seed, names).text(slug)).join();
    assert.equal(read("one"), read("one"));
    assert.notEqual(read("one"), read("two"));
  });

  it("never gives two names the same stand-in", () => {
    const names = Array.from({ length: 1500 }, (_, i) => ({ name: `zorg-${i}` }));
    const { text } = make("one", names);
    assert.equal(new Set(names.map(({ name }) => text(name))).size, names.length);
  });

  it("replaces addresses with ones that belong to nobody", () => {
    const { text } = make();
    assert.match(text("https://shop.zorgblatt.com"), /^https:\/\/[a-z-]+\.[a-z-]+\.example$/);
    assert.match(text("box.tail12ab.ts.net"), /^[a-z-]+\.[a-z-]+\.[a-z-]+\.example$/);
    assert.match(text("jane.doe@zorgblatt.com"), /^[a-z-]+@[a-z-]+\.example$/);
    assert.match(text("81.12.33.9"), /^203\.0\.113\.\d+$/);
    assert.match(text("2a01:4f8:c17:b8f::2"), /^2001:db8::[0-9a-f]+$/);
    assert.equal(text("81.12.33.9"), text("81.12.33.9"));
    assert.equal(text("zorg.json"), "••••.json");
  });

  it("does not change its own result", () => {
    const { text } = make("one", { slug: "zorg-shop", name: "Zorg Shop" });
    for (const real of ["Zorg Shop", "zorg-shop on 81.12.33.9", "me@zorg.io", "a.zorg.io:8443", "5 GB"]) {
      assert.equal(text(text(real)), text(real));
    }
  });

  it("does not rename pages after an app with an ordinary name", () => {
    const { text } = make("one", [{ slug: "monitor" }, { slug: "app" }]);
    assert.equal(text("Monitor"), "Monitor");
    assert.notEqual(text("monitor"), "monitor");
    assert.equal(text("Restart app"), "Restart app");
  });

  it("hides keys completely", () => {
    const { text, dots } = make();
    assert.equal(text("vpsmcp_Ab3dE5gH7jK9mN1pQ3sT5"), "••••••••");
    assert.equal(dots("ABCD open 12"), "•••• •••• ••••");
  });

  it("shows the public catalogue of ready-made apps", () => {
    const disguise = make();
    disguise.trust({ apps: [{ name: "Zorgpress", homepage: "https://zorgpress.org" }] });
    assert.equal(disguise.text("Zorgpress"), "Zorgpress");
    assert.equal(disguise.text("https://zorgpress.org"), "https://zorgpress.org");
  });
});

describe("streamer mode: elements", () => {
  const disguise = make("one", { slug: "zorg" });
  const hide = (type: unknown, props: Record<string, unknown>, goTo?: (hash: string) => void) =>
    hideProps(type, props, disguise, goTo);

  it("covers text, numbers and readable attributes, and leaves the original alone", () => {
    const props = { children: ["Restart ", "zorg", 4], title: "zorg", "aria-label": "zorg" };
    const shown = hide("p", props);
    assert.doesNotMatch(JSON.stringify(shown), /zorg|4/);
    assert.deepEqual(props, { children: ["Restart ", "zorg", 4], title: "zorg", "aria-label": "zorg" });
  });

  it("gives components their real data, but covers the text between their tags", () => {
    const Component = () => null;
    const shown = hide(Component, { slug: "zorg", children: "zorg" });
    assert.equal(shown["slug"], "zorg");
    assert.notEqual(shown["children"], "zorg");
  });

  it("keeps the real value in fields, because that is what gets saved", () => {
    assert.equal(hide("input", { value: "zorg" })["value"], "zorg");
    assert.equal(hide("option", { value: "zorg", children: "zorg" })["value"], "zorg");
  });

  it("shows only dots in logs, commands and codes", () => {
    assert.equal(hide("pre", { children: "open zorg" })["children"], "•••• ••••");
    assert.equal(hide("code", { "data-private": true, children: "open" })["children"], "••••");
  });

  it("opens pages of the dashboard without showing where a link goes", () => {
    const visited: string[] = [];
    const link = hide("a", { href: "#apps/zorg" }, (hash) => visited.push(hash));
    assert.equal(link["href"], undefined);
    const click = link["onClick"] as (event: unknown) => void;
    click({ defaultPrevented: false });
    click({ defaultPrevented: true });
    assert.deepEqual(visited, ["#apps/zorg"]);
  });

  it("blocks links to private addresses and keeps public ones", () => {
    const own = hide("a", { href: "https://zorg.io", target: "_blank" });
    assert.equal(own["href"], undefined);
    assert.equal(own["aria-disabled"], true);
    assert.equal(hide("a", { href: "https://github.com" })["href"], "https://github.com");
  });

  it("hides pictures such as QR codes and the length of bars", () => {
    assert.doesNotMatch(String(hide("img", { src: "data:zorg" })["src"]), /zorg/);
    assert.deepEqual(hide("span", { style: { transform: "scaleX(0.93)" } })["style"], {
      transform: "scaleX(0.5)",
    });
    assert.deepEqual(hide("span", { style: { width: "93%" } })["style"], { width: "50%" });
  });
});
