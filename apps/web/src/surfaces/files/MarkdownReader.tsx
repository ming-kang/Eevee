import type { Annotation } from "@eevee/protocol";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import {
  type Ref,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useScrollMemory } from "../../lib/scroll-memory.ts";
import { headingIndex } from "../../render/links.ts";
import { MarkdownView } from "../../render/MarkdownView.tsx";
import { useRouteParam } from "../../router-store.ts";
import { IconButton, type MenuItem } from "../../ui/index.ts";
import { locatePassage } from "./anchors.ts";
import type { ReadingTools } from "./CodeReader.tsx";
import type { DocumentId } from "./drafts.ts";
import { useLabels } from "./labels.ts";
import { QuoteBar } from "./QuoteBar.tsx";

function matches(root: HTMLElement | null, query: string) {
  if (!root || !query) return [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const ranges: Range[] = [];
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "igu");
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.parentElement?.closest("button,svg,script,style")) continue;
    for (const hit of (node.textContent ?? "").matchAll(pattern)) {
      const range = document.createRange();
      range.setStart(node, hit.index);
      range.setEnd(node, hit.index + hit[0].length);
      ranges.push(range);
    }
  }
  return ranges;
}
function Find({ root, close }: { root: HTMLElement | null; close: () => void }) {
  const t = useLabels();
  const [query, setQuery] = useState("");
  const [step, setStep] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => input.current?.focus(), []);
  const ranges = useMemo(() => matches(root, query), [root, query]);
  const index = Math.min(step, ranges.length - 1);
  const move = (by: number) => {
    if (ranges.length) setStep((index + by + ranges.length) % ranges.length);
  };
  useEffect(() => {
    const current = ranges[index];
    if (!current || !root) return;
    const box = root.getBoundingClientRect();
    root.scrollTop += current.getBoundingClientRect().top - box.top - box.height / 2;
    if (typeof Highlight === "undefined") return;
    CSS.highlights.set("fp-found", new Highlight(current));
    return () => {
      CSS.highlights.delete("fp-found");
    };
  }, [index, ranges, root]);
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
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Enter") move(event.shiftKey ? -1 : 1);
          else if (event.key === "Escape") close();
          else return;
          event.preventDefault();
        }}
      />
      <span>
        {index + 1} / {ranges.length}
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
  useImperativeHandle(tools, () => ({ find: () => setFind(true) }));
  useScrollMemory(`${projectId}/${workspace}/${path}/preview`, root);
  useLayoutEffect(() => {
    void text;
    const headings = Array.from(
      root.current?.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6") ?? [],
    );
    if (section)
      headings[
        headingIndex(
          headings.map((h) => h.textContent ?? ""),
          section,
        )
      ]?.scrollIntoView({ block: "start" });
    outline(
      headings.map((heading, index) => ({
        label: `${index + 1} · ${heading.textContent}`,
        onSelect: () => heading.scrollIntoView({ block: "start" }),
      })),
    );
    return () => outline([]);
  }, [text, outline, section]);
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
    const context = { before: before.toString().slice(-60), after: after.toString().slice(0, 60) };
    setQuote({
      excerpt,
      source: {
        kind: "file",
        ...file,
        ...locatePassage(text, { kind: "file", ...file }, excerpt),
        context,
      },
    });
  }
  return (
    <div className="fp-markdown">
      {find && <Find root={root.current} close={() => setFind(false)} />}
      <div
        className="fp-prose panel-scroll"
        role="document"
        aria-label={path}
        ref={root}
        onPointerUp={select}
        onKeyUp={select}
        tabIndex={-1}
      >
        <MarkdownView text={text} file={file} projectId={projectId} className="fp-sheet" />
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
  );
}
