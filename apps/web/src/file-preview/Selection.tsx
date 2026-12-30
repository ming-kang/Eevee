import type { Annotation, ProjectId } from "@eevee/protocol";
import { type ReactNode, useRef } from "react";
import { useTextSelection } from "../annotations/use-selection.ts";
import type { FileRef } from "../surfaces/files/tree-model.ts";

function contextText(node: Node, offset: number, before: boolean) {
  const scope = node.parentElement?.closest("[data-rich-text]");
  if (!(node instanceof Text) || !scope) return "";
  const walk = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
  walk.currentNode = node;
  const limit = 60;
  let text = before
    ? node.data.slice(Math.max(0, offset - limit), offset)
    : node.data.slice(offset, offset + limit);
  while (text.length < limit) {
    const other = before ? walk.previousNode() : walk.nextNode();
    if (!(other instanceof Text)) break;
    const left = limit - text.length;
    text = before ? other.data.slice(-left) + text : text + other.data.slice(0, left);
  }
  return text;
}

function selectedText(range: Range, excerpt: string, file: FileRef): Annotation | undefined {
  const first =
    range.startContainer instanceof Element
      ? range.startContainer
      : range.startContainer.parentElement;
  const last =
    range.endContainer instanceof Element ? range.endContainer : range.endContainer.parentElement;
  if (!first?.closest("[data-rich-text]") || !last?.closest("[data-rich-text]")) return;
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
  const root = useRef<HTMLDivElement>(null);
  useTextSelection(projectId, (element, excerpt, range) => {
    if (root.current?.contains(element)) return selectedText(range, excerpt, file);
  });
  return (
    <div className="rich-view panel-stack" role="document" aria-label={file.path} ref={root}>
      {children}
    </div>
  );
}
