import type { Annotation } from "@eevee/protocol";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import {
  type Ref,
  type RefObject,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { HeadingOutline } from "../../heading-outline/HeadingOutline.tsx";
import {
  collectTopLevelHeadings,
  HEADING_TAG_SELECTOR,
  headingDisplayText,
  jumpTopFor,
} from "../../heading-outline/headings.ts";
import { useDocumentHeadings } from "../../heading-outline/use-headings.ts";
import { useScrollMemory } from "../../lib/scroll-memory.ts";
import { headingIndex } from "../../render/links.ts";
import { MarkdownView } from "../../render/MarkdownView.tsx";
import { useRouteParam } from "../../router-store.ts";
import { IconButton, type MenuItem } from "../../ui/index.ts";
import { locatePassage, markdownLine } from "./anchors.ts";
import type { ReadingTools } from "./CodeReader.tsx";
import { findPassages } from "./document-find.ts";
import type { DocumentId } from "./drafts.ts";
import { useLabels } from "./labels.ts";
import { QuoteBar } from "./QuoteBar.tsx";

function Find({
  root,
  input,
  close,
}: {
  root: HTMLElement | null;
  input: RefObject<HTMLInputElement | null>;
  close: () => void;
}) {
  const t = useLabels();
  const [query, setQuery] = useState("");
  const [step, setStep] = useState(0);
  const matches = useMemo(() => findPassages(root, query), [root, query]);
  const count = matches?.count ?? 0;
  useLayoutEffect(() => input.current?.focus(), [input]);
  const move = (by: number) => {
    if (count) setStep((step + by + count) % count);
  };
  useEffect(() => {
    if (!root) return;
    const current = matches?.range(step);
    if (!current) return;
    const box = root.getBoundingClientRect();
    root.scrollTop += current.getBoundingClientRect().top - box.top - box.height / 2;
    if (typeof Highlight === "undefined") return;
    CSS.highlights.set("fp-found", new Highlight(current));
    return () => {
      CSS.highlights.delete("fp-found");
    };
  }, [step, matches, root]);
  return (
    <div className="fp-find">
      <input
        ref={input}
        value={query}
        placeholder={t.find}
        aria-label={t.find}
        onChange={(event) => {
          setQuery(event.currentTarget.value);
          setStep(0);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Enter") move(event.shiftKey ? -1 : 1);
          else if (event.key === "Escape") close();
          else return;
          event.preventDefault();
        }}
      />
      <span>
        {count ? step + 1 : 0} / {count}
      </span>
      <IconButton size="sm" title={t.prev} onClick={() => move(-1)}>
        <ChevronUp size={14} />
      </IconButton>
      <IconButton size="sm" title={t.next} onClick={() => move(1)}>
        <ChevronDown size={14} />
      </IconButton>
      <IconButton size="sm" title={t.close} onClick={close}>
        <X size={14} />
      </IconButton>
    </div>
  );
}
export function MarkdownReader({
  id,
  text,
  tools,
  outline,
}: {
  id: DocumentId;
  text: string;
  tools: Ref<ReadingTools>;
  outline: (items: MenuItem[]) => void;
}) {
  const { path, workspace, projectId } = id;
  const section = useRouteParam("section");
  const file = useMemo(() => ({ workspace, path }), [path, workspace]);
  const root = useRef<HTMLDivElement>(null);
  const [quote, setQuote] = useState<Annotation>();
  const [find, setFind] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useImperativeHandle(tools, () => ({
    selection: quote?.source,
    find: () => {
      setFind(true);
      input.current?.select();
    },
  }));
  useLayoutEffect(() => {
    void text;
    setQuote(undefined);
    setFind(false);
  }, [text]);
  useScrollMemory(`${projectId}/${workspace}/${path}/preview`, root);
  const outlineState = useDocumentHeadings({
    scrollerRef: root,
    active: true,
    collect: (scroller) => {
      const md = scroller.querySelector("[data-markdown-view]");
      return md ? collectTopLevelHeadings(md) : [];
    },
    remapKey: text,
  });
  useLayoutEffect(() => {
    void text;
    if (!section) return;
    const scroller = root.current;
    const md = scroller?.querySelector("[data-markdown-view]");
    if (!scroller || !md) return;
    const headings = Array.from(md.querySelectorAll<HTMLElement>(HEADING_TAG_SELECTOR));
    const target =
      headings[
        headingIndex(
          headings.map((h) => h.textContent ?? ""),
          section,
        )
      ];
    if (target) scroller.scrollTop = jumpTopFor(scroller, target);
  }, [section, text]);
  const menuItems = useMemo<MenuItem[]>(
    () =>
      outlineState.items.map((item) => ({
        label: `${item.index + 1} · H${item.level} · ${headingDisplayText(item)}`,
        current: item.index === outlineState.reading.index,
        onSelect: () => outlineState.jumpTo(item.index),
      })),
    [outlineState.items, outlineState.reading.index, outlineState.jumpTo],
  );
  useEffect(() => {
    outline(menuItems);
  }, [menuItems, outline]);
  useEffect(() => () => outline([]), [outline]);
  function select() {
    const selection = window.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed || !root.current)
      return setQuote(undefined);
    const range = selection.getRangeAt(0);
    if (!root.current.contains(range.commonAncestorContainer)) return setQuote(undefined);
    const excerpt = selection.toString().trim();
    if (!excerpt) return setQuote(undefined);
    const before = range.cloneRange();
    before.selectNodeContents(root.current);
    before.setEnd(range.startContainer, range.startOffset);
    const after = range.cloneRange();
    after.selectNodeContents(root.current);
    after.setStart(range.endContainer, range.endOffset);
    const parent = range.commonAncestorContainer;
    const element = parent instanceof Element ? parent : parent.parentElement;
    const block = element?.closest<HTMLElement>("[data-source-offset]");
    const lines = block && markdownLine(text, block.dataset.sourceOffset, block.textContent);
    const context = { before: before.toString().slice(-60), after: after.toString().slice(0, 60) };
    setQuote({
      excerpt,
      source: {
        kind: "file",
        ...file,
        ...(lines ??
          (parent instanceof Text
            ? locatePassage(text, { kind: "file", ...file }, excerpt)
            : undefined)),
        context,
      },
    });
  }
  return (
    <>
      {find && (
        <Find
          input={input}
          root={root.current}
          close={() => {
            setFind(false);
            root.current?.focus({ preventScroll: true });
          }}
        />
      )}
      <div className="fp-markdown">
        {outlineState.visible && (
          <HeadingOutline
            items={outlineState.items}
            reading={outlineState.reading}
            size={outlineState.size}
            onJump={outlineState.jumpTo}
            onJumpEnd={outlineState.jumpToBottom}
          />
        )}
        <div
          className="fp-prose panel-scroll"
          role="document"
          aria-label={path}
          ref={root}
          onPointerUp={select}
          onKeyUp={select}
          tabIndex={-1}
        >
          <MarkdownView text={text} source={file} projectId={projectId} className="fp-sheet" />
        </div>
        {quote && (
          <QuoteBar
            projectId={projectId}
            item={quote}
            clear={() => {
              setQuote(undefined);
              window.getSelection()?.removeAllRanges();
            }}
          />
        )}
      </div>
    </>
  );
}
