import type { Annotation, ProjectId, WorkspaceGitDiffResponse } from "@eevee/protocol";
import { i18n, registerCustomCSSVariableTheme, type SelectedLineRange } from "@pierre/diffs";
import {
  CodeView,
  type CodeViewHandle,
  type CodeViewItem,
  type CodeViewReactOptions,
  type SearchSession,
  useSearchState,
  WorkerPoolContextProvider,
} from "@pierre/diffs/react";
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
import { useThemeSettings } from "../../store/settings-store.ts";
import { EmptyState, ErrorBanner, IconButton } from "../../ui/index.ts";
import { lineRange, quoteLines } from "./anchors.ts";
import { diffCounts, diffItems, lineAnnotation } from "./code-model.ts";
import { codeStyle } from "./code-style.ts";
import { useLabels } from "./labels.ts";
import { QuoteBar } from "./QuoteBar.tsx";
import type { FileRef } from "./tree-model.ts";

const theme = "eevee-doc";
registerCustomCSSVariableTheme(theme, {
  background: "var(--bg-surface)",
  foreground: "var(--text-body,var(--text-primary))",
  "token-comment": "var(--text-tertiary)",
  "token-constant": "var(--fp-blue)",
  "token-deleted": "var(--danger)",
  "token-function": "var(--fp-blue)",
  "token-inserted": "var(--success)",
  "token-keyword": "var(--fp-keyword)",
  "token-link": "var(--link)",
  "token-parameter": "var(--warning)",
  "token-punctuation": "var(--text-secondary)",
  "token-string": "var(--success)",
  "token-string-expression": "var(--success)",
});
const poolOptions = {
  workerFactory: () =>
    new Worker(new URL("./highlight-worker.ts", import.meta.url), { type: "module" }),
  poolSize: 2,
  mainThreadMaxCharacters: 40000,
};
const highlighterOptions = { theme, lineDiffType: "word-alt" } as const;
type Handle = CodeViewHandle<undefined, undefined>;
type Selection = { id: string; range: SelectedLineRange };
export type ReadingTools = { find: () => void };
const positions = new Map<string, ReturnType<Handle["captureScrollAnchor"]>>();
function SearchBar({
  search,
  inputRef,
}: {
  search: SearchSession;
  inputRef: (node: HTMLInputElement | null) => void;
}) {
  const t = useLabels();
  const { text, currentMatchIndex, matchCount } = useSearchState(search);
  return (
    <div className="fp-find" ref={search.panelRef}>
      <input
        ref={inputRef}
        value={text}
        onChange={(e) => search.setState({ text: e.currentTarget.value })}
        placeholder={t.find}
        aria-label={t.find}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Escape") search.close();
          else if (e.key === "Enter") search.navigate(e.shiftKey ? "previous" : "next");
          else return;
          e.preventDefault();
          e.stopPropagation();
        }}
      />
      <span>
        {(currentMatchIndex ?? -1) + 1} / {matchCount}
      </span>
      <IconButton title={t.prev} size="sm" onClick={() => search.navigate("previous")}>
        <ChevronUp size={14} />
      </IconButton>
      <IconButton title={t.next} size="sm" onClick={() => search.navigate("next")}>
        <ChevronDown size={14} />
      </IconButton>
      <IconButton title={t.close} size="sm" onClick={() => search.close()}>
        <X size={14} />
      </IconButton>
    </div>
  );
}
function dragQuote(host: HTMLElement, file: FileRef, diff?: WorkspaceGitDiffResponse) {
  const selection = window.getSelection();
  if (!selection?.rangeCount || !selection.toString().trim()) return;
  const shadowRoots = Array.from(host.querySelectorAll("diffs-container")).flatMap((node) =>
    node.shadowRoot ? [node.shadowRoot] : [],
  );
  const range = selection.getComposedRanges?.({ shadowRoots })[0] ?? selection.getRangeAt(0);
  const root = range.startContainer.getRootNode();
  if (
    !(root instanceof ShadowRoot) ||
    !shadowRoots.includes(root) ||
    range.endContainer.getRootNode() !== root
  )
    return;
  const endpoint = (node: Node) => {
    const row = (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>(
      "[data-line]",
    );
    const head = row?.dataset.lineType === "change-deletion" || !!row?.closest("[data-deletions]");
    return { line: Number(row?.dataset.line), head };
  };
  const a = endpoint(range.startContainer),
    b = endpoint(range.endContainer);
  if (!a.line || !b.line) return;
  const text = selection.toString();
  if (a.head !== b.head)
    return {
      source: { kind: "file", workspace: file.workspace, path: file.path, diff: true },
      excerpt: text,
    } satisfies Annotation;
  return quoteLines(
    file,
    { start: a.line, end: b.line, side: a.head ? "deletions" : "additions" },
    text,
    !!diff,
    diff?.prevRelPath,
  );
}
export type CodeOptions = { wrap: boolean; split: boolean; expand: boolean };
export default function CodeReader({
  file,
  text,
  diff,
  options,
  projectId,
  line,
  revision,
  tools,
  publish,
  readOnly = false,
}: {
  file: FileRef;
  text?: string;
  diff?: WorkspaceGitDiffResponse;
  options: CodeOptions;
  projectId: ProjectId;
  line?: string;
  revision?: "HEAD";
  tools?: Ref<ReadingTools>;
  publish?: (counts?: { added: number; deleted: number }) => void;
  readOnly?: boolean;
}) {
  const t = useLabels();
  const code = useRef<Handle>(null);
  const host = useRef<HTMLDivElement>(null);
  const { scheme, locale, fontSize } = useThemeSettings();
  const { workspace, path } = file;
  const key = `${projectId}/${workspace}/${path}/${diff ? "diff" : "source"}`;
  const [initialScroll] = useState(() => (readOnly ? undefined : positions.get(key)));
  const [selected, setSelected] = useState<Selection | null>();
  const [drag, setDrag] = useState<Annotation>();
  const [narrow, setNarrow] = useState(true);
  const input = diff ?? text;
  const [previous, setPrevious] = useState({ input, version: 1 });
  const version = previous.version + Number(previous.input !== input);
  if (previous.input !== input) setPrevious({ input, version });
  const parsed = useMemo(() => {
    try {
      const items: CodeViewItem<undefined>[] = diff
        ? diffItems(diff).map((item) => ({ ...item, version }))
        : [{ id: "0", version, type: "file", file: { name: path, contents: text ?? "" } }];
      return { items, counts: diff ? diffCounts(items) : undefined };
    } catch (error) {
      return { items: [], error };
    }
  }, [diff, text, path, version]);
  const { items } = parsed;
  useLayoutEffect(() => {
    publish?.(parsed.counts);
    return () => publish?.(undefined);
  }, [parsed, publish]);
  useLayoutEffect(() => {
    const node = host.current;
    if (!node) return;
    const observer = new ResizeObserver(() => setNarrow(node.clientWidth < 680));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    i18n.set(
      locale === "zh-CN"
        ? {
            locale,
            messages: {
              unmodifiedLines: "{count} 行未更改",
              expandAll: "全部展开",
              expandLine: "显示完整行",
              noNewlineAtEndOfFile: "文件末尾无换行符",
            },
          }
        : { locale, messages: {} },
    );
  }, [locale]);
  useImperativeHandle(tools, () => ({ find: () => code.current?.openSearch({ mode: "find" }) }));
  const focus = useMemo(() => {
    const range = lineRange(
      line,
      diff ? (revision === "HEAD" || diff.status === "D" ? "deletions" : "additions") : undefined,
    );
    if (!range) return;
    const target = items.find((item) => lineAnnotation({ workspace, path }, item, range));
    return target ? { id: target.id, range } : undefined;
  }, [line, diff, revision, items, path, workspace]);
  useEffect(() => {
    setSelected(undefined);
    setDrag(undefined);
    if (!focus) return;
    const frame = requestAnimationFrame(() =>
      code.current?.scrollTo({ type: "range", ...focus, align: "center", behavior: "instant" }),
    );
    return () => cancelAnimationFrame(frame);
  }, [focus]);
  const viewOptions = useMemo<CodeViewReactOptions<undefined, undefined>>(
    () => ({
      theme,
      themeType: scheme,
      diffStyle: options.split && !narrow ? "split" : "unified",
      diffIndicators: "classic",
      lineDiffType: "word-alt",
      hunkSeparators: "line-info",
      overflow: options.wrap ? "wrap" : "scroll",
      expandUnchanged: options.expand || !!focus,
      disableFileHeader: items.length === 1,
      enableLineSelection: !readOnly,
      tokenizeMaxLineLength: 1000,
      unsafeCSS: codeStyle,
      layout: { gap: 0, paddingBottom: 80, paddingTop: 0 },
      itemMetrics: { lineHeight: Math.round(fontSize * 1.76) },
      initialScroll,
    }),
    [
      scheme,
      options.split,
      options.wrap,
      options.expand,
      focus,
      narrow,
      items.length,
      readOnly,
      fontSize,
      initialScroll,
    ],
  );
  const item = items.find((item) => item.id === selected?.id);
  const quote = useMemo(
    () =>
      drag ??
      (selected && item
        ? lineAnnotation({ workspace, path }, item, selected.range, diff?.prevRelPath)
        : undefined),
    [drag, selected, workspace, path, item, diff?.prevRelPath],
  );
  if (parsed.error) return <ErrorBanner error={parsed.error} />;
  if (!items.length || (!diff && !text))
    return <EmptyState title={diff ? t.noDiff : t.noContent} />;
  return (
    <div
      ref={host}
      className="fp-code"
      onPointerUp={(event) => {
        if (readOnly) return;
        const node = event.currentTarget;
        requestAnimationFrame(() => {
          if (node.isConnected) setDrag(dragQuote(node, file, diff));
        });
      }}
    >
      {line && !focus && (
        <span className="fp-notice" role="status">
          {t.unavailable}
        </span>
      )}
      <WorkerPoolContextProvider poolOptions={poolOptions} highlighterOptions={highlighterOptions}>
        <CodeView
          ref={code}
          items={items}
          options={viewOptions}
          className="fp-code-scroll"
          selectedLines={selected === undefined ? (focus ?? null) : selected}
          onSelectedLinesChange={(selection) => {
            setDrag(undefined);
            setSelected(selection);
          }}
          onScroll={(_, view) => {
            if (readOnly) return;
            positions.set(key, view.captureScrollAnchor());
            if (positions.size > 64) positions.delete(positions.keys().next().value ?? "");
          }}
          renderSearchPanel={(search, inputRef) => (
            <SearchBar search={search} inputRef={inputRef} />
          )}
        />
      </WorkerPoolContextProvider>
      {quote && (
        <QuoteBar
          projectId={projectId}
          item={quote}
          clear={() => {
            setDrag(undefined);
            setSelected(null);
            window.getSelection()?.removeAllRanges();
          }}
        />
      )}
    </div>
  );
}
