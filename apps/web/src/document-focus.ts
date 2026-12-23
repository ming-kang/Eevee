import { useMemo } from "react";
import type { PreviewMode } from "./document-preview.ts";
import { resolveFileFocus } from "./document-quote.ts";
import { linkedPage } from "./pdf-text.ts";

export function useDocumentFocus(view: PreviewMode, content: string | undefined) {
  const { mode } = view;
  const target = useMemo(() => view.focus && { ...view.focus, visit: view.visit }, [view]);
  const resolution = useMemo(() => {
    if (!target || target.revision === "HEAD" || mode !== "file" || content === undefined) return;
    return resolveFileFocus(content, target);
  }, [target, content, mode]);
  const { start, end } = resolution?.kind === "match" ? resolution : {};
  const range = useMemo(
    () => (start && end ? { start, end, visit: view.visit } : undefined),
    [start, end, view],
  );
  const heading = mode === "file" ? target?.heading : undefined;
  const jump = useMemo(
    () => (heading === undefined ? undefined : { heading, visit: target }),
    [heading, target],
  );
  const page = useMemo(() => {
    const page = target?.page ?? linkedPage(target?.heading);
    if (!page) return;
    return { page, excerpt: target?.excerpt, context: target?.context };
  }, [target]);
  return { target, range, jump, page, changed: resolution?.kind === "changed" };
}

export type DocumentFocus = ReturnType<typeof useDocumentFocus>;
