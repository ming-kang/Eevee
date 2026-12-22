import type { QuoteContext } from "@eevee/protocol";
import { Minus, Plus } from "lucide-react";
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from "pdfjs-dist";
import { GlobalWorkerOptions, getDocument, TextLayer } from "pdfjs-dist/legacy/build/pdf.mjs";
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
import {
  type CSSProperties,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { FindLine } from "./document-find-core.ts";
import { useI18n } from "./i18n.tsx";
import { PdfData } from "./pdf-data.ts";
import {
  nextZoom,
  PAGE_GAP,
  type PageSize,
  PDF_UNIT,
  pageScale,
  pagesInView,
  pageText,
} from "./pdf-text.ts";
import { readDocumentText } from "./quote-locator.ts";
import { Loading } from "./ui.tsx";

GlobalWorkerOptions.workerSrc = workerUrl;

const MAX_PIXELS = 16_000_000;
const REDRAW_MS = 150;
const DRAWN_AROUND = 1;
const READ_AROUND = 4;
const PUBLISH_EVERY = 25;
const WHEEL_STEP = 20;
const ZOOM_LIMITS = { min: 0.25, max: 6 };

type Destination = string | readonly unknown[];
type PageLink = {
  readonly key: string;
  readonly place: CSSProperties;
  readonly url?: string;
  readonly dest?: Destination;
};

export type PdfFocus = {
  readonly page: number;
  readonly excerpt?: string;
  readonly context?: QuoteContext;
};

async function linksOn(page: PDFPageProxy): Promise<PageLink[]> {
  const viewport = page.getViewport({ scale: 1 });
  const annotations = await page.getAnnotations();
  return annotations.flatMap(({ subtype, id, rect, url, dest }) => {
    if (subtype !== "Link" || (!url && !dest)) return [];
    const [x1 = 0, y1 = 0] = viewport.convertToViewportPoint(rect[0], rect[1]);
    const [x2 = 0, y2 = 0] = viewport.convertToViewportPoint(rect[2], rect[3]);
    return {
      key: String(id),
      ...(url ? { url: String(url) } : { dest }),
      place: {
        left: `${(100 * Math.min(x1, x2)) / viewport.width}%`,
        top: `${(100 * Math.min(y1, y2)) / viewport.height}%`,
        width: `${(100 * Math.abs(x2 - x1)) / viewport.width}%`,
        height: `${(100 * Math.abs(y2 - y1)) / viewport.height}%`,
      },
    };
  });
}

async function placeOf(pdf: PDFDocumentProxy, dest: Destination) {
  const target = typeof dest === "string" ? await pdf.getDestination(dest) : dest;
  const [ref, fit, ...at] = target ?? [];
  if (ref === undefined) return;
  const index =
    typeof ref === "number"
      ? ref
      : await pdf.getPageIndex(ref as Parameters<typeof pdf.getPageIndex>[0]);
  const page = await pdf.getPage(index + 1);
  const viewport = page.getViewport({ scale: 1 });
  const kind = (fit as { readonly name?: string } | undefined)?.name;
  const top = kind === "XYZ" ? at[1] : kind === "FitH" || kind === "FitBH" ? at[0] : undefined;
  const y = typeof top === "number" ? viewport.convertToViewportPoint(0, top)[1] : 0;
  return { page: index + 1, at: Math.max(0, Math.min(1, (y ?? 0) / viewport.height)) };
}

const PdfPage = memo(function PdfPage({
  pdf,
  number,
  size: { width, height },
  scale,
  drawn,
  read,
  measured,
  opened,
  follow,
}: {
  pdf: PDFDocumentProxy;
  number: number;
  size: PageSize;
  scale: number;
  drawn: boolean;
  read: boolean;
  measured: (number: number, size: PageSize) => void;
  opened: (number: number, text: HTMLElement) => void;
  follow: (dest: Destination) => void;
}) {
  const { t } = useI18n();
  const picture = useRef<HTMLDivElement>(null);
  const words = useRef<HTMLDivElement>(null);
  const [page, setPage] = useState<PDFPageProxy>();
  const [links, setLinks] = useState<readonly PageLink[]>([]);

  useEffect(() => {
    if (!read) return;
    let live = true;
    pdf.getPage(number).then(
      async (page) => {
        if (!live) return;
        const { width, height } = page.getViewport({ scale: 1 });
        measured(number, { width, height });
        setPage(page);
        const links = await linksOn(page);
        if (live) setLinks(links);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [pdf, number, read, measured]);

  useEffect(() => {
    const host = picture.current;
    if (!host || !page) return;
    if (!drawn) {
      host.replaceChildren();
      page.cleanup();
      return;
    }
    let task: RenderTask | undefined;
    const timer = setTimeout(
      () => {
        const canvas = document.createElement("canvas");
        const density = Math.min(
          window.devicePixelRatio || 1,
          Math.sqrt(MAX_PIXELS / (width * height)) / scale,
        );
        const viewport = page.getViewport({ scale: scale * density });
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        task = page.render({ canvas, viewport });
        task.promise.then(
          () => host.replaceChildren(canvas),
          () => {},
        );
      },
      host.firstChild ? REDRAW_MS : 0,
    );
    return () => {
      clearTimeout(timer);
      task?.cancel();
    };
  }, [page, drawn, scale, width, height]);

  useEffect(() => {
    const host = words.current;
    if (!host || !page) return;
    delete host.dataset.ready;
    host.replaceChildren();
    if (!read) return;
    let layer: TextLayer | undefined;
    let live = true;
    async function write(page: PDFPageProxy, host: HTMLElement) {
      const content = await page.getTextContent();
      if (!live) return;
      // pdf.js measures in the page's own language, and that decides which font "sans-serif" is.
      host.lang = content.lang || "und";
      layer = new TextLayer({
        textContentSource: content,
        container: host,
        viewport: page.getViewport({ scale: 1 }),
      });
      await layer.render();
      if (!live) return;
      const end = document.createElement("div");
      end.className = "pdf-end";
      host.append(end);
      host.dataset.ready = "";
      opened(number, host);
    }
    write(page, host).catch(() => {});
    return () => {
      live = false;
      layer?.cancel();
    };
  }, [page, read, number, opened]);

  return (
    <section
      className="pdf-page"
      aria-label={t("Page {page}", { page: number })}
      data-line={number}
      data-lines={`${number}-${number}`}
      style={
        {
          width: Math.floor(width * scale),
          height: Math.floor(height * scale),
          marginBottom: PAGE_GAP,
          "--total-scale-factor": scale,
        } as CSSProperties
      }
    >
      <div ref={picture} className="pdf-picture" />
      <div ref={words} className="pdf-text" />
      {read &&
        links.map(({ key, place, url, dest }) =>
          url ? (
            <a
              key={key}
              className="pdf-link"
              style={place}
              href={url}
              title={url}
              target="_blank"
              rel="noopener noreferrer"
            >
              <span className="sr-only">{url}</span>
            </a>
          ) : (
            dest && (
              <button
                key={key}
                type="button"
                className="pdf-link"
                style={place}
                aria-label={t("Go to the linked place")}
                onClick={() => follow(dest)}
              />
            )
          ),
        )}
    </section>
  );
});

export function PdfView({
  url,
  focus,
  searching,
  found,
  publish,
  ready,
  failed,
}: {
  url: string;
  focus?: PdfFocus;
  searching: boolean;
  found?: { readonly start: number };
  publish: (pages: readonly FindLine[]) => void;
  ready: () => void;
  failed: () => void;
}) {
  const { t } = useI18n();
  const scroller = useRef<HTMLDivElement>(null);
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const [sizes, setSizes] = useState<readonly PageSize[]>([]);
  const [zoom, setZoom] = useState<number>();
  const [room, setRoom] = useState(0);
  const [view, setView] = useState({ first: 1, last: 1, current: 1 });
  const [typed, setTyped] = useState<string>();
  const [selecting, setSelecting] = useState(false);
  const place = useRef({ page: 1, at: -1, across: 0.5 });
  const sought = useRef<PdfFocus>(undefined);
  const report = useRef({ ready, failed });
  report.current = { ready, failed };

  useEffect(() => {
    let live = true;
    let shown = false;
    const task = getDocument({ url, BinaryDataFactory: PdfData });
    task.promise
      .then(async (pdf) => {
        const page = await pdf.getPage(1);
        if (!live) return;
        const { width, height } = page.getViewport({ scale: 1 });
        shown = true;
        setSizes(Array.from({ length: pdf.numPages }, () => ({ width, height })));
        setPdf(pdf);
        report.current.ready();
      })
      .catch(() => live && report.current.failed());
    return () => {
      live = false;
      if (!shown) void task.destroy();
    };
  }, [url]);
  useEffect(() => () => void pdf?.loadingTask.destroy(), [pdf]);

  const scales = useMemo(
    () => (room ? sizes.map((size) => pageScale(zoom, size, room)) : []),
    [sizes, zoom, room],
  );
  const heights = useMemo(
    () => sizes.map(({ height }, index) => Math.floor(height * (scales[index] ?? PDF_UNIT))),
    [sizes, scales],
  );
  const tops = useMemo(() => {
    let at = PAGE_GAP;
    return heights.map((height) => {
      const top = at;
      at += height + PAGE_GAP;
      return top;
    });
  }, [heights]);

  const look = useCallback(() => {
    const node = scroller.current;
    if (!node?.clientHeight) return;
    const { scrollTop, scrollLeft, scrollWidth, clientHeight, clientWidth } = node;
    const { first, last } = pagesInView(heights, scrollTop, clientHeight);
    const middle = pagesInView(heights, scrollTop + clientHeight * 0.4, 0).first;
    place.current = {
      page: first,
      at: (scrollTop - (tops[first - 1] ?? 0)) / (heights[first - 1] || 1),
      across: scrollWidth > clientWidth ? scrollLeft / (scrollWidth - clientWidth) : 0.5,
    };
    setView((known) =>
      known.first === first && known.last === last && known.current === middle
        ? known
        : { first, last, current: middle },
    );
  }, [heights, tops]);

  const settle = useCallback(() => {
    const node = scroller.current;
    if (!node?.clientHeight || !heights.length) return;
    const { page, at, across } = place.current;
    const index = Math.min(page, heights.length) - 1;
    node.scrollTop = (tops[index] ?? 0) + at * (heights[index] ?? 0);
    node.scrollLeft = across * (node.scrollWidth - node.clientWidth);
    look();
  }, [heights, tops, look]);
  useLayoutEffect(settle, [settle]);

  const settled = useRef(settle);
  settled.current = settle;
  const goTo = useCallback((page: number, at = 0) => {
    const height = scroller.current?.clientHeight ?? 0;
    place.current = { ...place.current, page, at: at || -PAGE_GAP / 2 / Math.max(1, height) };
    settled.current();
  }, []);

  useEffect(() => {
    const node = scroller.current;
    if (!node) return;
    const resized = new ResizeObserver(() => {
      if (node.clientWidth) setRoom(node.clientWidth - 2 * PAGE_GAP);
      if (node.clientHeight) settled.current();
    });
    resized.observe(node);
    return () => resized.disconnect();
  }, []);

  const shownZoom = (scales[view.current - 1] ?? PDF_UNIT) / PDF_UNIT;
  const wheelZoom = useRef(shownZoom);
  wheelZoom.current = shownZoom;
  useEffect(() => {
    const node = scroller.current;
    if (!node) return;
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const turn = Math.max(-WHEEL_STEP, Math.min(WHEEL_STEP, event.deltaY));
      const wanted = wheelZoom.current * Math.exp(-turn * 0.01);
      setZoom(Math.max(ZOOM_LIMITS.min, Math.min(ZOOM_LIMITS.max, wanted)));
    };
    node.addEventListener("wheel", wheel, { passive: false });
    return () => node.removeEventListener("wheel", wheel);
  }, []);

  useEffect(() => {
    if (!selecting) return;
    const done = () => setSelecting(false);
    const events = ["pointerup", "pointercancel", "blur"] as const;
    for (const event of events) window.addEventListener(event, done);
    return () => {
      for (const event of events) window.removeEventListener(event, done);
    };
  }, [selecting]);

  const measured = useCallback((number: number, { width, height }: PageSize) => {
    setSizes((known) => {
      const old = known[number - 1];
      if (!old || (old.width === width && old.height === height)) return known;
      return known.with(number - 1, { width, height });
    });
  }, []);

  const opened = useCallback((number: number, text: HTMLElement) => {
    const node = scroller.current;
    const wanted = sought.current;
    if (!node || wanted?.page !== number) return;
    sought.current = undefined;
    const { excerpt, context } = wanted;
    const range = excerpt && readDocumentText(text).find({ excerpt, context });
    if (!range) return;
    const box = node.getBoundingClientRect();
    node.scrollTop += range.getBoundingClientRect().top - box.top - box.height / 3;
  }, []);

  const placed = room > 0;
  useEffect(() => {
    if (!pdf || !focus || !placed) return;
    const page = Math.min(focus.page, pdf.numPages);
    sought.current = { ...focus, page };
    goTo(page);
    const text = scroller.current?.querySelector<HTMLElement>(
      `[data-line="${page}"] > .pdf-text[data-ready]`,
    );
    if (text) opened(page, text);
  }, [pdf, focus, placed, goTo, opened]);

  const inView = useRef(view);
  inView.current = view;
  useEffect(() => {
    if (!found) return;
    const { first, last } = inView.current;
    if (found.start < first || found.start > last) goTo(found.start);
  }, [found, goTo]);

  useEffect(() => {
    if (!pdf || !searching) return;
    let live = true;
    async function read(pdf: PDFDocumentProxy) {
      const pages: FindLine[] = [];
      for (let number = 1; live && number <= pdf.numPages; number += 1) {
        const page = await pdf.getPage(number);
        const { items } = await page.getTextContent();
        pages.push({ line: number, text: pageText(items.filter((item) => "str" in item)) });
        if (live && (number % PUBLISH_EVERY === 0 || number === pdf.numPages)) publish([...pages]);
      }
    }
    read(pdf).catch(() => {});
    return () => {
      live = false;
    };
  }, [pdf, searching, publish]);

  const follow = useCallback(
    (dest: Destination) => {
      if (!pdf) return;
      placeOf(pdf, dest).then(
        (place) => place && goTo(place.page, place.at),
        () => {},
      );
    },
    [pdf, goTo],
  );

  return (
    <div className="pdf-view">
      <div
        ref={scroller}
        className="scroll pdf-pages"
        data-selecting={selecting || undefined}
        style={{ paddingTop: PAGE_GAP }}
        onScroll={look}
        onPointerDown={({ target }) =>
          setSelecting(target instanceof Element && target.closest(".pdf-text") !== null)
        }
      >
        {pdf && scales.length > 0 ? (
          sizes.map((size, index) => {
            const number = index + 1;
            const away = Math.max(view.first - number, number - view.last, 0);
            return (
              <PdfPage
                // biome-ignore lint/suspicious/noArrayIndexKey: a page is its position.
                key={index}
                pdf={pdf}
                number={number}
                size={size}
                scale={scales[index] ?? PDF_UNIT}
                drawn={away <= DRAWN_AROUND}
                read={away <= READ_AROUND}
                measured={measured}
                opened={opened}
                follow={follow}
              />
            );
          })
        ) : (
          <Loading />
        )}
      </div>
      {pdf && (
        <>
          <form
            className="pdf-place"
            onSubmit={(event) => {
              event.preventDefault();
              const page = Number(typed);
              if (Number.isInteger(page) && page >= 1) goTo(Math.min(page, pdf.numPages));
              setTyped(undefined);
            }}
          >
            <input
              name="page"
              inputMode="numeric"
              autoComplete="off"
              aria-label={t("Go to page")}
              title={t("Go to page")}
              style={{ width: `${String(pdf.numPages).length + 1.5}ch` }}
              value={typed ?? view.current}
              onFocus={(event) => event.currentTarget.select()}
              onChange={(event) => setTyped(event.currentTarget.value)}
              onBlur={() => setTyped(undefined)}
            />
            <span>/ {pdf.numPages}</span>
          </form>
          <fieldset className="image-zoom" aria-label={t("Page zoom")}>
            <button
              className="icon"
              type="button"
              disabled={shownZoom <= ZOOM_LIMITS.min}
              title={t("Zoom out")}
              aria-label={t("Zoom out")}
              onClick={() => setZoom(nextZoom(shownZoom, -1))}
            >
              <Minus />
            </button>
            <button
              className="tab"
              type="button"
              aria-pressed={zoom === undefined}
              title={t("Fit page")}
              aria-label={t("Fit page")}
              onClick={() => setZoom(undefined)}
            >
              {Math.round(shownZoom * 100)}%
            </button>
            <button
              className="icon"
              type="button"
              disabled={shownZoom >= ZOOM_LIMITS.max}
              title={t("Zoom in")}
              aria-label={t("Zoom in")}
              onClick={() => setZoom(nextZoom(shownZoom, 1))}
            >
              <Plus />
            </button>
          </fieldset>
        </>
      )}
    </div>
  );
}
