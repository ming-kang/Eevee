import type { WorkspaceGitDiffResponse } from "@eevee/protocol";
import {
  type DiffFileInput,
  type DiffsMessages,
  i18n as diffsI18n,
  type FileContents,
  type FileDiffOptions,
  type FileOptions,
  type SelectedLineRange,
} from "@pierre/diffs";
import {
  FileDiff,
  File as PierreFile,
  Virtualizer,
  type WorkerInitializationRenderOptions,
  WorkerPoolContextProvider,
  type WorkerPoolOptions,
} from "@pierre/diffs/react";
import { Check, Columns2, Copy, Quote, Rows2, UnfoldVertical, WrapText, X } from "lucide-react";
import {
  type CSSProperties,
  memo,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  diffQuotePath,
  type ExtractedLineSelection,
  extractSelectedDiffLines,
  extractSelectedFileLines,
  type FileFocus,
  fileFocusMatchesPaths,
  resolveDiffFileFocus,
} from "./document-quote.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import {
  countParsedLines,
  pierreCacheKey,
  readFileDiff,
  readPatchSections,
  serializeFilePatch,
} from "./pierre-preview.ts";
import type { Quote as QuoteAction, QuoteAnchor } from "./quote.ts";
import { readStorage, writeStorage } from "./storage.ts";
import { useTheme } from "./theme.ts";
import { useCopyFeedback } from "./ui.tsx";

const DIFF_STYLE_STORAGE_KEY = "eevee-diff-style";
const PIERRE_THEMES = { light: "pierre-light", dark: "pierre-dark" } as const;

const WORKER_POOL_OPTIONS: WorkerPoolOptions = {
  workerFactory: () =>
    new Worker(new URL("./pierre-diffs-worker.ts", import.meta.url), { type: "module" }),
  poolSize: 2,
  mainThreadMaxCharacters: 40_000,
};

const WORKER_HIGHLIGHTER_OPTIONS: WorkerInitializationRenderOptions = {
  theme: PIERRE_THEMES,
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
    --diffs-bg-addition-emphasis-override: color-mix(in oklab, var(--ev-positive) 24%, var(--ev-canvas));
    --diffs-bg-deletion-emphasis-override: color-mix(in oklab, var(--ev-danger) 24%, var(--ev-canvas));
    --diffs-scrollbar-gutter-override: 6px;
  }
  [data-code]::-webkit-scrollbar-thumb {
    background-color: var(--ev-scrollbar);
    border-radius: 3px;
  }
  [data-code]::-webkit-scrollbar-thumb:hover {
    background-color: var(--ev-scrollbar-hover);
  }
  [data-code]::-webkit-scrollbar-track {
    background: var(--ev-surface);
  }
  [data-no-newline],
  [data-gutter-buffer="metadata"] {
    background: var(--ev-canvas);
    color: var(--ev-muted);
  }
  [data-no-newline]::before {
    content: none;
  }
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

function formatLineBadge(start: number, end: number): string {
  return start === end ? `L${start}` : `L${start}–L${end}`;
}

function scrollPierreLine(root: HTMLElement | null, line: number) {
  if (!root || typeof requestAnimationFrame === "undefined") return;
  let attempts = 0;
  const attempt = () => {
    for (const host of root.querySelectorAll("diffs-container")) {
      const element = host.shadowRoot?.querySelector(`[data-line="${line}"]`);
      if (element) {
        element.scrollIntoView({ block: "nearest" });
        return;
      }
    }
    if (++attempts < 10) requestAnimationFrame(attempt);
  };
  requestAnimationFrame(attempt);
}

function CopyButton({
  label,
  successToast,
  getText,
}: {
  label: LocaleKey;
  successToast: LocaleKey;
  getText: () => string;
}) {
  const { t } = useI18n();
  const { feedback, copy } = useCopyFeedback(successToast);
  const title = t(feedback ?? label);
  return (
    <button
      type="button"
      className="icon"
      aria-label={title}
      title={title}
      onClick={() => void copy(getText())}
    >
      {feedback === "Copied" ? <Check /> : <Copy />}
    </button>
  );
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
  const badge = formatLineBadge(selection.start, selection.end);
  return (
    <div className="pierre-quote-pill">
      <button
        type="button"
        className="pierre-quote-btn"
        onClick={() => {
          quote(selection.text, { ...anchor, start: selection.start, end: selection.end });
          clear();
        }}
      >
        <Quote aria-hidden="true" />
        <span>
          {t("Quote {lines}", { lines: anchor.revision ? `${badge} · ${anchor.revision}` : badge })}
        </span>
      </button>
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

export const PierreDiffView = memo(function PierreDiffView({
  projectId,
  data,
  quotePath,
  quote,
  focus,
}: {
  projectId: string;
  data: WorkspaceGitDiffResponse;
  quotePath: string;
  quote?: QuoteAction;
  focus?: FileFocus;
}) {
  const { t } = useI18n();
  const { scheme } = useTheme();
  const [diffStyle, setDiffStyle] = useState<"unified" | "split">(readStoredDiffStyle);
  const [wrap, setWrap] = useState(false);
  const [expandAll, setExpandAll] = useState(false);
  const [selection, setSelection] = useState<{ range: SelectedLineRange; patch?: string }>();
  const scopeRef = useRef<HTMLDivElement>(null);
  const appliedFocus = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (data) {
      setSelection(undefined);
      appliedFocus.current = undefined;
    }
  }, [data]);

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
  const options = useMemo<FileDiffOptions<undefined, undefined>>(
    () => ({
      theme: PIERRE_THEMES,
      themeType: scheme,
      diffStyle,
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
    [scheme, diffStyle, wrap, expandAll, quote],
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
    path: quotePath.endsWith(relPath)
      ? quotePath.slice(0, quotePath.length - relPath.length) + quoteRelPath
      : quoteRelPath,
    ...(oldSide ? { revision: "HEAD" } : {}),
  };
  const focusResolution = useMemo(
    () => (focus ? resolveDiffFileFocus(data, focus) : undefined),
    [data, focus],
  );
  useEffect(() => {
    if (!focus || !focusResolution || focusResolution.kind !== "match") return;
    const key = `${focus.workspace}:${focus.path}:${focusResolution.side}:${focusResolution.start}-${focusResolution.end}:${relPath}`;
    if (appliedFocus.current === key) return;
    appliedFocus.current = key;
    const range: SelectedLineRange = {
      start: focusResolution.start,
      side: focusResolution.side,
      end: focusResolution.end,
      endSide: focusResolution.side,
    };
    if (diffInput) {
      setSelection({ range });
    } else {
      const section = patchFiles.find(({ file }) =>
        fileFocusMatchesPaths(focus.path, [file.name, file.prevName ?? ""]),
      );
      if (section) setSelection({ range, patch: section.file.cacheKey });
    }
    setExpandAll(true);
    scrollPierreLine(scopeRef.current, focusResolution.start);
  }, [diffInput, focus, focusResolution, patchFiles, relPath]);
  const hostStyle = useMemo<CSSProperties>(() => ({ colorScheme: scheme }), [scheme]);
  const modeChange = diff.includes("\nold mode ") && diff.includes("\nnew mode ");
  const hasEmptyContents =
    (oldContent != null || newContent != null) &&
    (status === "A" || status === "U" || status === "D" || oldContent === newContent);

  const setMode = (next: "unified" | "split") => {
    setDiffStyle(next);
    persistDiffStyle(next);
  };

  return (
    <PierreWorkerScope>
      <div ref={scopeRef} style={{ display: "contents" }}>
        <div className="pierre-diff-toolbar">
          <fieldset className="pierre-diff-segment" aria-label={t("Diff layout")}>
            <button
              type="button"
              className="tab"
              aria-pressed={diffStyle === "unified"}
              onClick={() => setMode("unified")}
            >
              <Rows2 aria-hidden="true" /> <span>{t("Unified")}</span>
            </button>
            <button
              type="button"
              className="tab"
              aria-pressed={diffStyle === "split"}
              onClick={() => setMode("split")}
            >
              <Columns2 aria-hidden="true" /> <span>{t("Split")}</span>
            </button>
          </fieldset>
          {prevRelPath && (
            <span className="pierre-diff-rename truncate" title={`${prevRelPath} → ${relPath}`}>
              {prevRelPath} → {relPath}
            </span>
          )}
          {lineCounts.additions + lineCounts.deletions > 0 && (
            <span className="pierre-diff-stat">
              <span data-added>+{lineCounts.additions}</span>{" "}
              <span data-removed>−{lineCounts.deletions}</span>
            </span>
          )}
          <div className="pierre-diff-actions">
            {quote && extracted && (
              <QuotePill
                anchor={anchor}
                selection={extracted}
                quote={quote}
                clear={() => setSelection(undefined)}
              />
            )}
            {(fileDiff || patchFiles.length > 0) && (
              <CopyButton
                label="Copy"
                successToast="Copied"
                getText={() => (fileDiff ? serializeFilePatch(fileDiff) : diff)}
              />
            )}
            {diffInput && (
              <button
                type="button"
                className="icon"
                aria-label={t("Expand unchanged lines")}
                title={t("Expand unchanged lines")}
                aria-pressed={expandAll}
                onClick={() => setExpandAll((current) => !current)}
              >
                <UnfoldVertical />
              </button>
            )}
            <button
              type="button"
              className="icon"
              aria-label={t("Wrap lines")}
              title={t("Wrap lines")}
              aria-pressed={wrap}
              onClick={() => setWrap((current) => !current)}
            >
              <WrapText />
            </button>
          </div>
        </div>
        {data.truncated && !diffInput && (
          <div className="file-diff-banner">{t("Diff truncated at 512 KiB.")}</div>
        )}
        {(focusResolution?.kind === "changed" || focusResolution?.kind === "unavailable") && (
          <div className="file-diff-banner" role="status">
            {t("Quoted source is unavailable")}
          </div>
        )}
        {fileDiff || patchFiles.length ? (
          <Virtualizer className="pierre-diff-scroll scroll" style={hostStyle}>
            {fileDiff ? (
              <FileDiff
                fileDiff={fileDiff}
                options={options}
                selectedLines={selection?.range ?? null}
                style={hostStyle}
              />
            ) : (
              patchFiles.map(({ file, raw }) => (
                <FileDiff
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
  quotePath,
  quote,
  focusRange,
}: {
  projectId: string;
  workspace: number;
  relPath: string;
  name: string;
  content: string;
  quotePath: string;
  quote?: QuoteAction;
  focusRange?: { start: number; end: number };
}) {
  const { scheme } = useTheme();
  const { t } = useI18n();
  const [wrap, setWrap] = useState(false);
  const [selectedLines, setSelectedLines] = useState<SelectedLineRange | null>(null);
  const scopeRef = useRef<HTMLDivElement>(null);
  const appliedFocus = useRef<string | undefined>(undefined);

  const file = useMemo<FileContents>(
    () => ({
      name,
      contents: content,
      cacheKey: pierreCacheKey(projectId, workspace, relPath, "code", content),
    }),
    [name, content, projectId, workspace, relPath],
  );
  useEffect(() => {
    if (file) setSelectedLines(null);
  }, [file]);
  const focusStart = focusRange?.start;
  const focusEnd = focusRange?.end;
  useEffect(() => {
    if (focusStart === undefined || focusEnd === undefined) return;
    const key = `${file.cacheKey}:${focusStart}-${focusEnd}`;
    if (appliedFocus.current === key) return;
    appliedFocus.current = key;
    setSelectedLines({ start: focusStart, end: focusEnd });
    scrollPierreLine(scopeRef.current, focusStart);
  }, [file.cacheKey, focusEnd, focusStart]);

  const options = useMemo<FileOptions<undefined, undefined>>(
    () => ({
      theme: PIERRE_THEMES,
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
      <div className="pierre-code-shell" data-pierre-code="" ref={scopeRef}>
        <div className="pierre-diff-toolbar">
          <div className="pierre-diff-actions">
            {quote && extracted && (
              <QuotePill
                anchor={{ kind: "file", path: quotePath }}
                selection={extracted}
                quote={quote}
                clear={() => setSelectedLines(null)}
              />
            )}
            {content && (
              <CopyButton label="Copy code" successToast="Code copied" getText={() => content} />
            )}
            <button
              type="button"
              className="icon"
              aria-label={t("Wrap lines")}
              title={t("Wrap lines")}
              aria-pressed={wrap}
              onClick={() => setWrap((current) => !current)}
            >
              <WrapText />
            </button>
          </div>
        </div>
        <Virtualizer className="pierre-diff-scroll scroll" style={hostStyle}>
          <PierreFile
            file={file}
            options={options}
            selectedLines={selectedLines}
            style={hostStyle}
          />
        </Virtualizer>
      </div>
    </PierreWorkerScope>
  );
});
