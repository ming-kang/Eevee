import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { highlightCodeLine, languageFromPath } from "../../../lib/code-highlight.tsx";
import { shortPath } from "../../../lib/format.ts";
import { useI18n } from "../../../lib/i18n.ts";
import {
  type DisplayItem,
  diffLinesToUnifiedRows,
  parseUnifiedPatch,
} from "../../../lib/transcript.ts";
import { ToolBodyFrame } from "./ToolBodyFrame.tsx";
import { ToolRow } from "./ToolRow.tsx";

const INITIAL_DIFF_LIMIT = 80;
const INITIAL_WRITE_LIMIT = 60;

export function EditToolView({
  item,
  revealed,
  flashing,
  wrapClass,
  setRootRef,
}: {
  readonly item: Extract<DisplayItem, { kind: "edit" }>;
  readonly revealed: boolean;
  readonly flashing: boolean;
  readonly wrapClass?: string;
  readonly setRootRef: (el: HTMLElement | null) => void;
}) {
  const { t } = useI18n();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [expandedAll, setExpandedAll] = useState(false);

  useEffect(() => {
    if (revealed) {
      rootRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }, [revealed]);

  const setRefs = useCallback(
    (el: HTMLDivElement | null) => {
      rootRef.current = el;
      setRootRef(el);
    },
    [setRootRef],
  );

  const isLive = item.status === "run";
  const isError = item.status === "err";
  const lang = useMemo(() => languageFromPath(item.path), [item.path]);

  const unifiedRows = useMemo(() => {
    if (item.action === "write") return [];
    const base = item.patch ? parseUnifiedPatch(item.patch) : [];
    const raw = base.length > 0 ? base : diffLinesToUnifiedRows(item.diff, item.firstChangedLine);
    return raw.map((row, n) => ({ id: n + 1, row }));
  }, [item.action, item.patch, item.diff, item.firstChangedLine]);

  const writeLines = useMemo(() => {
    if (item.action !== "write") return [];
    const source = item.content ?? item.diff.map((d) => d.text).join("\n");
    if (!source) return [];
    return source
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((text, n) => ({ lineNo: n + 1, text }));
  }, [item.action, item.content, item.diff]);

  const verb = isLive
    ? item.action === "write"
      ? t("transcript.edit.writing")
      : t("transcript.edit.editing")
    : item.action === "write"
      ? t("transcript.edit.wrote")
      : t("transcript.edit.edited");

  const headline = {
    category: "edit" as const,
    verb,
    target: shortPath(item.path),
    targetTooltip: item.path,
  };

  const diffStatNode = isError ? (
    <span className="ev-tool-meta-pill" data-tone="danger">
      {t("transcript.failed")}
    </span>
  ) : item.added > 0 || item.removed > 0 ? (
    <span className="ev-mono ev-num ev-diff-counts">
      {item.added > 0 && <span className="ev-plus">+{item.added}</span>}
      {item.removed > 0 && <span className="ev-minus">−{item.removed}</span>}
    </span>
  ) : undefined;

  const hasLineNumbers = unifiedRows.some(
    ({ row }) => row.kind !== "hunk" && (row.oldLine !== undefined || row.newLine !== undefined),
  );

  const visibleDiffRows =
    expandedAll || unifiedRows.length <= INITIAL_DIFF_LIMIT
      ? unifiedRows
      : unifiedRows.slice(0, INITIAL_DIFF_LIMIT);

  const visibleWriteLines =
    expandedAll || writeLines.length <= INITIAL_WRITE_LIMIT
      ? writeLines
      : writeLines.slice(0, INITIAL_WRITE_LIMIT);

  const copyPayload =
    item.action === "write"
      ? (item.content ?? writeLines.map((l) => l.text).join("\n"))
      : (item.patch ??
        item.diff
          .map((l) => `${l.k === "add" ? "+" : l.k === "del" ? "-" : " "}${l.text}`)
          .join("\n"));

  const hasDetail =
    Boolean(item.error) ||
    unifiedRows.length > 0 ||
    writeLines.length > 0 ||
    Boolean(item.diagnostics && item.diagnostics.length > 0);

  return (
    <ToolRow
      ref={setRefs}
      itemKey={item.key}
      wrapClass={[wrapClass, flashing ? "flash" : undefined].filter(Boolean).join(" ") || undefined}
      headline={headline}
      live={isLive}
      error={isError}
      forceOpen={revealed || isError}
      durationMs={item.durationMs}
      extraMeta={diffStatNode}
    >
      {hasDetail ? (
        <ToolBodyFrame
          headerLeft={
            <>
              <span className="ev-tool-path-full ev-mono ev-truncate" title={item.path}>
                {item.path}
              </span>
              {lang && <span className="ev-tool-lang-tag ev-mono">{lang}</span>}
            </>
          }
          copyText={copyPayload}
          diagnostics={item.diagnostics}
        >
          {item.error ? (
            <div className="ev-tool-error-pad">
              <div className="ev-error-banner">{item.error}</div>
            </div>
          ) : item.action === "write" && writeLines.length > 0 ? (
            <div className="ev-tool-code-scroll">
              <div className="ev-code-lines ev-mono">
                {visibleWriteLines.map((entry) => (
                  <div key={`${item.key}:w:${entry.lineNo}`} className="ev-code-line">
                    <span className="ev-code-ln ev-num">{entry.lineNo}</span>
                    <span className="ev-code-text">{highlightCodeLine(entry.text, lang)}</span>
                  </div>
                ))}
              </div>
              {writeLines.length > INITIAL_WRITE_LIMIT && (
                <button
                  type="button"
                  className="ev-tool-expand-more"
                  onClick={() => setExpandedAll((prev) => !prev)}
                >
                  {expandedAll
                    ? t("transcript.codeCollapse")
                    : t("transcript.codeExpand", { lines: writeLines.length })}
                </button>
              )}
            </div>
          ) : unifiedRows.length > 0 ? (
            <div className="ev-tool-code-scroll">
              <div className="ev-udiff ev-mono" data-numbered={hasLineNumbers || undefined}>
                {visibleDiffRows.map(({ id, row }) => {
                  if (row.kind === "hunk") {
                    return (
                      <div key={`${item.key}:h:${id}`} className="ev-udiff-hunk">
                        {row.header}
                      </div>
                    );
                  }
                  return (
                    <div key={`${item.key}:r:${id}`} className={`ev-udiff-line ${row.kind}`}>
                      {hasLineNumbers && (
                        <>
                          <span className="ev-udiff-ln ev-num">{row.oldLine ?? ""}</span>
                          <span className="ev-udiff-ln ev-num">{row.newLine ?? ""}</span>
                        </>
                      )}
                      <span className="ev-udiff-sign" aria-hidden="true">
                        {row.kind === "add" ? "+" : row.kind === "del" ? "−" : " "}
                      </span>
                      <span className="ev-udiff-code">{highlightCodeLine(row.text, lang)}</span>
                    </div>
                  );
                })}
              </div>
              {unifiedRows.length > INITIAL_DIFF_LIMIT && (
                <button
                  type="button"
                  className="ev-tool-expand-more"
                  onClick={() => setExpandedAll((prev) => !prev)}
                >
                  {expandedAll
                    ? t("transcript.codeCollapse")
                    : t("transcript.tool.moreLines", {
                        count: unifiedRows.length - INITIAL_DIFF_LIMIT,
                      })}
                </button>
              )}
            </div>
          ) : null}
        </ToolBodyFrame>
      ) : undefined}
    </ToolRow>
  );
}
