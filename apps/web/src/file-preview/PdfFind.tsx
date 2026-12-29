import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQuery } from "../lib/use-query.ts";
import { useLabels } from "../surfaces/files/labels.ts";
import { IconButton } from "../ui/index.ts";
import { usePreviewLabels } from "./labels.ts";
import { pageText } from "./pdf-layout.ts";

export function PdfFind({ pdf, jump }: { pdf: PDFDocumentProxy; jump: (page: number) => void }) {
  const t = useLabels();
  const preview = usePreviewLabels();
  const trigger = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [index, setIndex] = useState(-1);
  const query = text.trim().toLowerCase();
  const { data, loading, error } = useQuery(query, open && !!query, async (signal) => {
    const matches: number[] = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      signal.throwIfAborted();
      const page = await pdf.getPage(i);
      signal.throwIfAborted();
      const { items } = await page.getTextContent();
      if (
        pageText(items.filter((item) => "str" in item))
          .toLowerCase()
          .includes(query)
      )
        matches.push(i);
    }
    return matches;
  });
  const pages = data ?? [];
  const move = (by: number) => {
    if (!pages.length) return;
    const next = (Math.max(by < 0 ? 0 : -1, index) + by + pages.length) % pages.length;
    const page = pages[next];
    if (page) {
      setIndex(next);
      jump(page);
    }
  };
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  useLayoutEffect(() => {
    if (open) input.current?.select();
  }, [open]);
  useEffect(() => {
    function find(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.key.toLowerCase() !== "f" ||
        !(event.ctrlKey || event.metaKey) ||
        event.altKey ||
        event.shiftKey
      )
        return;
      if (
        event.target instanceof Element &&
        event.target !== document.body &&
        !event.target.closest(".fp-document")
      )
        return;
      event.preventDefault();
      setOpen(true);
      input.current?.select();
    }
    window.addEventListener("keydown", find);
    return () => window.removeEventListener("keydown", find);
  }, []);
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
        <div className="rich-search fp-find">
          <input
            ref={input}
            aria-label={preview.searchPages}
            placeholder={preview.searchPages}
            value={text}
            onChange={(event) => {
              setText(event.currentTarget.value);
              setIndex(-1);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Enter") move(event.shiftKey ? -1 : 1);
              else if (event.key === "Escape") close();
              else return;
              event.preventDefault();
            }}
          />
          <span role="status">
            {error ? t.readError : loading ? preview.searching : `${index + 1} / ${pages.length}`}
          </span>
          <IconButton size="sm" title={t.prev} onClick={() => move(-1)} disabled={!pages.length}>
            <ChevronUp size={15} />
          </IconButton>
          <IconButton size="sm" title={t.next} onClick={() => move(1)} disabled={!pages.length}>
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
