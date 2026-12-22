import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { type FindLine, findInLines, type LineMatch } from "./document-find-core.ts";
import { useOverlay } from "./escape-stack.ts";
import { FindBar } from "./find-bar.tsx";
import { findRanges, uncoverRange } from "./find-highlight.ts";
import { answersFind } from "./find-shortcut.ts";
import { useI18n } from "./i18n.tsx";

const ALL = "eevee-find";
const CURRENT = "eevee-find-current";
const SCROLLER = ".document-view .scroll";
const PDF_PAGE = ".pdf-page";

export type FindSource = "rendered" | "part" | (() => readonly FindLine[]) | undefined;

function paint(all: readonly Range[], current: Range | undefined) {
  if (typeof Highlight === "undefined") return;
  CSS.highlights.set(ALL, new Highlight(...all));
  if (current) CSS.highlights.set(CURRENT, new Highlight(current));
  else CSS.highlights.delete(CURRENT);
}

function clearPaint() {
  if (typeof Highlight === "undefined") return;
  CSS.highlights.delete(ALL);
  CSS.highlights.delete(CURRENT);
}

function lineRanges(scope: HTMLElement, query: string, match: LineMatch | undefined) {
  const all: Range[] = [];
  let current: Range | undefined;
  const rows = [
    ...scope.querySelectorAll<HTMLElement>(PDF_PAGE),
    ...Array.from(scope.querySelectorAll("diffs-container"), ({ shadowRoot }) => [
      ...(shadowRoot?.querySelectorAll<HTMLElement>("[data-line]") ?? []),
    ]).flat(),
  ];
  for (const row of rows) {
    const ranges = findRanges(row, query);
    all.push(...ranges);
    const removed =
      row.dataset.lineType === "change-deletion" || row.closest("[data-deletions]") !== null;
    if (match && Number(row.dataset.line) === match.line && removed === !!match.removed)
      current ??= ranges[match.occurrence];
  }
  return { all, current };
}

function bringIntoView(range: Range, scroller: Element) {
  const hit = range.getBoundingClientRect();
  const box = scroller.getBoundingClientRect();
  if (hit.top < box.top + 48 || hit.bottom > box.bottom - 48)
    scroller.scrollTop += hit.top - box.top - box.height / 2;
  if (hit.left < box.left || hit.right > box.right)
    scroller.scrollLeft += hit.left - box.left - box.width / 2;
}

export function useDocumentFind({
  scope,
  active,
  source,
}: {
  scope: RefObject<HTMLElement | null>;
  active: boolean;
  source: FindSource;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [ranges, setRanges] = useState<readonly Range[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  const shown = open && active && source !== undefined;
  const rendered = source === "rendered" || source === "part";

  const lines = useMemo(
    () => (shown && typeof source === "function" ? source() : undefined),
    [shown, source],
  );
  const matches = useMemo(() => (lines ? findInLines(lines, query) : []), [lines, query]);
  const count = rendered ? ranges.length : matches.length;
  const current = Math.min(index, Math.max(0, count - 1));
  const match = matches[current];

  const start = () => {
    if (!open)
      returnTo.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setOpen(true);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.select();
    });
  };
  const close = () => {
    setOpen(false);
    returnTo.current?.focus({ preventScroll: true });
  };
  useOverlay(shown, close);
  const begin = useRef(start);
  begin.current = start;
  useEffect(() => {
    if (!active || source === undefined) return;
    const shortcut = (event: KeyboardEvent) => {
      if (!answersFind(event, scope.current)) return;
      event.preventDefault();
      begin.current();
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [active, source, scope]);

  useEffect(() => {
    const root = scope.current;
    if (!shown || !rendered || !root) {
      setRanges((known) => (known.length ? [] : known));
      return;
    }
    let frame: number | undefined;
    const search = () => {
      frame = undefined;
      const view = root.querySelector(SCROLLER);
      setRanges(view ? findRanges(view, query) : []);
    };
    const observer = new MutationObserver(() => {
      frame ??= requestAnimationFrame(search);
    });
    const view = root.querySelector(".document-view");
    if (view) observer.observe(view, { childList: true, subtree: true, characterData: true });
    search();
    return () => {
      observer.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [scope, shown, rendered, query]);

  useEffect(() => {
    const root = scope.current;
    if (!shown || !rendered || !root) return;
    const range = ranges[current];
    const cover = range && uncoverRange(range);
    paint(ranges, range);
    const scroller = root.querySelector(SCROLLER);
    if (range && scroller) bringIntoView(range, scroller);
    return () => {
      clearPaint();
      cover?.();
    };
  }, [scope, shown, rendered, ranges, current]);

  useEffect(() => {
    const root = scope.current;
    if (!shown || rendered || !root || !query.trim()) return;
    let frame: number | undefined;
    let revealed = false;
    const watched = new Set<ShadowRoot>();
    const schedule = () => {
      frame ??= requestAnimationFrame(draw);
    };
    const observer = new MutationObserver(schedule);
    function draw() {
      frame = undefined;
      if (!root) return;
      for (const { shadowRoot } of root.querySelectorAll("diffs-container")) {
        if (!shadowRoot || watched.has(shadowRoot)) continue;
        watched.add(shadowRoot);
        observer.observe(shadowRoot, { childList: true, subtree: true });
      }
      const { all, current } = lineRanges(root, query, match);
      paint(all, current);
      const pages = current?.startContainer.parentElement?.closest(PDF_PAGE)?.closest(SCROLLER);
      if (!current || !pages || revealed) return;
      revealed = true;
      bringIntoView(current, pages);
    }
    observer.observe(root, { childList: true, subtree: true });
    draw();
    return () => {
      observer.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
      clearPaint();
    };
  }, [scope, shown, rendered, query, match]);

  const target = useMemo(
    () =>
      shown && match
        ? {
            start: match.line,
            end: match.line,
            ...(match.removed && { side: "deletions" as const }),
          }
        : undefined,
    [shown, match],
  );
  const bar = shown && (
    <FindBar
      input={input}
      name="documentFind"
      label={t("Find in document")}
      placeholder={t(source === "part" ? "Find in this part" : "Find in document")}
      query={query}
      change={(next) => {
        setQuery(next);
        setIndex(0);
      }}
      current={current}
      count={count}
      move={(direction) => count && setIndex((current + count + direction) % count)}
      close={close}
    />
  );
  return { bar, target, open: shown, start };
}
