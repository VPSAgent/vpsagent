import { parseMarkdown, type ParsedDocument } from "./markdown.ts";

export interface DocGuideMeta {
  slug: string;
  file: string;
  title: string;
  shortTitle: string;
  summary: string;
}

export interface DocGuide extends DocGuideMeta {
  doc: ParsedDocument;
}

export interface DocSearchHit {
  guide: DocGuide;
  sectionId?: string;
  sectionTitle?: string;
  snippet: string;
  score: number;
}

export const DOC_GUIDES: readonly DocGuideMeta[] = [
  {
    slug: "getting-started",
    file: "01-getting-started.md",
    title: "Getting Started & Install",
    shortTitle: "Getting started",
    summary: "Install VPSAgent on Ubuntu or Debian, finish the 2-step setup, and add more servers.",
  },
  {
    slug: "architecture-and-security",
    file: "02-architecture-and-security.md",
    title: "How It Works & Security Model",
    shortTitle: "Architecture & security",
    summary: "Locked Apartments, the Runtime Bridge, AI Visitor Passes, encrypted secrets, and multi-server trust.",
  },
  {
    slug: "dashboard-guide",
    file: "03-dashboard-guide.md",
    title: "Dashboard User Guide",
    shortTitle: "Dashboard guide",
    summary: "Every page of the dashboard: Apps, Previews, Agent screens, Live logs, Tasks, 2FA, and Settings.",
  },
  {
    slug: "connecting-ai-agents",
    file: "04-connecting-ai-agents.md",
    title: "Connecting Your AI Agent",
    shortTitle: "Connect your AI",
    summary: "Create Visitor Passes and connect Claude Code, Cursor, Codex, or any Streamable HTTP MCP client.",
  },
  {
    slug: "mcp-reference",
    file: "05-mcp-reference.md",
    title: "MCP Tools & Resources Reference",
    shortTitle: "MCP reference",
    summary: "All 49 MCP tools, 4 resources, built-in templates, parameters, and permission rules.",
  },
  {
    slug: "api-and-operations",
    file: "06-api-and-operations.md",
    title: "Operations, Upgrades & API",
    shortTitle: "Operations & API",
    summary: "One-click updates, encrypted S3 backups, password reset, troubleshooting, and REST API endpoints.",
  },
  {
    slug: "multi-vps-design",
    file: "07-multi-vps-design.md",
    title: "Several Servers: Design",
    shortTitle: "Multi-server design",
    summary: "How the main server and managed servers connect, sign requests, and relay actions safely.",
  },
] as const;

export const DEFAULT_DOC_SLUG = DOC_GUIDES[0]!.slug;

const FILE_TO_SLUG = new Map<string, string>(DOC_GUIDES.map((g) => [g.file, g.slug]));
const VALID_SLUGS = new Set<string>(DOC_GUIDES.map((g) => g.slug));

export function isDocSlug(slug: string): boolean {
  return VALID_SLUGS.has(slug);
}

/** Turns a guide slug + optional section anchor into a dashboard `#docs/...` route. */
export function docHref(slug: string, section?: string): string {
  return section ? `#docs/${slug}/${section}` : `#docs/${slug}`;
}

/**
 * Rewrites links found inside `docs/*.md` so clicking them navigates inside the
 * dashboard's Docs page (or directly to dashboard pages) instead of leaving the app.
 */
export function resolveDocHref(
  href: string,
  currentSlug: string,
): { href: string; external: boolean } {
  const trimmed = href.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    return { href: trimmed, external: true };
  }
  if (trimmed.startsWith("/#")) {
    return { href: trimmed.slice(1), external: false };
  }
  if (trimmed.startsWith("#")) {
    const anchor = trimmed.slice(1);
    return { href: docHref(currentSlug, anchor || undefined), external: false };
  }
  const [rawFile = "", anchor] = trimmed.split("#");
  const fileName = rawFile.replace(/^\.?\/?docs\//, "").replace(/^\.\//, "");
  const targetSlug = FILE_TO_SLUG.get(fileName);
  if (targetSlug) {
    return { href: docHref(targetSlug, anchor || undefined), external: false };
  }
  return { href: trimmed, external: true };
}

/** Builds parsed guide objects from raw markdown sources keyed by filename. */
export function buildDocCatalog(sources: Record<string, string>): DocGuide[] {
  return DOC_GUIDES.map((meta) => ({
    ...meta,
    doc: parseMarkdown(sources[meta.file] ?? `# ${meta.title}\n`),
  }));
}

/** Searches across guide titles, headings, and body text, returning ranked snippets. */
export function searchDocs(guides: readonly DocGuide[], rawQuery: string): DocSearchHit[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return [];
  const terms = query.split(/\s+/).filter(Boolean);
  const hits: DocSearchHit[] = [];

  for (const guide of guides) {
    const titleLower = guide.title.toLowerCase();
    const summaryLower = guide.summary.toLowerCase();
    const bodyLower = guide.doc.plainText.toLowerCase();

    const matchedHeading =
      guide.doc.headings.find((h) => h.level > 1 && h.text.toLowerCase() === query) ??
      guide.doc.headings.find(
        (h) => h.level > 1 && h.text.toLowerCase().startsWith(query),
      ) ??
      guide.doc.headings.find(
        (h) => h.level > 1 && terms.every((t) => h.text.toLowerCase().includes(t)),
      );

    const titleMatch = terms.every((t) => titleLower.includes(t) || summaryLower.includes(t));
    const bodyMatch = terms.every((t) => bodyLower.includes(t));

    if (!titleMatch && !matchedHeading && !bodyMatch) continue;

    let score = 0;
    if (titleMatch) score += 100;
    if (matchedHeading) score += 60;
    if (bodyMatch) score += 20;

    let snippet = guide.summary;
    const firstTermIdx = bodyLower.indexOf(terms[0]!);
    if (firstTermIdx !== -1 && !titleMatch) {
      const start = Math.max(0, firstTermIdx - 48);
      const end = Math.min(guide.doc.plainText.length, firstTermIdx + 120);
      const prefix = start > 0 ? "…" : "";
      const suffix = end < guide.doc.plainText.length ? "…" : "";
      snippet = `${prefix}${guide.doc.plainText.slice(start, end).trim()}${suffix}`;
    }

    hits.push({
      guide,
      ...(matchedHeading ? { sectionId: matchedHeading.id, sectionTitle: matchedHeading.text } : {}),
      snippet,
      score,
    });
  }

  return hits.sort((a, b) => b.score - a.score);
}
