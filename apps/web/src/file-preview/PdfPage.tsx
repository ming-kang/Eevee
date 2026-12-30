import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from "pdfjs-dist";
import { TextLayer } from "pdfjs-dist/legacy/build/pdf.mjs";
import { type CSSProperties, memo, useEffect, useRef, useState } from "react";
import { useQuery } from "../lib/use-query.ts";
import { ErrorBanner } from "../ui/index.ts";
import { usePreviewLabels } from "./labels.ts";
import type { PageBox, PageSize, TextMatch } from "./pdf-layout.ts";
import { externalLink } from "./word.ts";

type Destination = string | unknown[];

type Link = { key: string; style: CSSProperties; url?: string; target?: Destination };

async function pageLinks(page: PDFPageProxy): Promise<Link[]> {
  const viewport = page.getViewport({ scale: 1 });
  const links = await page.getAnnotations();
  return links.flatMap(({ subtype, id, rect, url, dest }) => {
    if (subtype !== "Link" || !Array.isArray(rect)) return [];
    const safe = typeof url === "string" ? externalLink(url) : undefined;
    if (!safe && !dest) return [];
    const [x1 = 0, y1 = 0] = viewport.convertToViewportPoint(rect[0], rect[1]);
    const [x2 = 0, y2 = 0] = viewport.convertToViewportPoint(rect[2], rect[3]);
    return {
      key: String(id),
      url: safe,
      target: dest,
      style: {
        left: `${(100 * Math.min(x1, x2)) / viewport.width}%`,
        top: `${(100 * Math.min(y1, y2)) / viewport.height}%`,
        width: `${(100 * Math.abs(x1 - x2)) / viewport.width}%`,
        height: `${(100 * Math.abs(y1 - y2)) / viewport.height}%`,
      },
    };
  });
}

async function linkedPage(pdf: PDFDocumentProxy, dest: Destination) {
  const target = typeof dest === "string" ? await pdf.getDestination(dest) : dest;
  const ref = target?.[0];
  if (ref === undefined) return;
  const index =
    typeof ref === "number"
      ? ref
      : await pdf.getPageIndex(ref as Parameters<typeof pdf.getPageIndex>[0]);
  if (index >= 0 && index < pdf.numPages) return index + 1;
}

type Props = {
  pdf: PDFDocumentProxy;
  box: PageBox;
  match?: TextMatch;
  reveal: (match: TextMatch, range: Range) => void;
  measure: (number: number, size: PageSize) => void;
  jump: (number: number) => void;
};

export const PdfPage = memo(function PdfPage({ pdf, box, measure, jump, match, reveal }: Props) {
  const { number, width, height, top, scale } = box;
  const picture = useRef<HTMLDivElement>(null);
  const [text, setText] = useState<HTMLElement[]>();
  const words = useRef<HTMLDivElement>(null);
  const [failure, setFailure] = useState<unknown>();
  const t = usePreviewLabels();
  const { data: page, error } = useQuery(String(number), true, async (signal) => {
    const page = await pdf.getPage(number);
    signal.throwIfAborted();
    const { width, height } = page.getViewport({ scale: 1 });
    measure(number, { width, height });
    return page;
  });
  const links = useQuery(String(number), !!page, async () => (page ? pageLinks(page) : []));
  useEffect(() => {
    const host = picture.current;
    if (!page || !host) return;
    let task: RenderTask | undefined;
    let live = true;
    const paint = async () => {
      const density = Math.min(
        window.devicePixelRatio || 1,
        Math.sqrt(12_000_000 / (width * height)),
        8192 / Math.max(width, height),
      );
      const viewport = page.getViewport({ scale: scale * density });
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));
      task = page.render({ canvas, viewport });
      await task.promise;
      if (live) host.replaceChildren(canvas);
    };
    const timer = setTimeout(
      () =>
        void paint().catch((e) => {
          if (live) setFailure(e);
        }),
      host.childElementCount ? 120 : 0,
    );
    return () => {
      live = false;
      clearTimeout(timer);
      task?.cancel();
    };
  }, [page, width, height, scale]);
  useEffect(() => {
    const host = words.current;
    if (!page || !host) return;
    let live = true;
    let layer: TextLayer | undefined;
    void page
      .getTextContent()
      .then(async (content) => {
        if (!live) return;
        host.lang = content.lang || "und";
        layer = new TextLayer({
          textContentSource: content,
          container: host,
          viewport: page.getViewport({ scale: 1 }),
        });
        await layer.render();
        if (live) setText(layer.textDivs);
      })
      .catch(() => {});
    return () => {
      live = false;
      layer?.cancel();
      host.replaceChildren();
      page.cleanup();
    };
  }, [page]);
  useEffect(() => {
    if (!match || !text) return;
    const first = text[match.first]?.firstChild;
    const last = text[match.last]?.firstChild;
    if (
      !(first instanceof Text) ||
      !(last instanceof Text) ||
      first.length < match.start ||
      last.length < match.end
    )
      return;
    const range = document.createRange();
    range.setStart(first, match.start);
    range.setEnd(last, match.end);
    reveal(match, range);
    if (!CSS.highlights || typeof Highlight === "undefined") return;
    CSS.highlights.set("rich-match", new Highlight(range));
    return () => {
      CSS.highlights.delete("rich-match");
    };
  }, [match, text, reveal]);
  return (
    <section
      className="rich-page"
      data-page={number}
      aria-label={t.page(number)}
      style={{ top, width, height, "--total-scale-factor": scale } as CSSProperties}
    >
      <div ref={picture} className="rich-page-picture" />
      <div ref={words} className="rich-page-text" data-rich-text="" />
      {(failure || error) !== undefined && <ErrorBanner error={failure ?? error} />}
      {links.data?.map(({ key, style, url, target }) =>
        url ? (
          <a
            key={key}
            href={url}
            className="rich-page-link"
            style={style}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={url}
            title={url}
          >
            <span className="sr-only">{url}</span>
          </a>
        ) : (
          target && (
            <button
              type="button"
              key={key}
              className="rich-page-link"
              aria-label={t.linkedPage}
              style={style}
              onClick={(event) => {
                const button = event.currentTarget;
                void linkedPage(pdf, target)
                  .then((page) => {
                    if (button.isConnected && page) jump(page);
                  })
                  .catch(() => {});
              }}
            />
          )
        ),
      )}
    </section>
  );
});
