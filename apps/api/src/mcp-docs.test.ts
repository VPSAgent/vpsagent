import fs from "node:fs";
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
  const templates = ["t3-code"];
  expect(documented(/^\| `([a-z0-9_-]+)` \|/gm)).toEqual([...tools, ...templates].sort());
  expect(documented(/^\| `(vpsagent:[^`]+)` \|/gm)).toEqual(MCP_RESOURCES.map((r) => r.uri).sort());
  expect(reference).toContain(`**${tools.length} MCP tools**`);
  expect(reference).toContain(`**${MCP_RESOURCES.length} MCP resources**`);
});
