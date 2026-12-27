/**
 * Lean, zero-dependency Markdown parser for the built-in Docs page.
 * Supports everything used in VPSAgent's `docs/*.md` guides.
 */

export type InlineNode =
  | { type: "text"; text: string }
  | { type: "strong"; children: InlineNode[] }
  | { type: "em"; children: InlineNode[] }
  | { type: "code"; text: string }
  | { type: "link"; href: string; children: InlineNode[] }
  | { type: "br" };

export type TableAlign = "left" | "center" | "right";

export interface ListItem {
  content: InlineNode[];
  children: MarkdownBlock[];
}

export type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;

export type MarkdownBlock =
  | { type: "heading"; level: HeadingLevel; id: string; text: string; content: InlineNode[] }
  | { type: "paragraph"; content: InlineNode[] }
  | { type: "code"; lang: string; code: string }
  | { type: "blockquote"; blocks: MarkdownBlock[] }
  | { type: "list"; ordered: boolean; items: ListItem[] }
  | { type: "table"; headers: InlineNode[][]; align: TableAlign[]; rows: InlineNode[][][] }
  | { type: "details"; summary: InlineNode[]; blocks: MarkdownBlock[] }
  | { type: "hr" };

export interface HeadingEntry {
  level: HeadingLevel;
  id: string;
  text: string;
}

export interface ParsedDocument {
  title: string;
  blocks: MarkdownBlock[];
  headings: HeadingEntry[];
  plainText: string;
}

/** GitHub-style heading anchor so `#section-name` links match the markdown files. */
export function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_~]/g, "")
    .replace(/[^\p{L}\p{N} -]/gu, "")
    .trim()
    .replace(/ /g, "-");
}

function stripInlineFormatting(raw: string): string {
  return raw
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/<\/?(?:strong|em|b|i|code)>/gi, "")
    .trim();
}

/** Parses inline markdown: bold, italic, code, links, and `<br>`. */
export function parseInline(input: string): InlineNode[] {
  const nodes: InlineNode[] = [];
  let i = 0;

  const pushText = (text: string) => {
    if (!text) return;
    const prev = nodes[nodes.length - 1];
    if (prev && prev.type === "text") prev.text += text;
    else nodes.push({ type: "text", text });
  };

  while (i < input.length) {
    // Escaped character
    if (input[i] === "\\" && i + 1 < input.length && /[\\`*_{}[\]()#+\-.!|<>]/.test(input[i + 1]!)) {
      pushText(input[i + 1]!);
      i += 2;
      continue;
    }

    // <br> or <br/>
    if (input[i] === "<") {
      const brMatch = /^<br\s*\/?>/i.exec(input.slice(i));
      if (brMatch) {
        nodes.push({ type: "br" });
        i += brMatch[0].length;
        continue;
      }
      const strongHtml = /^<strong>([\s\S]*?)<\/strong>/i.exec(input.slice(i));
      if (strongHtml) {
        nodes.push({ type: "strong", children: parseInline(strongHtml[1]!) });
        i += strongHtml[0].length;
        continue;
      }
    }

    // Inline code
    if (input[i] === "`") {
      const end = input.indexOf("`", i + 1);
      if (end !== -1) {
        nodes.push({ type: "code", text: input.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }

    // Link [label](href)
    if (input[i] === "[") {
      const closeBracket = findMatchingBracket(input, i);
      if (closeBracket !== -1 && input[closeBracket + 1] === "(") {
        const closeParen = findMatchingParen(input, closeBracket + 1);
        if (closeParen !== -1) {
          const label = input.slice(i + 1, closeBracket);
          const href = input.slice(closeBracket + 2, closeParen).trim();
          nodes.push({ type: "link", href, children: parseInline(label) });
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Bold **...**
    if (input[i] === "*" && input[i + 1] === "*") {
      const end = input.indexOf("**", i + 2);
      if (end !== -1) {
        nodes.push({ type: "strong", children: parseInline(input.slice(i + 2, end)) });
        i = end + 2;
        continue;
      }
    }

    // Italic *...*
    if (input[i] === "*" && input[i + 1] !== " " && input[i + 1] !== "*") {
      const end = input.indexOf("*", i + 1);
      if (end !== -1 && input[end - 1] !== " ") {
        nodes.push({ type: "em", children: parseInline(input.slice(i + 1, end)) });
        i = end + 1;
        continue;
      }
    }

    pushText(input[i]!);
    i += 1;
  }

  return nodes;
}

function findMatchingBracket(text: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < text.length; i += 1) {
    if (text[i] === "\\") {
      i += 1;
      continue;
    }
    if (text[i] === "[") depth += 1;
    else if (text[i] === "]") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findMatchingParen(text: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < text.length; i += 1) {
    if (text[i] === "\\") {
      i += 1;
      continue;
    }
    if (text[i] === "(") depth += 1;
    else if (text[i] === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell.trim()));
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);
  const cells: string[] = [];
  let current = "";
  let inCode = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      i += 1;
      continue;
    }
    if (ch === "`") inCode = !inCode;
    if (ch === "|" && !inCode) {
      cells.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function parseTableAlign(line: string): TableAlign[] {
  return splitTableRow(line).map((cell) => {
    const t = cell.trim();
    const left = t.startsWith(":");
    const right = t.endsWith(":");
    if (left && right) return "center";
    if (right) return "right";
    return "left";
  });
}

function isBlockStart(lines: string[], index: number): boolean {
  const line = lines[index] ?? "";
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (/^#{1,6}\s+/.test(trimmed)) return true;
  if (/^```/.test(trimmed)) return true;
  if (/^---+$/.test(trimmed) || /^\*\*\*+$/.test(trimmed)) return true;
  if (/^>\s?/.test(trimmed)) return true;
  if (/^[-*]\s+/.test(trimmed) || /^\d+\.\s+/.test(trimmed)) return true;
  if (/^<details>/i.test(trimmed)) return true;
  if (trimmed.includes("|") && index + 1 < lines.length && isTableSeparator(lines[index + 1]!)) {
    return true;
  }
  return false;
}

function parseBlocks(
  lines: string[],
  headings: HeadingEntry[],
  seenIds: Map<string, number>,
): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^---+$/.test(trimmed) || /^\*\*\*+$/.test(trimmed)) {
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }

    // Heading
    const headingMatch = /^(#{1,6})\s+(.+?)\s*$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1]!.length as HeadingLevel;
      const rawTitle = headingMatch[2]!;
      const text = stripInlineFormatting(rawTitle);
      const baseId = slugifyHeading(rawTitle) || "section";
      const count = seenIds.get(baseId) ?? 0;
      seenIds.set(baseId, count + 1);
      const id = count === 0 ? baseId : `${baseId}-${count}`;
      headings.push({ level, id, text });
      blocks.push({ type: "heading", level, id, text, content: parseInline(rawTitle) });
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = /^```([^\s`]*)/.exec(trimmed);
    if (fenceMatch) {
      const lang = (fenceMatch[1] ?? "").toLowerCase();
      const indent = rawLine.length - rawLine.trimStart().length;
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^```/.test(lines[i]!.trim())) {
        const line = lines[i]!;
        codeLines.push(indent > 0 && line.startsWith(" ".repeat(indent)) ? line.slice(indent) : line);
        i += 1;
      }
      if (i < lines.length) i += 1; // closing fence
      blocks.push({ type: "code", lang, code: codeLines.join("\n") });
      continue;
    }

    // <details> block
    if (/^<details>/i.test(trimmed)) {
      i += 1;
      let summaryText = "Details";
      const innerLines: string[] = [];
      while (i < lines.length && !/^<\/details>/i.test(lines[i]!.trim())) {
        const sumMatch = /^<summary>([\s\S]*?)<\/summary>$/i.exec(lines[i]!.trim());
        if (sumMatch) {
          summaryText = sumMatch[1]!;
        } else {
          innerLines.push(lines[i]!);
        }
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({
        type: "details",
        summary: parseInline(summaryText),
        blocks: parseBlocks(innerLines, headings, seenIds),
      });
      continue;
    }

    // Table
    if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      const headers = splitTableRow(trimmed).map((cell) => parseInline(cell));
      const align = parseTableAlign(lines[i + 1]!);
      i += 2;
      const rows: InlineNode[][][] = [];
      while (i < lines.length && lines[i]!.trim().includes("|") && lines[i]!.trim() !== "") {
        rows.push(splitTableRow(lines[i]!).map((cell) => parseInline(cell)));
        i += 1;
      }
      blocks.push({ type: "table", headers, align, rows });
      continue;
    }

    // Blockquote
    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i]!.trim())) {
        quoteLines.push(lines[i]!.trim().replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push({
        type: "blockquote",
        blocks: parseBlocks(quoteLines, headings, seenIds),
      });
      continue;
    }

    // Unordered or ordered list
    const listMatch = /^(\s*)(?:([-*])|(\d+)\.)\s+(.*)$/.exec(rawLine);
    if (listMatch) {
      const baseIndent = listMatch[1]!.length;
      const ordered = Boolean(listMatch[3]);
      const items: ListItem[] = [];

      while (i < lines.length) {
        const cur = lines[i]!;
        const itemMatch = ordered
          ? new RegExp(`^\\s{0,${baseIndent}}\\d+\\.\\s+(.*)$`).exec(cur)
          : new RegExp(`^\\s{0,${baseIndent}}[-*]\\s+(.*)$`).exec(cur);
        if (!itemMatch) break;

        const firstLine = itemMatch[1]!;
        i += 1;
        const contLines: string[] = [];
        const nestedLines: string[] = [];
        let inNested = false;

        while (i < lines.length) {
          const next = lines[i]!;
          const nextTrimmed = next.trim();
          if (!nextTrimmed) {
            // Blank line: continue if the following line is indented under this item
            const after = lines[i + 1];
            if (after && after.length - after.trimStart().length >= baseIndent + 2) {
              if (inNested) nestedLines.push("");
              i += 1;
              continue;
            }
            break;
          }
          const nextIndent = next.length - next.trimStart().length;
          if (nextIndent < baseIndent + 2) break;
          const dedented = next.slice(Math.min(nextIndent, baseIndent + 2));
          if (
            inNested ||
            /^[-*]\s+/.test(dedented.trim()) ||
            /^\d+\.\s+/.test(dedented.trim()) ||
            /^```/.test(dedented.trim()) ||
            /^>\s?/.test(dedented.trim())
          ) {
            inNested = true;
            nestedLines.push(dedented);
          } else {
            contLines.push(dedented.trim());
          }
          i += 1;
        }

        const fullInline = [firstLine, ...contLines].join(" ");
        items.push({
          content: parseInline(fullInline),
          children: nestedLines.length > 0 ? parseBlocks(nestedLines, headings, seenIds) : [],
        });
      }

      blocks.push({ type: "list", ordered, items });
      continue;
    }

    // Paragraph
    const paraLines: string[] = [trimmed];
    i += 1;
    while (i < lines.length && !isBlockStart(lines, i)) {
      paraLines.push(lines[i]!.trim());
      i += 1;
    }
    blocks.push({ type: "paragraph", content: parseInline(paraLines.join(" ")) });
  }

  return blocks;
}

/** Parses a full Markdown document into blocks, headings, and searchable plain text. */
export function parseMarkdown(source: string): ParsedDocument {
  const normalized = source.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const headings: HeadingEntry[] = [];
  const seenIds = new Map<string, number>();
  const blocks = parseBlocks(lines, headings, seenIds);
  const title = headings.find((h) => h.level === 1)?.text ?? "Documentation";
  const plainText = normalized
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[#>*`|_~-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return { title, blocks, headings, plainText };
}
