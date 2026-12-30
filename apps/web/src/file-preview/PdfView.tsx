import type { PDFDocumentProxy } from "pdfjs-dist";
import { GlobalWorkerOptions, getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useScrollMemory } from "../lib/scroll-memory.ts";
import { useQuery } from "../lib/use-query.ts";
import { getRoute, navigate, useRoute } from "../router-store.ts";
import { Spinner } from "../ui/index.ts";
import type { Fallback } from "./FilePreview.tsx";
import { usePreviewLabels } from "./labels.ts";
import { PreviewLimit } from "./limits.ts";
import { type PageMatch, PdfFind } from "./PdfFind.tsx";
import { PdfPage } from "./PdfPage.tsx";
import { PdfData } from "./pdf-data.ts";
import {
  MAX_ZOOM,
  MIN_ZOOM,
  PAGE_GAP,
  type PageSize,
  PDF_UNIT,
  pageAt,
  pageLayout,
  type TextMatch,
  visible,
} from "./pdf-layout.ts";
import { Zoom } from "./Zoom.tsx";
import "./pdf.css";

GlobalWorkerOptions.workerSrc = workerUrl;

export default function PdfView({ src, fallback }: { src: string; fallback: Fallback }) {
  const { data, error } = useQuery(src, true, async (signal) => {
    const task = getDocument({
      url: src,
      BinaryDataFactory: PdfData,
      useWorkerFetch: false,
      disableStream: true,
      disableAutoFetch: true,
      rangeChunkSize: 256 * 1024,
      maxImageSize: 32_000_000,
      enableXfa: false,
    });
    const destroy = () => void task.destroy().catch(() => {});
    signal.addEventListener("abort", destroy, { once: true });
    try {
      const pdf = await task.promise;
      if (pdf.numPages > 20_000) throw new PreviewLimit("complex");
      const first = await pdf.getPage(1);
      const { width, height } = first.getViewport({ scale: 1 });
      return { pdf, first: { width, height } };
    } catch (error) {
      signal.removeEventListener("abort", destroy);
      if (!signal.aborted) destroy();
      throw error;
    }
  });
  if (error !== undefined) return fallback(error);
  if (!data)
    return (
      <div className="fp-loading">
        <Spinner />
      </div>
    );
  return <Pages src={src} {...data} />;
}

function Pages({ src, pdf, first }: { src: string; pdf: PDFDocumentProxy; first: PageSize }) {
  const t = usePreviewLabels();
  const node = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState({ width: 0, height: 0 });
  const [sizes, setSizes] = useState(() => Array.from({ length: pdf.numPages }, () => first));
  const [zoom, setZoom] = useState<number>();
  const [typed, setTyped] = useState<string>();
  const [view, setView] = useState({ first: 0, current: 0, end: 2 });
  const anchor = useRef({ index: 0, y: 0, x: 0.5 });
  const route = useRoute();
  const { page } = route;
  const ready = room.width > 0;
  const { pages, height } = useMemo(
    () => pageLayout(sizes, room.width, zoom),
    [sizes, room.width, zoom],
  );
  const width = useMemo(
    () => pages.reduce((largest, box) => Math.max(largest, box.width + 2 * PAGE_GAP), 0),
    [pages],
  );
  const scale = (pages[view.current]?.scale ?? PDF_UNIT) / PDF_UNIT;
  const measure = useCallback((number: number, size: PageSize) => {
    setSizes((previous) => {
      const old = previous[number - 1];
      if (old?.width === size.width && old.height === size.height) return previous;
      return previous.with(number - 1, size);
    });
  }, []);
  const record = useCallback(() => {
    const root = node.current;
    if (!root?.clientHeight) return;
    const { scrollTop, scrollLeft, clientHeight, clientWidth, scrollWidth } = root;
    const index = pageAt(pages, scrollTop);
    const box = pages[index];
    if (!box) return;
    anchor.current = {
      index,
      y: (scrollTop - box.top) / box.height,
      x: clientWidth < scrollWidth ? scrollLeft / (scrollWidth - clientWidth) : 0.5,
    };
    const next = visible(pages, scrollTop, clientHeight);
    setView((old) =>
      old.first === next.first && old.current === next.current && old.end === next.end ? old : next,
    );
  }, [pages]);
  useLayoutEffect(() => {
    const root = node.current;
    if (!root) return;
    const resize = () => setRoom({ width: root.clientWidth, height: root.clientHeight });
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(root);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const root = node.current;
    const { index, x, y } = anchor.current;
    const box = pages[index];
    if (!root || !box || !ready) return;
    root.scrollTop = box.top + box.height * y;
    root.scrollLeft = Math.round(x * (root.scrollWidth - root.clientWidth));
  }, [pages, ready]);
  useScrollMemory(src, node, ready);
  const scrollToPage = useCallback(
    (number: number) => {
      const root = node.current;
      const box = pages[Math.min(number, pdf.numPages) - 1];
      if (box && root) root.scrollTop = box.top - PAGE_GAP;
    },
    [pages, pdf],
  );
  const latest = useRef(scrollToPage);
  latest.current = scrollToPage;
  useLayoutEffect(() => {
    if (page && ready) latest.current(page);
  }, [page, ready]);
  useLayoutEffect(() => {
    if (ready && room.height > 0) record();
  }, [ready, record, room.height]);
  const jump = useCallback((number: number) => {
    const route = getRoute();
    if (route.view !== "file") return;
    if (route.page === number) latest.current(number);
    else navigate({ ...route, mode: "preview", page: number, line: undefined });
  }, []);
  const [hit, setHit] = useState<PageMatch>();
  const pending = useRef<TextMatch | undefined>(undefined);
  const locate = useCallback((match: TextMatch, range: Range) => {
    const root = node.current;
    if (!root || match !== pending.current) return;
    pending.current = undefined;
    const rect = range.getBoundingClientRect();
    const bounds = root.getBoundingClientRect();
    root.scrollTop += rect.top - bounds.top - root.clientHeight * 0.35;
    root.scrollLeft += rect.left - bounds.left - root.clientWidth / 3;
  }, []);
  const reveal = useCallback((result?: PageMatch) => {
    const next = result && { ...result };
    pending.current = next;
    setHit(next);
    if (result) latest.current(result.page);
  }, []);
  const adjust = useCallback(
    (factor: number) =>
      setZoom((current) => Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, (current ?? scale) * factor))),
    [scale],
  );
  useEffect(() => {
    const root = node.current;
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      adjust(Math.exp(-Math.max(-20, Math.min(20, event.deltaY)) * 0.01));
    };
    root?.addEventListener("wheel", wheel, { passive: false });
    return () => root?.removeEventListener("wheel", wheel);
  }, [adjust]);
  return (
    <>
      <div
        className="rich-pages panel-scroll"
        ref={node}
        onScroll={({ currentTarget }) => {
          record();
          if (!page || getRoute() !== route || route.view !== "file") return;
          const target = pages[Math.min(page, pdf.numPages) - 1];
          if (!target) return;
          const top = Math.min(
            target.top - PAGE_GAP,
            currentTarget.scrollHeight - currentTarget.clientHeight,
          );
          if (Math.abs(currentTarget.scrollTop - top) > PAGE_GAP)
            navigate({ ...route, page: undefined }, { replace: true });
        }}
      >
        {ready && (
          <div style={{ width: Math.max(room.width, width), height }}>
            {pages.slice(view.first, view.end).map((box) => (
              <PdfPage
                key={box.number}
                pdf={pdf}
                measure={measure}
                jump={jump}
                box={box}
                reveal={locate}
                match={hit?.page === box.number ? hit : undefined}
              />
            ))}
          </div>
        )}
      </div>
      <div className="rich-controls">
        <form
          className="rich-go"
          onSubmit={(event) => {
            event.preventDefault();
            const value = Number(typed);
            if (Number.isSafeInteger(value) && value > 0) jump(Math.min(pdf.numPages, value));
            setTyped(undefined);
          }}
        >
          <input
            inputMode="numeric"
            autoComplete="off"
            aria-label={t.goTo}
            title={t.goTo}
            style={{ width: `${String(pdf.numPages).length + 2.5}ch` }}
            value={typed ?? (page ? Math.min(page, pdf.numPages) : view.current + 1)}
            onChange={(event) => setTyped(event.currentTarget.value)}
            onFocus={(event) => event.currentTarget.select()}
            onBlur={() => setTyped(undefined)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                setTyped(undefined);
                event.currentTarget.blur();
              }
            }}
          />
          <span>/ {pdf.numPages}</span>
        </form>
        <Zoom
          min={MIN_ZOOM}
          max={MAX_ZOOM}
          scale={scale}
          zoom={adjust}
          fit={() => setZoom(undefined)}
        />
        <PdfFind pdf={pdf} reveal={reveal} />
      </div>
    </>
  );
}
