import fs from "node:fs";
import { AppTemplateIdSchema, READY_MADE_APPS } from "@vpsagent/shared";
import { expect, it } from "vitest";
import { MCP_RESOURCES } from "./mcp-resources.js";
import { multiServerTools } from "./mcp-tools.js";

const reference = fs.readFileSync(
  new URL("../../../docs/05-mcp-reference.md", import.meta.url),
  "utf8",
);
const documented = (pattern: RegExp) => [...reference.matchAll(pattern)].map((m) => m[1]).sort();

it("lists every AI tool and resource in the reference guide, and nothing else", () => {
  const tools = multiServerTools({ canFindRoom: true }).map((tool) => tool.name);
  const templates = AppTemplateIdSchema.options;
  expect(documented(/^\| `([a-z0-9_-]+)` \|/gm)).toEqual([...tools, ...templates].sort());
  expect(documented(/^\| `(vpsagent:[^`]+)` \|/gm)).toEqual(MCP_RESOURCES.map((r) => r.uri).sort());
  for (const { name, homepage, source, licence } of READY_MADE_APPS) {
    const version = source.type === "image" ? source.version : "";
    expect(reference).toContain(`[${name}](${homepage}) ${version} (${licence})`);
  }
  expect(reference).toContain(`**${tools.length} MCP tools**`);
  expect(reference).toContain(`**${MCP_RESOURCES.length} MCP resources**`);
});
