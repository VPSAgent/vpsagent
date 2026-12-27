import { Fragment, type ReactNode } from "react";
import { Check, Copy, ExternalLink } from "../components/Icons";
import { useCopy } from "../components/useCopy";
import { resolveDocHref } from "./catalog";
import type { InlineNode, MarkdownBlock, TableAlign } from "./markdown";

const ALIGN_CLASS: Record<TableAlign, string> = {
  left: "text-left",
  center: "text-center",
  right: "text-right",
};

function renderInline(nodes: InlineNode[], currentSlug: string, keyPrefix: string): ReactNode {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}-${index}`;
    switch (node.type) {
      case "text":
        return <Fragment key={key}>{node.text}</Fragment>;
      case "br":
        return <br key={key} />;
      case "strong":
        return (
          <strong key={key} className="font-semibold text-fg">
            {renderInline(node.children, currentSlug, key)}
          </strong>
        );
      case "em":
        return (
          <em key={key} className="italic text-fg">
            {renderInline(node.children, currentSlug, key)}
          </em>
        );
      case "code":
        return (
          <code
            key={key}
            className="rounded-[5px] border border-line bg-well px-1.5 py-0.5 font-mono text-[12.5px] text-fg"
          >
            {node.text}
          </code>
        );
      case "link": {
        const target = resolveDocHref(node.href, currentSlug);
        return (
          <a
            key={key}
            href={target.href}
            {...(target.external ? { target: "_blank", rel: "noreferrer" } : {})}
            className="inline-flex items-center gap-1 text-ram underline decoration-ram/40 underline-offset-2 hover:decoration-ram"
          >
            <span>{renderInline(node.children, currentSlug, key)}</span>
            {target.external && <ExternalLink className="h-3.5 w-3.5 shrink-0 opacity-75" />}
          </a>
        );
      }
    }
  });
}

function CodeBlock({ lang, code, id }: { lang: string; code: string; id: string }) {
  const { copiedId, copy } = useCopy();
  const copied = copiedId === id;
  const label = lang === "mermaid" ? "Architecture diagram" : lang || "code";

  return (
    <div className="overflow-hidden rounded-xl border border-line bg-well">
      <div className="flex items-center justify-between border-b border-line bg-surface px-3.5 py-2 text-[12px] text-muted">
        <span className="font-mono uppercase tracking-wider">{label}</span>
        {lang !== "mermaid" && (
          <button
            type="button"
            onClick={() => void copy(code, id)}
            className="btn-press inline-flex items-center gap-1.5 rounded-[6px] px-2 py-1 text-[12px] font-medium text-fg-2 hover:bg-surface-2 hover:text-fg cursor-pointer"
          >
            {copied ? (
              <>
                <Check className="h-3.5 w-3.5 text-ok" />
                <span className="text-ok">Copied</span>
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" />
                <span>Copy</span>
              </>
            )}
          </button>
        )}
      </div>
      <pre className="overflow-x-auto p-4 font-mono text-[12.5px] leading-[1.6] text-fg-2">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function renderBlocks(
  blocks: MarkdownBlock[],
  currentSlug: string,
  keyPrefix: string,
): ReactNode {
  return blocks.map((block, index) => {
    const key = `${keyPrefix}-${index}`;
    switch (block.type) {
      case "heading": {
        const inner = renderInline(block.content, currentSlug, key);
        if (block.level === 1) {
          return (
            <h1
              key={key}
              id={`doc-${block.id}`}
              className="scroll-mt-6 text-[26px] font-semibold tracking-[-0.025em] leading-[1.25] text-fg"
            >
              {inner}
            </h1>
          );
        }
        if (block.level === 2) {
          return (
            <h2
              key={key}
              id={`doc-${block.id}`}
              className="scroll-mt-6 border-t border-line pt-6 text-[19px] font-semibold tracking-[-0.02em] leading-[1.3] text-fg first:border-t-0 first:pt-0"
            >
              {inner}
            </h2>
          );
        }
        if (block.level === 3) {
          return (
            <h3
              key={key}
              id={`doc-${block.id}`}
              className="scroll-mt-6 pt-2 text-[16px] font-semibold tracking-[-0.015em] leading-[1.35] text-fg"
            >
              {inner}
            </h3>
          );
        }
        if (block.level === 4) {
          return (
            <h4
              key={key}
              id={`doc-${block.id}`}
              className="scroll-mt-6 pt-1 text-[14.5px] font-semibold leading-[1.4] text-fg"
            >
              {inner}
            </h4>
          );
        }
        return (
          <h5
            key={key}
            id={`doc-${block.id}`}
            className="scroll-mt-6 pt-1 text-[14px] font-semibold leading-[1.4] text-fg"
          >
            {inner}
          </h5>
        );
      }

      case "paragraph":
        return (
          <p key={key} className="text-[14.5px] leading-[1.7] text-fg-2">
            {renderInline(block.content, currentSlug, key)}
          </p>
        );

      case "hr":
        return <hr key={key} className="border-line my-2" />;

      case "code":
        return <CodeBlock key={key} id={key} lang={block.lang} code={block.code} />;

      case "blockquote":
        return (
          <blockquote
            key={key}
            className="space-y-2 rounded-xl border border-info-line bg-info-soft/50 px-4 py-3 text-[14px] text-fg-2"
          >
            {renderBlocks(block.blocks, currentSlug, key)}
          </blockquote>
        );

      case "list": {
        const Tag = block.ordered ? "ol" : "ul";
        const listStyle = block.ordered ? "list-decimal" : "list-disc";
        return (
          <Tag
            key={key}
            className={`${listStyle} space-y-2 pl-5 text-[14.5px] leading-[1.65] text-fg-2 marker:text-muted`}
          >
            {block.items.map((item, itemIdx) => (
              <li key={`${key}-${itemIdx}`} className="space-y-2 pl-1">
                <div>{renderInline(item.content, currentSlug, `${key}-${itemIdx}`)}</div>
                {item.children.length > 0 && (
                  <div className="space-y-2">
                    {renderBlocks(item.children, currentSlug, `${key}-${itemIdx}-sub`)}
                  </div>
                )}
              </li>
            ))}
          </Tag>
        );
      }

      case "table":
        return (
          <div key={key} className="overflow-x-auto rounded-xl border border-line bg-surface">
            <table className="w-full border-collapse text-[13.5px] leading-[1.55]">
              <thead>
                <tr className="border-b border-line bg-well">
                  {block.headers.map((cell, cellIdx) => (
                    <th
                      key={`${key}-h-${cellIdx}`}
                      className={`px-3.5 py-2.5 font-semibold text-fg ${ALIGN_CLASS[block.align[cellIdx] ?? "left"]}`}
                    >
                      {renderInline(cell, currentSlug, `${key}-h-${cellIdx}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {block.rows.map((row, rowIdx) => (
                  <tr key={`${key}-r-${rowIdx}`} className="align-top hover:bg-surface-2/40">
                    {row.map((cell, cellIdx) => (
                      <td
                        key={`${key}-r-${rowIdx}-c-${cellIdx}`}
                        className={`px-3.5 py-2.5 text-fg-2 ${ALIGN_CLASS[block.align[cellIdx] ?? "left"]}`}
                      >
                        {renderInline(cell, currentSlug, `${key}-r-${rowIdx}-c-${cellIdx}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );

      case "details":
        return (
          <details
            key={key}
            className="rounded-xl border border-line bg-surface px-4 py-3 text-[14px] text-fg-2"
          >
            <summary className="cursor-pointer font-medium text-fg select-none">
              {renderInline(block.summary, currentSlug, `${key}-sum`)}
            </summary>
            <div className="mt-3 space-y-3 border-t border-line pt-3">
              {renderBlocks(block.blocks, currentSlug, `${key}-body`)}
            </div>
          </details>
        );
    }
  });
}

export function MarkdownView({
  blocks,
  currentSlug,
}: {
  blocks: MarkdownBlock[];
  currentSlug: string;
}) {
  return <article className="space-y-4">{renderBlocks(blocks, currentSlug, currentSlug)}</article>;
}
