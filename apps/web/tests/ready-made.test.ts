import assert from "node:assert/strict";
import { it } from "node:test";
import {
  EMPTY_DRAFT,
  describeNeeds,
  isReadyMade,
  readDraft,
  readFirstPassword,
  readFirstSteps,
  readShelf,
  shortImage,
} from "../src/apps/ready-made.ts";
import { parseRoute } from "../src/server/routes.ts";

const miniflux = {
  id: "miniflux",
  name: "Miniflux",
  summary: "A calm news reader.",
  homepage: "https://miniflux.app",
  licence: "Apache-2.0",
  version: "2.3.6",
  memoryMb: 512,
  databases: ["Postgres"],
  imageDiskMb: 500,
};
const steps = {
  name: "Miniflux",
  summary: "A calm news reader.",
  homepage: "https://miniflux.app",
  licence: "Apache-2.0",
  steps: ["Open https://news.example.com and sign in."],
  passwordLabel: "First password",
  installedVersion: "2.3.5",
  offeredVersion: "2.3.6",
  update: "normal",
};

it("leaves out apps it cannot read instead of failing the whole list", () => {
  assert.deepEqual(readShelf({ apps: [miniflux] }), [miniflux]);
  const broken = [
    null,
    "x",
    { ...miniflux, homepage: "javascript:alert(1)" },
    { ...miniflux, memoryMb: "512" },
    { ...miniflux, databases: [1] },
    { ...miniflux, name: "x".repeat(101) },
    { ...miniflux, summary: undefined },
  ];
  assert.deepEqual(readShelf({ apps: [...broken, miniflux] }), [miniflux]);
  assert.equal(readShelf({ apps: Array(500).fill(miniflux) }).length, 100);
  assert.throws(() => readShelf({ apps: "none" }), /could not be read/);
  assert.throws(() => readShelf(null), /could not be read/);
});

it("checks the first steps and the password of an app on another server", () => {
  assert.deepEqual(readFirstSteps(steps), steps);
  for (const bad of [
    null,
    { ...steps, steps: "do this" },
    { ...steps, steps: Array(21).fill("x") },
    { ...steps, homepage: "http://miniflux.app" },
    { ...steps, update: "maybe" },
    { ...steps, installedVersion: 2 },
    { ...steps, passwordLabel: undefined },
  ]) {
    assert.throws(() => readFirstSteps(bad), /could not be read/);
  }
  assert.deepEqual(readFirstPassword({ label: "First password", password: "abc" }), {
    label: "First password",
    password: "abc",
  });
  assert.throws(() => readFirstPassword({ label: "First password", password: 1 }));
  assert.throws(() => readFirstPassword(null));
});

it("says in plain words what an app needs", () => {
  assert.equal(
    describeNeeds(miniflux),
    "Needs 512 MB of memory and 500 MB of disk. Brings its own database (Postgres).",
  );
  assert.equal(
    describeNeeds({ ...miniflux, databases: [], memoryMb: 1536 }),
    "Needs 1.5 GB of memory and 500 MB of disk. No extra database needed.",
  );
});

it("turns the form into a launch, or says what is missing", () => {
  const draft = { ...EMPTY_DRAFT, template: "miniflux", slug: " News ", name: "Morning news" };
  const launch = { template: "miniflux", slug: "news", name: "Morning news", createOnly: true };
  assert.match((readDraft(EMPTY_DRAFT, null) as { problem: string }).problem, /Choose an app/);
  assert.match((readDraft(draft, null) as { problem: string }).problem, /web address/);
  // With a base address the server picks one by itself.
  assert.deepEqual(readDraft(draft, "example.com"), { launch });
  assert.deepEqual(readDraft({ ...draft, domain: " https://News.example.com/x " }, null), {
    launch: { ...launch, domain: "news.example.com" },
  });
  assert.deepEqual(readDraft({ ...draft, domain: "typed.example.com", noDomain: true }, null), {
    launch: { ...launch, domain: null, noDomain: true },
  });
});

it("knows which apps are ready-made and opens their first steps", () => {
  assert.equal(isReadyMade({ sourceType: "image", runtimeOptions: { template: "trilium" } }), true);
  assert.equal(isReadyMade({ sourceType: "git", runtimeOptions: { template: "t3-code" } }), false);
  assert.equal(isReadyMade({ sourceType: "image", runtimeOptions: { template: null } }), false);
  // A server with an older version sends no runtime options at all.
  assert.equal(isReadyMade({ sourceType: "image" }), false);
  assert.deepEqual(parseRoute("#apps/news/start")?.app, { slug: "news", section: "start" });
  assert.equal(
    shortImage(`ghcr.io/miniflux/miniflux:2.3.6@sha256:${"a".repeat(64)}`),
    "ghcr.io/miniflux/miniflux:2.3.6",
  );
});
