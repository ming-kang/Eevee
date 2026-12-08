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
  MultiFileDiff,
  PatchDiff,
  File as PierreFile,
  Virtualizer,
  type WorkerInitializationRenderOptions,
  WorkerPoolContextProvider,
  type WorkerPoolOptions,
} from "@pierre/diffs/react";
import { Columns2, Quote, Rows2, UnfoldVertical, WrapText, X } from "lucide-react";
import { type CSSProperties, memo, type ReactNode, useEffect, useMemo, useState } from "react";
import { extractSelectedDiffLines, extractSelectedFileLines } from "./file-tree.ts";
import { useI18n } from "./i18n.tsx";
import { anchoredQuote } from "./quote.ts";
import { useTheme } from "./theme.ts";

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
  noNewlineAtEndOfFile: "文件末尾无换行符",
};

const EEVEE_DIFFS_UNSAFE_CSS = `
  :host {
    --diffs-font-family: var(--ev-font-mono);
    --diffs-header-font-family: var(--ev-font-system-sans);
    --diffs-font-size: 12.5px;
    --diffs-line-height: 20px;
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
`;

function readStoredDiffStyle(): "unified" | "split" {
  try {
    return window.localStorage.getItem(DIFF_STYLE_STORAGE_KEY) === "split" ? "split" : "unified";
  } catch {
    return "unified";
  }
}

function persistDiffStyle(style: "unified" | "split") {
  try {
    window.localStorage.setItem(DIFF_STYLE_STORAGE_KEY, style);
  } catch {}
}

function useSyncDiffsLocale() {
  const { locale } = useI18n();
  useEffect(() => {
    if (locale === "zh-CN") {
      diffsI18n.set({ locale: "zh-CN", messages: ZH_DIFFS_MESSAGES });
    } else {
      diffsI18n.set({ locale: "en", messages: {} });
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

export const PierreDiffView = memo(function PierreDiffView({
  data,
  revision,
  quotePath,
  quote,
}: {
  data: WorkspaceGitDiffResponse;
  revision: number;
  quotePath: string;
  quote?: (text: string) => void;
}) {
  const { t } = useI18n();
  const { scheme } = useTheme();
  const [diffStyle, setDiffStyle] = useState<"unified" | "split">(readStoredDiffStyle);
  const [wrap, setWrap] = useState(false);
  const [expandAll, setExpandAll] = useState(false);
  const [selectedLines, setSelectedLines] = useState<SelectedLineRange | null>(null);

  const hasFullContents = data.oldContent !== undefined || data.newContent !== undefined;
  const cacheBase = `${data.workspace}:${data.relPath}:${revision}`;

  useEffect(() => {
    if (cacheBase) setSelectedLines(null);
  }, [cacheBase]);

  const diffInput = useMemo<DiffFileInput | undefined>(() => {
    if (!hasFullContents) return undefined;
    const oldFile: FileContents | null =
      data.oldContent == null
        ? null
        : {
            name: data.prevRelPath ?? data.relPath,
            contents: data.oldContent,
            cacheKey: `${cacheBase}:old:${data.oldContent.length}`,
          };
    const newFile: FileContents | null =
      data.newContent == null
        ? null
        : {
            name: data.relPath,
            contents: data.newContent,
            cacheKey: `${cacheBase}:new:${data.newContent.length}`,
          };
    if (oldFile && newFile) return { oldFile, newFile };
    if (oldFile) return { oldFile, newFile: null };
    if (newFile) return { oldFile: null, newFile };
    return undefined;
  }, [
    hasFullContents,
    data.oldContent,
    data.newContent,
    data.prevRelPath,
    data.relPath,
    cacheBase,
  ]);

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
      onLineSelected: quote ? setSelectedLines : undefined,
      tokenizeMaxLineLength: 1000,
      unsafeCSS: EEVEE_DIFFS_UNSAFE_CSS,
    }),
    [scheme, diffStyle, wrap, expandAll, quote],
  );

  const extractedSelection = useMemo(
    () => (selectedLines ? extractSelectedDiffLines(data, selectedLines) : undefined),
    [data, selectedLines],
  );

  const hostStyle = useMemo<CSSProperties>(() => ({ colorScheme: scheme }), [scheme]);

  const setMode = (next: "unified" | "split") => {
    setDiffStyle(next);
    persistDiffStyle(next);
  };

  return (
    <PierreWorkerScope>
      <div className="pierre-diff-toolbar">
        <fieldset className="pierre-diff-segment" aria-label={t("Diff layout")}>
          <button
            type="button"
            className="tab"
            aria-pressed={diffStyle === "unified"}
            onClick={() => setMode("unified")}
          >
            <Rows2 aria-hidden="true" />
            <span>{t("Unified")}</span>
          </button>
          <button
            type="button"
            className="tab"
            aria-pressed={diffStyle === "split"}
            onClick={() => setMode("split")}
          >
            <Columns2 aria-hidden="true" />
            <span>{t("Split")}</span>
          </button>
        </fieldset>
        {data.prevRelPath && (
          <span
            className="pierre-diff-rename truncate"
            title={`${data.prevRelPath} → ${data.relPath}`}
          >
            {data.prevRelPath} → {data.relPath}
          </span>
        )}
        <div className="pierre-diff-actions">
          {quote && extractedSelection && (
            <div className="pierre-quote-pill">
              <button
                type="button"
                className="pierre-quote-btn"
                onClick={() => {
                  quote(
                    anchoredQuote(
                      {
                        kind: "file",
                        path: quotePath,
                        start: extractedSelection.start,
                        end: extractedSelection.end,
                      },
                      extractedSelection.text,
                    ),
                  );
                  setSelectedLines(null);
                }}
              >
                <Quote aria-hidden="true" />
                <span>
                  {t("Quote {lines}", {
                    lines: formatLineBadge(extractedSelection.start, extractedSelection.end),
                  })}
                </span>
              </button>
              <button
                type="button"
                className="pierre-quote-clear"
                aria-label={t("Clear selection")}
                title={t("Clear selection")}
                onClick={() => setSelectedLines(null)}
              >
                <X aria-hidden="true" />
              </button>
            </div>
          )}
          {hasFullContents && (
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
      {data.truncated && <div className="file-diff-banner">{t("Diff truncated at 512 KiB.")}</div>}
      <Virtualizer className="pierre-diff-scroll scroll" style={hostStyle}>
        {diffInput ? (
          <MultiFileDiff
            {...diffInput}
            options={options}
            selectedLines={selectedLines}
            style={hostStyle}
          />
        ) : (
          <PatchDiff
            patch={data.diff}
            options={options}
            selectedLines={selectedLines}
            style={hostStyle}
          />
        )}
      </Virtualizer>
    </PierreWorkerScope>
  );
});

export const PierreCodeView = memo(function PierreCodeView({
  name,
  content,
  cacheKey,
  quotePath,
  quote,
}: {
  name: string;
  content: string;
  cacheKey: string;
  quotePath: string;
  quote?: (text: string) => void;
}) {
  const { t } = useI18n();
  const { scheme } = useTheme();
  const [selectedLines, setSelectedLines] = useState<SelectedLineRange | null>(null);

  useEffect(() => {
    if (cacheKey) setSelectedLines(null);
  }, [cacheKey]);

  const file = useMemo<FileContents>(
    () => ({
      name,
      contents: content,
      cacheKey: `${cacheKey}:${content.length}`,
    }),
    [name, content, cacheKey],
  );

  const options = useMemo<FileOptions<undefined, undefined>>(
    () => ({
      theme: PIERRE_THEMES,
      themeType: scheme,
      overflow: "scroll",
      disableFileHeader: true,
      enableLineSelection: Boolean(quote),
      onLineSelected: quote ? setSelectedLines : undefined,
      tokenizeMaxLineLength: 1000,
      unsafeCSS: EEVEE_DIFFS_UNSAFE_CSS,
    }),
    [scheme, quote],
  );

  const extractedSelection = useMemo(
    () => (selectedLines ? extractSelectedFileLines(content, selectedLines) : undefined),
    [content, selectedLines],
  );

  const hostStyle = useMemo<CSSProperties>(() => ({ colorScheme: scheme }), [scheme]);

  return (
    <PierreWorkerScope>
      <div className="pierre-code-shell">
        {quote && extractedSelection && (
          <div className="pierre-code-floating-quote">
            <div className="pierre-quote-pill">
              <button
                type="button"
                className="pierre-quote-btn"
                onClick={() => {
                  quote(
                    anchoredQuote(
                      {
                        kind: "file",
                        path: quotePath,
                        start: extractedSelection.start,
                        end: extractedSelection.end,
                      },
                      extractedSelection.text,
                    ),
                  );
                  setSelectedLines(null);
                }}
              >
                <Quote aria-hidden="true" />
                <span>
                  {t("Quote {lines}", {
                    lines: formatLineBadge(extractedSelection.start, extractedSelection.end),
                  })}
                </span>
              </button>
              <button
                type="button"
                className="pierre-quote-clear"
                aria-label={t("Clear selection")}
                title={t("Clear selection")}
                onClick={() => setSelectedLines(null)}
              >
                <X aria-hidden="true" />
              </button>
            </div>
          </div>
        )}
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
