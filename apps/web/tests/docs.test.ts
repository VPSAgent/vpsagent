import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildDocCatalog,
  DOC_GUIDES,
  resolveDocHref,
  searchDocs,
} from "../src/docs/catalog.ts";
import {
  parseInline,
  parseMarkdown,
  slugifyHeading,
  type InlineNode,
  type MarkdownBlock,
} from "../src/docs/markdown.ts";

const docsDir = fileURLToPath(new URL("../../../docs", import.meta.url));

function loadRealDocs(): Record<string, string> {
  const sources: Record<string, string> = {};
  for (const guide of DOC_GUIDES) {
    sources[guide.file] = fs.readFileSync(path.join(docsDir, guide.file), "utf8");
  }
  return sources;
}

describe("markdown parser", () => {
  it("builds GitHub-style heading anchors", () => {
    assert.equal(slugifyHeading("5. Add Another Server"), "5-add-another-server");
    assert.equal(slugifyHeading("Two-Step Login (2FA)"), "two-step-login-2fa");
    assert.equal(slugifyHeading("A Password for Visitors"), "a-password-for-visitors");
  });

  it("parses inline bold, italic, code, links, and line breaks", () => {
    const nodes = parseInline("Use **bold**, *italic*, `code`, and [a link](https://example.com)<br/>next");
    assert.equal(nodes.some((n) => n.type === "strong"), true);
    assert.equal(nodes.some((n) => n.type === "em"), true);
    assert.equal(nodes.some((n) => n.type === "code" && n.text === "code"), true);
    assert.equal(nodes.some((n) => n.type === "link" && n.href === "https://example.com"), true);
    assert.equal(nodes.some((n) => n.type === "br"), true);
  });

  it("parses tables, lists, blockquotes, code fences, and details", () => {
    const sample = [
      "# Guide Title",
      "",
      "> Important note",
      "",
      "| Name | Value |",
      "| :--- | ---: |",
      "| `a` | 1 |",
      "",
      "- First item",
      "- Second item",
      "",
      "```bash",
      "echo hello",
      "```",
      "",
      "<details>",
      "<summary>More</summary>",
      "Hidden text",
      "</details>",
    ].join("\n");

    const parsed = parseMarkdown(sample);
    assert.equal(parsed.title, "Guide Title");
    assert.equal(parsed.blocks.some((b) => b.type === "blockquote"), true);
    assert.equal(parsed.blocks.some((b) => b.type === "table"), true);
    assert.equal(parsed.blocks.some((b) => b.type === "list"), true);
    assert.equal(parsed.blocks.some((b) => b.type === "code" && b.lang === "bash"), true);
    assert.equal(parsed.blocks.some((b) => b.type === "details"), true);
  });
});

describe("docs catalog and links", () => {
  it("rewrites internal doc links and preserves external links", () => {
    assert.deepEqual(
      resolveDocHref("01-getting-started.md#5-add-another-server", "dashboard-guide"),
      { href: "#docs/getting-started/5-add-another-server", external: false },
    );
    assert.deepEqual(
      resolveDocHref("#temporary-previews", "dashboard-guide"),
      { href: "#docs/dashboard-guide/temporary-previews", external: false },
    );
    assert.deepEqual(
      resolveDocHref("/#apps/shop/pairing", "mcp-reference"),
      { href: "#apps/shop/pairing", external: false },
    );
    assert.deepEqual(
      resolveDocHref("https://uptime.kuma.pet", "dashboard-guide"),
      { href: "https://uptime.kuma.pet", external: true },
    );
  });

  it("parses every bundled guide from docs/ and finds real sections via search", () => {
    const guides = buildDocCatalog(loadRealDocs());
    assert.equal(guides.length, DOC_GUIDES.length);
    for (const guide of guides) {
      assert.ok(guide.doc.title.length > 0, guide.file);
      assert.ok(guide.doc.headings.length >= 2, guide.file);
    }

    const twoFaHits = searchDocs(guides, "Two-Step Login");
    assert.ok(twoFaHits.length > 0);
    assert.equal(twoFaHits[0]!.guide.slug, "dashboard-guide");
    assert.equal(twoFaHits[0]!.sectionId, "two-step-login-2fa");

    const previewHits = searchDocs(guides, "Temporary Previews");
    assert.ok(previewHits.length > 0);
    assert.equal(previewHits[0]!.guide.slug, "dashboard-guide");

    assert.deepEqual(searchDocs(guides, "   "), []);
  });

  it("verifies every internal guide and section link across all docs resolves cleanly", () => {
    const guides = buildDocCatalog(loadRealDocs());
    const headingsBySlug = new Map(
      guides.map((g) => [g.slug, new Set(g.doc.headings.map((h) => h.id))]),
    );
    const broken: string[] = [];

    const checkInline = (nodes: InlineNode[], currentSlug: string, file: string) => {
      for (const node of nodes) {
        if (node.type === "link") {
          const resolved = resolveDocHref(node.href, currentSlug);
          if (!resolved.external && resolved.href.startsWith("#docs/")) {
            const [targetSlug = "", anchor] = resolved.href.slice("#docs/".length).split("/");
            const headings = headingsBySlug.get(targetSlug);
            if (!headings) {
              broken.push(`${file}: ${node.href} (missing guide "${targetSlug}")`);
            } else if (anchor && !headings.has(anchor)) {
              broken.push(`${file}: ${node.href} (missing anchor "#${anchor}" in ${targetSlug})`);
            }
          }
        }
        if ("children" in node && Array.isArray(node.children)) {
          checkInline(node.children, currentSlug, file);
        }
      }
    };

    const checkBlocks = (blocks: MarkdownBlock[], currentSlug: string, file: string) => {
      for (const block of blocks) {
        if ("content" in block) checkInline(block.content, currentSlug, file);
        if ("summary" in block) checkInline(block.summary, currentSlug, file);
        if ("blocks" in block) checkBlocks(block.blocks, currentSlug, file);
        if (block.type === "list") {
          for (const item of block.items) {
            checkInline(item.content, currentSlug, file);
            checkBlocks(item.children, currentSlug, file);
          }
        }
        if (block.type === "table") {
          for (const cell of block.headers) checkInline(cell, currentSlug, file);
          for (const row of block.rows) {
            for (const cell of row) checkInline(cell, currentSlug, file);
          }
        }
      }
    };

    for (const guide of guides) {
      checkBlocks(guide.doc.blocks, guide.slug, guide.file);
    }
    const indexDoc = parseMarkdown(fs.readFileSync(path.join(docsDir, "README.md"), "utf8"));
    checkBlocks(indexDoc.blocks, "getting-started", "README.md");

    assert.deepEqual(broken, []);
  });
});
