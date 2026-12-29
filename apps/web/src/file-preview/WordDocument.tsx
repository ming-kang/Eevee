import { ListTree } from "lucide-react";
import { createElement, type ReactNode, useMemo, useRef } from "react";
import { useScrollMemory } from "../lib/scroll-memory.ts";
import { ImageGallery } from "../render/ImageGallery.tsx";
import { useLabels } from "../surfaces/files/labels.ts";
import { EmptyState, MenuButton } from "../ui/index.ts";
import { usePreviewLabels } from "./labels.ts";
import { PreviewLimit } from "./limits.ts";
import { wordElement } from "./word.ts";

function wordTree(content: string) {
  const template = document.createElement("template");
  template.innerHTML = content;
  const headings: string[] = [];
  let budget = 100_000;
  function children(node: Node, depth: number): ReactNode[] {
    if (depth > 100) throw new PreviewLimit("complex");
    return Array.from(node.childNodes, (child) => {
      const key = --budget;
      if (key < 0) throw new PreviewLimit("complex");
      if (child instanceof Text) return child.data;
      if (!(child instanceof Element)) return null;
      const item = wordElement(child.localName, (name) => child.getAttribute(name));
      switch (item.kind) {
        case "unwrap":
          return children(child, depth + 1);
        case "text":
          return item.alt;
        case "image":
          return (
            <ImageGallery
              key={key}
              className="md-inline-image"
              images={[{ src: item.src, name: item.alt || "Word" }]}
            />
          );
        case "anchor":
          return (
            <a
              key={key}
              id={item.id}
              href={item.href}
              onClick={(event) => {
                event.preventDefault();
                event.currentTarget
                  .closest("article")
                  ?.querySelector(`#${CSS.escape(item.href.slice(1))}`)
                  ?.scrollIntoView();
              }}
            >
              {children(child, depth + 1)}
            </a>
          );
        case "external":
          return (
            <a key={key} id={item.id} href={item.url} target="_blank" rel="noopener noreferrer">
              {children(child, depth + 1)}
            </a>
          );
        case "tag": {
          const { kind, tag, ...attributes } = item;
          const heading = /^h[1-6]$/.test(tag) ? headings.push(child.textContent ?? "") : undefined;
          const element = createElement(
            tag,
            { key, ...attributes, "data-heading": heading },
            tag === "br" ? undefined : children(child, depth + 1),
          );
          return tag === "table" ? (
            <div key={key} className="rich-word-table">
              {element}
            </div>
          ) : (
            element
          );
        }
        default:
          return null;
      }
    });
  }
  return { nodes: children(template.content, 0), headings };
}

export function WordDocument({ content, url }: { content: string; url: string }) {
  const { nodes, headings } = useMemo(() => wordTree(content), [content]);
  const root = useRef<HTMLDivElement>(null);
  useScrollMemory(url, root);
  const t = useLabels();
  const preview = usePreviewLabels();
  if (!nodes.length) return <EmptyState title={preview.empty} />;
  return (
    <>
      <div className="panel-scroll" ref={root}>
        <article className="rich-word fp-sheet" data-rich-text="">
          {nodes}
        </article>
      </div>
      {headings.length > 1 && (
        <div className="rich-outline">
          <MenuButton
            label={t.outline}
            items={headings.map((label, index) => ({
              label: `${index + 1} · ${label}`,
              onSelect: () =>
                root.current?.querySelector(`[data-heading="${index + 1}"]`)?.scrollIntoView(),
            }))}
          >
            <ListTree size={16} />
          </MenuButton>
        </div>
      )}
    </>
  );
}
