import type { ProjectId, WorkspaceGitDiffResponse, WorkspaceKey } from "@eevee/protocol";
import {
  type DiffFileInput,
  type DiffsMessages,
  i18n as diffsI18n,
  type FileContents,
  type FileDiffOptions,
  type FileOptions,
  type PostRenderPhase,
  registerCustomCSSVariableTheme,
  type SelectedLineRange,
  VirtualizedFile,
  VirtualizedFileDiff,
} from "@pierre/diffs";
import {
  FileDiff,
  File as PierreFile,
  useVirtualizer,
  Virtualizer,
  type WorkerInitializationRenderOptions,
  WorkerPoolContextProvider,
  type WorkerPoolOptions,
} from "@pierre/diffs/react";
import { Columns2, UnfoldVertical, X } from "lucide-react";
import {
  type ComponentProps,
  type CSSProperties,
  memo,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { expandedPatchLines, type FindLine, patchLines } from "./document-find-core.ts";
import {
  diffQuotePath,
  type ExtractedLineSelection,
  extractSelectedDiffLines,
  extractSelectedFileLines,
  type FileFocus,
  fileFocusMatchesPaths,
  resolveDiffFileFocus,
} from "./document-quote.ts";
import type { DocumentTool } from "./document-toolbar.tsx";
import { useI18n } from "./i18n.tsx";
import {
  countParsedLines,
  pierreCacheKey,
  readFileDiff,
  readPatchSections,
  revealPierreRange,
  serializeFilePatch,
} from "./pierre-preview.ts";
import {
  QUOTE_INTENTS,
  type Quote as QuoteAction,
  type QuoteAnchor,
  type QuoteIntent,
} from "./quote.ts";
import { enableScrollbars } from "./scrollbars.ts";
import { useSelectionOffer } from "./selection-quote.tsx";
import { readStorage, writeStorage } from "./storage.ts";
import { useTheme } from "./theme.ts";

const DIFF_STYLE_STORAGE_KEY = "eevee-diff-style";
const PIERRE_THEME = "eevee";

registerCustomCSSVariableTheme(PIERRE_THEME, {
  background: "var(--ev-canvas)",
  foreground: "var(--ev-fg)",
  "token-comment": "var(--ev-muted)",
  "token-constant": "var(--ev-ansi-blue)",
  "token-deleted": "var(--ev-danger)",
  "token-function": "var(--ev-ansi-violet)",
  "token-inserted": "var(--ev-positive)",
  "token-keyword": "var(--ev-ansi-magenta)",
  "token-link": "var(--ev-ansi-blue)",
  "token-parameter": "var(--ev-ansi-orange)",
  "token-punctuation": "var(--ev-muted)",
  "token-string": "var(--ev-ansi-green)",
  "token-string-expression": "var(--ev-ansi-green)",
});

const WORKER_POOL_OPTIONS: WorkerPoolOptions = {
  workerFactory: () =>
    new Worker(new URL("./pierre-diffs-worker.ts", import.meta.url), { type: "module" }),
  poolSize: 2,
  mainThreadMaxCharacters: 40_000,
};

const WORKER_HIGHLIGHTER_OPTIONS: WorkerInitializationRenderOptions = {
  theme: PIERRE_THEME,
  lineDiffType: "word-alt",
};

const ZH_DIFFS_MESSAGES: Partial<DiffsMessages> = {
  unmodifiedLines: "{count} 行未更改",
  unknownUnmodifiedLines: "可能有更多未更改的上下文",
  loadingUnchangedLines: "正在加载…",
  failedToLoadUnchangedLines: "加载行失败",
  expandAll: "全部展开",
  expandLine: "显示完整行",
  noNewlineAtEndOfFile: "\\ 文件末尾无换行符",
};

const EEVEE_DIFFS_UNSAFE_CSS = `
  :host {
    --diffs-font-family: var(--ev-font-mono);
    --diffs-header-font-family: var(--ev-font-system-sans);
    --diffs-font-size: var(--ev-code-size);
    --diffs-line-height: calc(var(--ev-code-size) * 1.5);
    --diffs-bg: var(--ev-canvas);
    --diffs-fg: var(--ev-fg);
    --diffs-bg-context-override: var(--ev-canvas);
    --diffs-bg-context-gutter-override: var(--ev-canvas);
    --diffs-bg-buffer-override: var(--ev-surface);
    --diffs-bg-separator-override: var(--ev-surface);
    --diffs-fg-number-override: var(--ev-subtle);
    --diffs-addition-color-override: var(--ev-positive);
    --diffs-deletion-color-override: var(--ev-danger);
    --diffs-modified-color-override: var(--ev-accent);
    --diffs-bg-addition-emphasis-override: light-dark(
      color-mix(in oklab, var(--ev-positive) 20%, var(--ev-canvas)),
      oklch(from var(--ev-positive) 35% 0.065 h)
    );
    --diffs-bg-deletion-emphasis-override: light-dark(
      color-mix(in oklab, var(--ev-danger) 20%, var(--ev-canvas)),
      oklch(from var(--ev-danger) 35% 0.065 h)
    );
    --ev-diff-selection: color-mix(in oklab, var(--ev-accent) 45%, var(--ev-canvas));
    --diffs-bg-selection-override: var(--ev-diff-selection);
    --diffs-bg-selection-number-override: color-mix(in oklab, var(--ev-accent) 48%, var(--ev-canvas));
    --diffs-scrollbar-gutter-override: 6px;
  }
  [data-line-type^="change-"] {
    --diffs-bg-selection-override: light-dark(var(--ev-diff-selection), oklch(from var(--ev-accent) 45% c h));
  }
  [data-column-number][data-selected-line] { box-shadow: inset 2px 0 var(--ev-accent); }
  [data-code]::-webkit-scrollbar { width: 6px; height: 6px; }
  [data-code]::-webkit-scrollbar-thumb {
    background-color: transparent;
    border-radius: 999px;
  }
  [data-code][data-scrolling]::-webkit-scrollbar-thumb { background-color: var(--ev-scrollbar); }
  [data-code]::-webkit-scrollbar-thumb:hover,
  [data-code]::-webkit-scrollbar-thumb:active { background-color: var(--ev-scrollbar-hover); }
  [data-code]::-webkit-scrollbar-track { background: transparent; }
  @supports not selector(::-webkit-scrollbar) {
    [data-code] { scrollbar-width: thin; scrollbar-color: transparent transparent; }
    [data-code][data-scrolling] { scrollbar-color: var(--ev-scrollbar) transparent; }
  }
  @media (forced-colors: active) {
    [data-diff-span] { outline: 1px solid CanvasText; }
  }
  [data-no-newline],
  [data-gutter-buffer="metadata"] {
    background: var(--ev-canvas);
    color: var(--ev-muted);
  }
  [data-no-newline]::before {
    content: none;
  }
  ::highlight(eevee-thread) { background-color: var(--ev-thread-bg); }
  ::highlight(eevee-open) { background-color: var(--ev-thread-open-bg); }
  ::highlight(eevee-draft) { text-decoration: underline dashed var(--ev-accent); }
  ::highlight(eevee-find) { color: inherit; background-color: color-mix(in oklab, var(--ev-warning) 24%, transparent); }
  ::highlight(eevee-find-current) { color: inherit; background-color: color-mix(in oklab, var(--ev-warning) 58%, transparent); }
`;

function readStoredDiffStyle(): "unified" | "split" {
  return readStorage(DIFF_STYLE_STORAGE_KEY) === "split" ? "split" : "unified";
}

function persistDiffStyle(style: "unified" | "split") {
  writeStorage(DIFF_STYLE_STORAGE_KEY, style);
}

function useSyncDiffsLocale() {
  const { locale } = useI18n();
  useEffect(() => {
    if (locale === "zh-CN") {
      diffsI18n.set({ locale: "zh-CN", messages: ZH_DIFFS_MESSAGES });
    } else {
      diffsI18n.set({
        locale: "en",
        messages: { noNewlineAtEndOfFile: "\\ No newline at end of file" },
      });
    }
  }, [locale]);
}

function PierreWorkerScope({ children }: { children: ReactNode }) {
  useSyncDiffsLocale();
  return (
    <WorkerPoolContextProvider
      poolOptions={WORKER_POOL_OPTIONS}
      highlighterOptions={WORKER_HIGHLIGHTER_OPTIONS}
    >
      {children}
    </WorkerPoolContextProvider>
  );
}

const SPLIT_MIN_WIDTH = 720;

function useNarrow(shell: RefObject<HTMLElement | null>) {
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    const node = shell.current;
    if (!node) return;
    const measure = () => {
      if (node.clientWidth) setNarrow(node.clientWidth < SPLIT_MIN_WIDTH);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [shell]);
  return narrow;
}

function usePierreView(target?: SelectedLineRange, found?: SelectedLineRange) {
  const virtualizer = useVirtualizer();
  const disableScrollbars = useRef<() => void>(undefined);
  const [view, setView] = useState<VirtualizedFile | VirtualizedFileDiff>();
  useEffect(() => {
    if (virtualizer && view && target) return revealPierreRange(virtualizer, view, target);
  }, [virtualizer, view, target]);
  useEffect(() => {
    if (virtualizer && view && found) return revealPierreRange(virtualizer, view, found);
  }, [virtualizer, view, found]);
  return useCallback((node: HTMLElement, instance: unknown, phase: PostRenderPhase) => {
    if (phase === "unmount") {
      disableScrollbars.current?.();
      disableScrollbars.current = undefined;
    }
    if (phase !== "mount") return;
    if (node.shadowRoot) disableScrollbars.current = enableScrollbars(node.shadowRoot);
    if (instance instanceof VirtualizedFile || instance instanceof VirtualizedFileDiff)
      setView(instance);
  }, []);
}

type Targets = { target?: SelectedLineRange; found?: SelectedLineRange };

function FocusedFile({
  target,
  found,
  ...props
}: ComponentProps<typeof PierreFile<undefined, undefined>> & Targets) {
  const onPostRender = usePierreView(target, found);
  return <PierreFile {...props} options={{ ...props.options, onPostRender }} />;
}

function FocusedDiff({
  target,
  found,
  ...props
}: ComponentProps<typeof FileDiff<undefined, undefined>> & Targets) {
  const onPostRender = usePierreView(target, found);
  return <FileDiff {...props} options={{ ...props.options, onPostRender }} />;
}

const PILL_ROOM = 44;

function usePillTop(
  pill: RefObject<HTMLElement | null>,
  line: number | undefined,
  removed: boolean,
) {
  const [top, setTop] = useState<number>();
  useLayoutEffect(() => {
    const shell = pill.current?.parentElement;
    if (!shell || line === undefined) return;
    let frame: number | undefined;
    const place = () => {
      frame = undefined;
      const box = shell.getBoundingClientRect();
      const row = Array.from(shell.querySelectorAll("diffs-container"))
        .flatMap(({ shadowRoot }) =>
          Array.from(shadowRoot?.querySelectorAll<HTMLElement>(`[data-line="${line}"]`) ?? []),
        )
        .find((node) => (node.dataset.lineType === "change-deletion") === removed);
      const below = row && row.getBoundingClientRect().bottom - box.top;
      setTop(
        below === undefined || below < 0 || below > box.height
          ? undefined
          : Math.min(below + 4, box.height - PILL_ROOM),
      );
    };
    const schedule = () => {
      frame ??= requestAnimationFrame(place);
    };
    place();
    shell.addEventListener("scroll", schedule, { capture: true, passive: true });
    const resized = new ResizeObserver(schedule);
    resized.observe(shell);
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      shell.removeEventListener("scroll", schedule, true);
      resized.disconnect();
    };
  }, [pill, line, removed]);
  return top;
}

type FileAnchor = Extract<QuoteAnchor, { kind: "file" }>;

function QuotePill({
  anchor,
  selection,
  quote,
  clear,
}: {
  anchor: FileAnchor;
  selection: ExtractedLineSelection;
  quote: QuoteAction;
  clear: () => void;
}) {
  const { t } = useI18n();
  const pill = useRef<HTMLDivElement>(null);
  const { text: excerpt, start, end } = selection;
  const source = { ...anchor, start, end };
  const choose = (intent?: QuoteIntent) => {
    if (intent) quote(excerpt, source, intent);
    clear();
  };
  const offered = useSelectionOffer({ excerpt, source }, choose);
  const top = usePillTop(pill, offered ? undefined : end, anchor.revision === "HEAD");
  useEffect(() => {
    function dismiss({ target }: PointerEvent) {
      if (
        target instanceof Element &&
        !target.closest(
          ".pierre-quote-pill, .selection-preview, #routerMessage, [data-ask-document]",
        )
      )
        clear();
    }
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [clear]);
  return (
    <div
      className="pierre-quote-pill"
      hidden={offered}
      ref={pill}
      style={top === undefined ? undefined : { top, bottom: "auto" }}
    >
      {QUOTE_INTENTS.map(([intent, label]) => (
        <button
          key={intent}
          type="button"
          className="pierre-quote-btn"
          data-quote-selection={intent === "ask" || undefined}
          onClick={() => choose(intent)}
        >
          {t(label)}
        </button>
      ))}
      <button
        type="button"
        className="pierre-quote-clear"
        aria-label={t("Clear selection")}
        title={t("Clear selection")}
        onClick={clear}
      >
        <X aria-hidden="true" />
      </button>
    </div>
  );
}

export type DiffSummary = {
  readonly additions: number;
  readonly deletions: number;
  readonly patch?: () => string;
  readonly lines?: () => readonly FindLine[];
  readonly tools: readonly DocumentTool[];
};

type DiffSelection = { range: SelectedLineRange; patch?: string };

export const PierreDiffView = memo(function PierreDiffView({
  projectId,
  data,
  quoteRoot,
  quote,
  focus,
  found,
  wrap,
  publish,
  openCurrent,
}: {
  projectId: ProjectId;
  data: WorkspaceGitDiffResponse;
  quoteRoot: WorkspaceKey;
  quote?: QuoteAction;
  focus?: FileFocus;
  found?: SelectedLineRange;
  wrap: boolean;
  publish: (summary: DiffSummary | undefined) => void;
  openCurrent?: () => void;
}) {
  const { t } = useI18n();
  const { scheme } = useTheme();
  const [diffStyle, setDiffStyle] = useState<"unified" | "split">(readStoredDiffStyle);
  const shell = useRef<HTMLDivElement>(null);
  const narrow = useNarrow(shell);
  const { workspace, relPath, prevRelPath, oldContent, newContent, status, diff } = data;
  const diffInput = useMemo<DiffFileInput | undefined>(() => {
    if ((status === "M" || status === "R") && (oldContent == null || newContent == null)) {
      return undefined;
    }
    if ((oldContent ?? "") === (newContent ?? "")) return undefined;
    const oldFile =
      oldContent == null
        ? null
        : {
            name: prevRelPath ?? relPath,
            contents: oldContent,
            cacheKey: pierreCacheKey(
              projectId,
              workspace,
              relPath,
              `old:${prevRelPath ?? relPath}`,
              oldContent,
            ),
          };
    const newFile =
      newContent == null
        ? null
        : {
            name: relPath,
            contents: newContent,
            cacheKey: pierreCacheKey(projectId, workspace, relPath, "new", newContent),
          };
    if (oldFile && newFile) return { oldFile, newFile };
    if (oldFile) return { oldFile, newFile: null };
    if (newFile) return { oldFile: null, newFile };
    return undefined;
  }, [projectId, workspace, relPath, prevRelPath, oldContent, newContent, status]);

  const patchSections = useMemo(
    () => (diffInput ? [] : readPatchSections(projectId, workspace, relPath, diff)),
    [diffInput, projectId, workspace, relPath, diff],
  );
  const patchFiles = useMemo(
    () =>
      patchSections.filter(({ file }) =>
        file.hunks.some((hunk) => hunk.additionCount || hunk.deletionCount),
      ),
    [patchSections],
  );
  const fileDiff = useMemo(() => (diffInput ? readFileDiff(diffInput) : undefined), [diffInput]);
  const lineCounts = useMemo(
    () => countParsedLines(fileDiff ? [fileDiff] : patchFiles.map(({ file }) => file)),
    [fileDiff, patchFiles],
  );
  const focusedPatch = useMemo(
    () =>
      focus && !diffInput
        ? patchFiles.find(({ file }) =>
            fileFocusMatchesPaths(focus.path, [file.name, file.prevName ?? ""]),
          )
        : undefined,
    [diffInput, focus, patchFiles],
  );
  const focusResolution = useMemo(() => {
    if (!focus) return;
    if (diffInput) return resolveDiffFileFocus(data, focus);
    if (!focusedPatch?.raw) {
      if (focus.start === undefined && focus.end === undefined && !focus.excerpt?.trim()) return;
      return { kind: "unavailable" } as const;
    }
    return resolveDiffFileFocus({ ...data, diff: focusedPatch.raw }, focus);
  }, [data, diffInput, focus, focusedPatch]);
  const requested = useMemo<DiffSelection | undefined>(() => {
    if (focusResolution?.kind !== "match") return;
    const { start, end, side } = focusResolution;
    return { range: { start, end, side, endSide: side }, patch: focusedPatch?.file.cacheKey };
  }, [focusResolution, focusedPatch]);
  const [manual, setManual] = useState<{
    data: WorkspaceGitDiffResponse;
    requested?: DiffSelection;
    selection?: DiffSelection;
  }>();
  const [expansion, setExpansion] = useState<{ requested?: DiffSelection; expanded: boolean }>();
  const expandAll =
    expansion && expansion.requested === requested ? expansion.expanded : !!requested;
  const selection =
    manual?.data === data && manual.requested === requested ? manual.selection : requested;
  const setSelection = useCallback(
    (selection?: DiffSelection) => setManual({ data, requested, selection }),
    [data, requested],
  );
  const options = useMemo<FileDiffOptions<undefined, undefined>>(
    () => ({
      theme: PIERRE_THEME,
      themeType: scheme,
      diffStyle: narrow ? "unified" : diffStyle,
      diffIndicators: "classic",
      lineDiffType: "word-alt",
      hunkSeparators: "line-info",
      overflow: wrap ? "wrap" : "scroll",
      expandUnchanged: expandAll,
      disableFileHeader: true,
      enableLineSelection: Boolean(quote),
      onLineSelected: quote ? (range) => setSelection(range ? { range } : undefined) : undefined,
      tokenizeMaxLineLength: 1000,
      unsafeCSS: EEVEE_DIFFS_UNSAFE_CSS,
    }),
    [scheme, diffStyle, narrow, wrap, expandAll, quote, setSelection],
  );

  const extracted = useMemo(() => {
    if (!selection) return undefined;
    if (diffInput) return extractSelectedDiffLines(data, selection.range);
    const section = patchFiles.find(({ file }) => file.cacheKey === selection.patch);
    return section?.raw
      ? extractSelectedDiffLines({ diff: section.raw }, selection.range)
      : undefined;
  }, [data, diffInput, patchFiles, selection]);

  const oldSide = (selection?.range.side ?? selection?.range.endSide) === "deletions";
  const quoteRelPath = selection ? diffQuotePath(data, selection.range) : relPath;
  const anchor: FileAnchor = {
    kind: "file",
    workspace: quoteRoot,
    path: quoteRelPath,
    ...(oldSide ? { revision: "HEAD" } : {}),
  };
  const hostStyle = useMemo<CSSProperties>(() => ({ colorScheme: scheme }), [scheme]);
  const modeChange = diff.includes("\nold mode ") && diff.includes("\nnew mode ");
  const hasEmptyContents =
    (oldContent != null || newContent != null) &&
    (status === "A" || status === "U" || status === "D" || oldContent === newContent);

  const summary = useMemo<DiffSummary>(() => {
    if (!fileDiff && !patchFiles.length) return { ...lineCounts, tools: [] };
    const tools: DocumentTool[] = [
      {
        label: "Side by side",
        icon: Columns2,
        pressed: diffStyle === "split" && !narrow,
        disabled: narrow,
        run: () => {
          const next = diffStyle === "split" ? "unified" : "split";
          setDiffStyle(next);
          persistDiffStyle(next);
        },
      },
    ];
    if (fileDiff)
      tools.push({
        label: "Expand unchanged lines",
        icon: UnfoldVertical,
        pressed: expandAll,
        run: () => setExpansion({ requested, expanded: !expandAll }),
      });
    const patch = () => (fileDiff ? serializeFilePatch(fileDiff) : diff);
    const lines = () =>
      fileDiff && expandAll && newContent != null
        ? expandedPatchLines(patch(), newContent)
        : patchLines(patch());
    return { ...lineCounts, patch, lines, tools };
  }, [fileDiff, patchFiles, diff, newContent, diffStyle, narrow, expandAll, requested, lineCounts]);
  useLayoutEffect(() => {
    publish(summary);
    return () => publish(undefined);
  }, [publish, summary]);

  if (focus && patchFiles.length && !focusedPatch) {
    return (
      <div className="file-diff-banner" role="status">
        {t("Diff content is unavailable.")}
      </div>
    );
  }

  return (
    <PierreWorkerScope>
      <div className="pierre-code-shell" ref={shell}>
        {prevRelPath && (
          <div className="file-diff-banner truncate" title={prevRelPath}>
            {t("Renamed from {path}", { path: prevRelPath })}
          </div>
        )}
        {data.truncated && !diffInput && (
          <div className="file-diff-banner" data-action>
            <span>{t("Diff truncated at 512 KiB.")}</span>
            {openCurrent && status !== "D" && (
              <button type="button" className="tab" onClick={openCurrent}>
                {t("Open the current file")}
              </button>
            )}
          </div>
        )}
        {(focusResolution?.kind === "changed" || focusResolution?.kind === "unavailable") && (
          <div className="file-diff-banner" role="status">
            {t("The quoted text has changed")}
          </div>
        )}
        {fileDiff || patchFiles.length ? (
          <Virtualizer className="pierre-diff-scroll scroll" style={hostStyle}>
            {fileDiff ? (
              <FocusedDiff
                target={requested?.range}
                found={found}
                fileDiff={fileDiff}
                options={options}
                selectedLines={selection?.range ?? null}
                style={hostStyle}
              />
            ) : (
              patchFiles.map(({ file, raw }) => (
                <FocusedDiff
                  target={requested?.patch === file.cacheKey ? requested?.range : undefined}
                  found={patchFiles.length === 1 ? found : undefined}
                  key={file.cacheKey}
                  fileDiff={file}
                  options={{
                    ...options,
                    disableFileHeader: patchFiles.length === 1,
                    enableLineSelection: Boolean(quote && raw),
                    onLineSelected:
                      quote && raw
                        ? (range) =>
                            setSelection(range ? { range, patch: file.cacheKey } : undefined)
                        : undefined,
                  }}
                  selectedLines={
                    selection?.patch === file.cacheKey ? (selection?.range ?? null) : null
                  }
                  style={hostStyle}
                />
              ))
            )}
          </Virtualizer>
        ) : (
          <div className="file-diff-banner" role="status">
            {t(
              modeChange
                ? "File mode changed; no line changes."
                : data.truncated
                  ? "Diff content is unavailable."
                  : hasEmptyContents || patchSections.length
                    ? "No line changes in this diff."
                    : status
                      ? "Diff content is unavailable."
                      : "No changes.",
            )}
          </div>
        )}
        {quote && extracted && selection !== requested && (
          <QuotePill
            anchor={anchor}
            selection={extracted}
            quote={quote}
            clear={() => setSelection(undefined)}
          />
        )}
      </div>
    </PierreWorkerScope>
  );
});

export const PierreCodeView = memo(function PierreCodeView({
  projectId,
  workspace,
  relPath,
  name,
  content,
  quoteRoot,
  quote,
  focusRange,
  found,
  wrap,
}: {
  projectId: ProjectId;
  workspace: WorkspaceKey;
  relPath: string;
  name: string;
  content: string;
  quoteRoot: WorkspaceKey;
  quote?: QuoteAction;
  focusRange?: { start: number; end: number };
  found?: SelectedLineRange;
  wrap: boolean;
}) {
  const { scheme } = useTheme();
  const [selectedLines, setSelectedLines] = useState<SelectedLineRange | null>(null);

  const file = useMemo<FileContents>(
    () => ({
      name,
      contents: content,
      cacheKey: pierreCacheKey(projectId, workspace, relPath, "code", content),
    }),
    [name, content, projectId, workspace, relPath],
  );
  useEffect(() => {
    if (file) setSelectedLines(focusRange ?? null);
  }, [file, focusRange]);

  const options = useMemo<FileOptions<undefined, undefined>>(
    () => ({
      theme: PIERRE_THEME,
      themeType: scheme,
      overflow: wrap ? "wrap" : "scroll",
      disableFileHeader: true,
      enableLineSelection: Boolean(quote),
      onLineSelected: quote ? setSelectedLines : undefined,
      tokenizeMaxLineLength: 1000,
      unsafeCSS: EEVEE_DIFFS_UNSAFE_CSS,
    }),
    [scheme, quote, wrap],
  );
  const extracted = useMemo(
    () => (selectedLines ? extractSelectedFileLines(content, selectedLines) : undefined),
    [content, selectedLines],
  );
  const hostStyle = useMemo<CSSProperties>(() => ({ colorScheme: scheme }), [scheme]);

  return (
    <PierreWorkerScope>
      <div className="pierre-code-shell" data-pierre-code="">
        <Virtualizer className="pierre-diff-scroll scroll" style={hostStyle}>
          <FocusedFile
            target={focusRange}
            found={found}
            file={file}
            options={options}
            selectedLines={selectedLines}
            style={hostStyle}
          />
        </Virtualizer>
        {quote && extracted && selectedLines !== focusRange && (
          <QuotePill
            anchor={{ kind: "file", workspace: quoteRoot, path: relPath }}
            selection={extracted}
            quote={quote}
            clear={() => setSelectedLines(null)}
          />
        )}
      </div>
    </PierreWorkerScope>
  );
});
