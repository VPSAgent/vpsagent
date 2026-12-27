import { useEffect, useMemo, useState } from "react";
import { DOC_SOURCES } from "virtual:docs";
import { ArrowLeft, ArrowRight, BookOpen, Search, X } from "../components/Icons";
import { buildDocCatalog, DEFAULT_DOC_SLUG, docHref, searchDocs } from "./catalog";
import { MarkdownView } from "./MarkdownView";

const GUIDES = buildDocCatalog(DOC_SOURCES);

interface DocsPageProps {
  guideSlug?: string;
  section?: string;
}

export function DocsPage({ guideSlug, section }: DocsPageProps) {
  const [query, setQuery] = useState("");

  const activeIndex = useMemo(() => {
    const idx = GUIDES.findIndex((g) => g.slug === (guideSlug ?? DEFAULT_DOC_SLUG));
    return idx >= 0 ? idx : 0;
  }, [guideSlug]);

  const activeGuide = GUIDES[activeIndex]!;
  const prevGuide = activeIndex > 0 ? GUIDES[activeIndex - 1]! : null;
  const nextGuide = activeIndex < GUIDES.length - 1 ? GUIDES[activeIndex + 1]! : null;

  const toc = useMemo(
    () => activeGuide.doc.headings.filter((h) => h.level === 2 || h.level === 3),
    [activeGuide],
  );

  const searchHits = useMemo(() => searchDocs(GUIDES, query), [query]);
  const searching = query.trim().length > 0;

  const scrollToSection = (sectionId: string) => {
    const target = document.getElementById(`doc-${sectionId}`);
    if (target) {
      target.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };

  useEffect(() => {
    if (!section) {
      window.scrollTo({ top: 0 });
      return;
    }
    scrollToSection(section);
  }, [activeGuide.slug, section]);

  return (
    <div className="grid gap-6 lg:grid-cols-[240px_minmax(0,1fr)] xl:grid-cols-[240px_minmax(0,1fr)_210px] items-start">
      {/* Left rail: search + guide list */}
      <aside className="space-y-4 lg:sticky lg:top-6">
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
          <input
            type="search"
            value={query}
            autoComplete="off"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setQuery("");
            }}
            placeholder="Search all guides…"
            aria-label="Search documentation"
            className="w-full rounded-[8px] border border-line bg-surface py-2 pl-9 pr-8 text-[13.5px] text-fg placeholder:text-muted focus:border-ram focus:outline-none"
          />
          {searching && (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label="Clear search"
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-muted hover:text-fg cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {searching ? (
          <div className="space-y-1.5 rounded-xl border border-line bg-surface p-2">
            <p className="px-2 py-1 text-[12px] font-medium text-muted">
              {searchHits.length === 0
                ? "No matches found"
                : `${searchHits.length} ${searchHits.length === 1 ? "guide" : "guides"} matched`}
            </p>
            {searchHits.map((hit) => (
              <a
                key={`${hit.guide.slug}-${hit.sectionId ?? "top"}`}
                href={docHref(hit.guide.slug, hit.sectionId)}
                onClick={() => setQuery("")}
                className="block rounded-[7px] px-2.5 py-2 hover:bg-surface-2"
              >
                <span className="block text-[13px] font-medium text-fg">
                  {hit.guide.shortTitle}
                </span>
                {hit.sectionTitle && (
                  <span className="block text-[12px] text-cpu">{hit.sectionTitle}</span>
                )}
                <span className="mt-0.5 line-clamp-2 block text-[12px] leading-[1.45] text-muted">
                  {hit.snippet}
                </span>
              </a>
            ))}
          </div>
        ) : (
          <nav aria-label="Documentation guides" className="grid gap-1">
            <p className="mb-1 px-2.5 text-[12px] font-medium text-muted">Guides</p>
            {GUIDES.map((guide, index) => {
              const active = guide.slug === activeGuide.slug;
              return (
                <a
                  key={guide.slug}
                  href={docHref(guide.slug)}
                  aria-current={active ? "page" : undefined}
                  className={`btn-press flex items-start gap-2.5 rounded-[7px] px-2.5 py-2 text-[13.5px] leading-[1.35] ${
                    active
                      ? "nav-item-active font-medium text-fg"
                      : "text-fg-2 hover:bg-surface-2 hover:text-fg"
                  }`}
                >
                  <span
                    className={`mt-0.5 w-4 shrink-0 text-[12px] tabular-nums ${
                      active ? "text-cpu" : "text-muted"
                    }`}
                  >
                    {index + 1}.
                  </span>
                  <span className="min-w-0">{guide.shortTitle}</span>
                </a>
              );
            })}
          </nav>
        )}
      </aside>

      {/* Main article column */}
      <div className="min-w-0 space-y-6">
        <div className="rounded-xl border border-line bg-surface p-5 sm:p-7">
          <div className="mb-5 flex items-center gap-2 text-[12.5px] text-muted">
            <BookOpen className="h-4 w-4 text-cpu" />
            <span>
              Guide {activeIndex + 1} of {GUIDES.length}
            </span>
          </div>
          <MarkdownView blocks={activeGuide.doc.blocks} currentSlug={activeGuide.slug} />
        </div>

        {/* Previous / Next guide footer */}
        <nav
          aria-label="Guide navigation"
          className="grid gap-3 sm:grid-cols-2"
        >
          {prevGuide ? (
            <a
              href={docHref(prevGuide.slug)}
              className="btn-press group flex items-center gap-3 rounded-xl border border-line bg-surface px-4 py-3.5 hover:border-line-strong hover:bg-surface-2/60"
            >
              <ArrowLeft className="h-4 w-4 shrink-0 text-muted group-hover:text-fg" />
              <span className="min-w-0">
                <span className="block text-[12px] text-muted">Previous guide</span>
                <span className="block truncate text-[14px] font-medium text-fg">
                  {prevGuide.shortTitle}
                </span>
              </span>
            </a>
          ) : (
            <div className="hidden sm:block" />
          )}
          {nextGuide && (
            <a
              href={docHref(nextGuide.slug)}
              className="btn-press group flex items-center justify-end gap-3 rounded-xl border border-line bg-surface px-4 py-3.5 text-right hover:border-line-strong hover:bg-surface-2/60"
            >
              <span className="min-w-0">
                <span className="block text-[12px] text-muted">Next guide</span>
                <span className="block truncate text-[14px] font-medium text-fg">
                  {nextGuide.shortTitle}
                </span>
              </span>
              <ArrowRight className="h-4 w-4 shrink-0 text-muted group-hover:text-fg" />
            </a>
          )}
        </nav>
      </div>

      {/* Right rail: On this page */}
      {toc.length > 0 && (
        <aside className="hidden xl:block sticky top-6 max-h-[calc(100vh-4rem)] overflow-y-auto pr-1">
          <p className="mb-2 text-[12px] font-medium text-muted">On this page</p>
          <nav aria-label="On this page" className="grid gap-1 border-l border-line pl-3">
            {toc.map((entry) => {
              const active = section === entry.id;
              return (
                <a
                  key={entry.id}
                  href={docHref(activeGuide.slug, entry.id)}
                  onClick={() => scrollToSection(entry.id)}
                  className={`block py-1 text-[12.5px] leading-[1.4] transition-colors ${
                    entry.level === 3 ? "pl-3" : ""
                  } ${active ? "font-medium text-cpu" : "text-muted hover:text-fg"}`}
                >
                  {entry.text}
                </a>
              );
            })}
          </nav>
        </aside>
      )}
    </div>
  );
}
