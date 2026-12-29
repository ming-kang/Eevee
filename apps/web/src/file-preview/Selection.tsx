import type { Annotation, ProjectId } from "@eevee/protocol";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { QuoteBar } from "../surfaces/files/QuoteBar.tsx";
import type { FileRef } from "../surfaces/files/tree-model.ts";

function contextText(node: Node, offset: number, before: boolean) {
  const scope = node.parentElement?.closest("[data-rich-text]");
  if (!(node instanceof Text) || !scope) return "";
  const walk = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
  walk.currentNode = node;
  let text = before ? node.data.slice(0, offset) : node.data.slice(offset);
  while (text.length < 60) {
    const other = before ? walk.previousNode() : walk.nextNode();
    if (!(other instanceof Text)) break;
    text = before ? other.data + text : text + other.data;
  }
  return before ? text.slice(-60) : text.slice(0, 60);
}

function selectedText(root: HTMLElement, file: FileRef): Annotation | undefined {
  const selection = window.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer)) return;
  const first = range.startContainer.parentElement;
  const last = range.endContainer.parentElement;
  if (!first?.closest("[data-rich-text]") || !last?.closest("[data-rich-text]")) return;
  const excerpt = selection.toString().trim();
  if (!excerpt) return;
  const page = Number(first.closest<HTMLElement>("[data-page]")?.dataset.page);
  const start = Number(first.closest<HTMLElement>("[data-start]")?.dataset.start);
  const end = Number(last.closest<HTMLElement>("[data-end]")?.dataset.end);
  return {
    excerpt,
    source: {
      kind: "file",
      ...file,
      ...(page && { page }),
      ...(start && end && { start, end }),
      context: {
        before: contextText(range.startContainer, range.startOffset, true),
        after: contextText(range.endContainer, range.endOffset, false),
      },
    },
  };
}

export function Selection({
  projectId,
  file,
  children,
}: {
  projectId: ProjectId;
  file: FileRef;
  children: ReactNode;
}) {
  const [item, setItem] = useState<Annotation>();
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!item) return;
    const changed = () => setItem(undefined);
    document.addEventListener("selectionchange", changed);
    return () => document.removeEventListener("selectionchange", changed);
  }, [item]);
  const select = () => setItem(root.current ? selectedText(root.current, file) : undefined);
  return (
    <div
      className="rich-view panel-stack"
      role="document"
      aria-label={file.path}
      ref={root}
      onPointerUp={select}
      onKeyUp={select}
    >
      {children}
      {item && (
        <QuoteBar
          projectId={projectId}
          item={item}
          clear={() => {
            window.getSelection()?.removeAllRanges();
            setItem(undefined);
          }}
        />
      )}
    </div>
  );
}
