import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQuery } from "../lib/use-query.ts";
import { useAction } from "../lib/workbench-actions.ts";
import { useLabels } from "../surfaces/files/labels.ts";
import { IconButton } from "../ui/index.ts";
import { usePreviewLabels } from "./labels.ts";
import { pageMatch, type TextMatch } from "./pdf-layout.ts";

export type PageMatch = TextMatch & { page: number };

export function PdfFind({
  pdf,
  reveal,
}: {
  pdf: PDFDocumentProxy;
  reveal: (hit?: PageMatch) => void;
}) {
  const t = useLabels();
  const preview = usePreviewLabels();
  const trigger = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [index, setIndex] = useState(0);
  const query = text.trim();
  const [term, setTerm] = useState("");
  useEffect(() => {
    if (!query || !open) return;
    const timer = setTimeout(() => setTerm(query), 180);
    return () => clearTimeout(timer);
  }, [open, query]);
  const active = open && !!query && term === query;
  const { data, loading, error } = useQuery(term, active, async (signal) => {
    const matches: PageMatch[] = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      signal.throwIfAborted();
      const page = await pdf.getPage(i);
      signal.throwIfAborted();
      const { items } = await page.getTextContent();
      signal.throwIfAborted();
      const match = pageMatch(
        items.filter((item) => "str" in item),
        term,
      );
      if (match) matches.push({ page: i, ...match });
    }
    return matches;
  });
  const pages = active ? data : undefined;
  const count = pages?.length ?? 0;
  const current = pages?.[index];
  useEffect(() => {
    reveal(current);
  }, [current, reveal]);
  const move = (by: number) => {
    if (!count) return;
    if (count === 1) reveal(current);
    else setIndex((old) => (old + by + count) % count);
  };
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  useLayoutEffect(() => {
    if (open) input.current?.select();
  }, [open]);
  useAction("find-file-content", (event) => {
    event.preventDefault();
    setOpen(true);
    input.current?.focus();
    input.current?.select();
  });
  return (
    <>
      <IconButton
        ref={trigger}
        size="sm"
        title={t.find}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Search size={15} />
      </IconButton>
      {open && (
        <div
          role="toolbar"
          aria-label={preview.searchPages}
          className="rich-search fp-find"
          onKeyDown={(event) => {
            if (event.key === "Escape" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              close();
            }
          }}
        >
          <input
            ref={input}
            aria-label={preview.searchPages}
            placeholder={preview.searchPages}
            value={text}
            onChange={(event) => {
              setText(event.currentTarget.value);
              setIndex(0);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.key !== "Enter") return;
              move(event.shiftKey ? -1 : 1);
              event.preventDefault();
            }}
          />
          <span role="status">
            {!query
              ? null
              : !active || loading
                ? preview.searching
                : error
                  ? t.readError
                  : count
                    ? `${index + 1} / ${count}`
                    : preview.noPages}
          </span>
          <IconButton size="sm" title={t.prev} onClick={() => move(-1)} disabled={!count}>
            <ChevronUp size={15} />
          </IconButton>
          <IconButton size="sm" title={t.next} onClick={() => move(1)} disabled={!count}>
            <ChevronDown size={15} />
          </IconButton>
          <IconButton size="sm" title={t.close} onClick={close}>
            <X size={15} />
          </IconButton>
        </div>
      )}
    </>
  );
}
