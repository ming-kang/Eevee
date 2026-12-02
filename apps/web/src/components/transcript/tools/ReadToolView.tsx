import { DescriptionIcon, FolderIcon } from "@earendil-works/elanor-icons-react";
import { type ReactNode, useMemo, useState } from "react";
import { highlightCodeLine, languageFromPath } from "../../../lib/code-highlight.tsx";
import { shortPath } from "../../../lib/format.ts";
import { useI18n } from "../../../lib/i18n.ts";
import { describeToolStep, parseGrepOutput, type ToolStep } from "../../../lib/transcript.ts";
import type { LightboxImage } from "../../AttachmentLightbox.tsx";
import { ToolBodyFrame } from "./ToolBodyFrame.tsx";
import { ToolRow } from "./ToolRow.tsx";

const INITIAL_READ_LINES = 60;
const INITIAL_LIST_ITEMS = 30;
const INITIAL_GREP_FILES = 12;

function highlightGrepText(
  text: string,
  pattern: string | undefined,
  ignoreCase: boolean,
  literal: boolean,
): ReactNode {
  if (!pattern || pattern.length === 0 || text.length > 600) return text;
  let re: RegExp;
  try {
    const source = literal ? pattern.replace(/[.*+?^$()|[\]\\]/g, "\\$&") : pattern;
    re = new RegExp(source, ignoreCase ? "gi" : "g");
  } catch {
    return text;
  }
  const parts: ReactNode[] = [];
  let last = 0;
  let count = 0;
  for (const m of text.matchAll(re)) {
    const idx = m.index ?? -1;
    const hit = m[0];
    if (idx < 0 || hit.length === 0) break;
    if (idx > last) parts.push(text.slice(last, idx));
    parts.push(
      <mark key={`m:${idx}:${count}`} className="ev-grep-mark">
        {hit}
      </mark>,
    );
    last = idx + hit.length;
    count += 1;
    if (count >= 12) break;
  }
  if (parts.length === 0) return text;
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

export function ReadToolView({
  step,
  onPreviewImage,
}: {
  readonly step: ToolStep;
  readonly onPreviewImage?: (image: LightboxImage) => void;
}) {
  const { t } = useI18n();
  const [expandedAll, setExpandedAll] = useState(false);

  const headline = useMemo(() => describeToolStep(step), [step]);
  const live =
    step.status === "running" ||
    step.status === "pending" ||
    step.status === "sleeping" ||
    step.status === "waiting";
  const isError = step.status === "error";
  const output = step.outputText ?? step.streamingOutput ?? "";
  const lower = step.name.toLowerCase();

  const startLine =
    typeof step.arguments.offset === "number" && step.arguments.offset > 0
      ? Math.floor(step.arguments.offset)
      : 1;

  const readLines = useMemo(() => {
    if (lower !== "read" || !output) return [];
    return output
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((text, n) => ({ lineNo: startLine + n, text }));
  }, [lower, output, startLine]);

  const grepGroups = useMemo(() => {
    if (lower !== "grep" || !output) return [];
    return parseGrepOutput(output).map((group) => ({
      file: group.file,
      matches: group.matches.map((m, n) => ({ id: n + 1, ...m })),
    }));
  }, [lower, output]);

  const listEntries = useMemo(() => {
    if ((lower !== "find" && lower !== "ls") || !output) return [];
    return output
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
  }, [lower, output]);

  if (lower === "read") {
    const path = typeof step.arguments.path === "string" ? step.arguments.path : "";
    const lang = languageFromPath(path);
    const images = step.images ?? [];
    const visibleLines =
      expandedAll || readLines.length <= INITIAL_READ_LINES
        ? readLines
        : readLines.slice(0, INITIAL_READ_LINES);
    const hasDetail =
      images.length > 0 ||
      readLines.length > 0 ||
      Boolean(step.diagnostics && step.diagnostics.length > 0);

    return (
      <ToolRow
        headline={headline}
        live={live}
        error={isError}
        waiting={step.status === "waiting" || step.status === "sleeping"}
        forceOpen={isError || images.length > 0}
        durationMs={step.durationMs}
      >
        {hasDetail ? (
          <ToolBodyFrame
            headerLeft={
              <>
                <span className="ev-tool-path-full ev-mono ev-truncate" title={path}>
                  {path || step.label}
                </span>
                {lang && <span className="ev-tool-lang-tag ev-mono">{lang}</span>}
              </>
            }
            copyText={output || path}
            diagnostics={step.diagnostics}
          >
            {images.length > 0 && (
              <div className="ev-tool-images">
                {images.map((img, idx) => {
                  const src = `data:${img.mimeType};base64,${img.data}`;
                  const alt = path ? shortPath(path) : `image-${idx + 1}`;
                  const imgKey = `${step.id}:img:${img.mimeType}:${img.data.slice(0, 24)}:${img.data.length}`;
                  return (
                    <button
                      key={imgKey}
                      type="button"
                      className="ev-tool-image-btn"
                      onClick={() => onPreviewImage?.({ src, alt })}
                    >
                      <img src={src} alt={alt} className="ev-tool-image-thumb" />
                      <span className="ev-tool-image-meta ev-mono">{img.mimeType}</span>
                    </button>
                  );
                })}
              </div>
            )}
            {isError && output ? (
              <div className="ev-tool-error-pad">
                <div className="ev-error-banner">{output}</div>
              </div>
            ) : readLines.length > 0 ? (
              <div className="ev-tool-code-scroll">
                <div className="ev-code-lines ev-mono">
                  {visibleLines.map((entry) => (
                    <div key={`${step.id}:l:${entry.lineNo}`} className="ev-code-line">
                      <span className="ev-code-ln ev-num">{entry.lineNo}</span>
                      <span className="ev-code-text">{highlightCodeLine(entry.text, lang)}</span>
                    </div>
                  ))}
                </div>
                {readLines.length > INITIAL_READ_LINES && (
                  <button
                    type="button"
                    className="ev-tool-expand-more"
                    onClick={() => setExpandedAll((prev) => !prev)}
                  >
                    {expandedAll
                      ? t("transcript.codeCollapse")
                      : t("transcript.codeExpand", { lines: readLines.length })}
                  </button>
                )}
              </div>
            ) : null}
          </ToolBodyFrame>
        ) : undefined}
      </ToolRow>
    );
  }

  if (lower === "grep") {
    const pattern =
      typeof step.arguments.pattern === "string"
        ? step.arguments.pattern
        : typeof step.arguments.query === "string"
          ? step.arguments.query
          : undefined;
    const ignoreCase = step.arguments.ignoreCase === true;
    const literal = step.arguments.literal === true;
    const visibleGroups =
      expandedAll || grepGroups.length <= INITIAL_GREP_FILES
        ? grepGroups
        : grepGroups.slice(0, INITIAL_GREP_FILES);
    const hasDetail = output.length > 0 || Boolean(step.diagnostics && step.diagnostics.length > 0);

    return (
      <ToolRow
        headline={headline}
        live={live}
        error={isError}
        forceOpen={isError}
        durationMs={step.durationMs}
      >
        {hasDetail ? (
          <ToolBodyFrame
            headerLeft={
              pattern ? (
                <span className="ev-tool-path-full ev-mono ev-truncate">/{pattern}/</span>
              ) : undefined
            }
            copyText={output}
            diagnostics={step.diagnostics}
          >
            {isError ? (
              <div className="ev-tool-error-pad">
                <div className="ev-error-banner">{output}</div>
              </div>
            ) : grepGroups.length === 0 ? (
              <div className="ev-tool-empty-note">
                {output || t("transcript.tool.meta.noMatches")}
              </div>
            ) : (
              <div className="ev-grep-groups">
                {visibleGroups.map((group) => (
                  <div key={group.file} className="ev-grep-file-group">
                    <div className="ev-grep-file-head">
                      <span className="ev-mono ev-truncate" title={group.file}>
                        {shortPath(group.file)}
                      </span>
                      <span className="ev-grep-file-count ev-num">
                        {group.matches.filter((m) => !m.context).length}
                      </span>
                    </div>
                    <div className="ev-grep-lines ev-mono">
                      {group.matches.map((m) => (
                        <div
                          key={`${group.file}:${m.id}`}
                          className="ev-grep-line"
                          data-context={m.context || undefined}
                        >
                          <span className="ev-grep-ln ev-num">{m.line ?? ""}</span>
                          <span className="ev-grep-text">
                            {m.context
                              ? m.text
                              : highlightGrepText(m.text, pattern, ignoreCase, literal)}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
                {grepGroups.length > INITIAL_GREP_FILES && (
                  <button
                    type="button"
                    className="ev-tool-expand-more"
                    onClick={() => setExpandedAll((prev) => !prev)}
                  >
                    {expandedAll
                      ? t("transcript.collapseUser")
                      : t("transcript.tool.moreFiles", {
                          count: grepGroups.length - INITIAL_GREP_FILES,
                        })}
                  </button>
                )}
              </div>
            )}
          </ToolBodyFrame>
        ) : undefined}
      </ToolRow>
    );
  }

  const noFiles = listEntries.length === 1 && /no files found/i.test(listEntries[0] ?? "");
  const visibleEntries =
    expandedAll || listEntries.length <= INITIAL_LIST_ITEMS
      ? listEntries
      : listEntries.slice(0, INITIAL_LIST_ITEMS);
  const hasDetail = output.length > 0 || Boolean(step.diagnostics && step.diagnostics.length > 0);

  return (
    <ToolRow
      headline={headline}
      live={live}
      error={isError}
      forceOpen={isError}
      durationMs={step.durationMs}
    >
      {hasDetail ? (
        <ToolBodyFrame
          headerLeft={
            typeof step.arguments.path === "string" ? (
              <span className="ev-tool-path-full ev-mono ev-truncate">{step.arguments.path}</span>
            ) : undefined
          }
          copyText={output}
          diagnostics={step.diagnostics}
        >
          {isError ? (
            <div className="ev-tool-error-pad">
              <div className="ev-error-banner">{output}</div>
            </div>
          ) : noFiles || listEntries.length === 0 ? (
            <div className="ev-tool-empty-note">
              {output || t("transcript.tool.meta.noMatches")}
            </div>
          ) : (
            <div className="ev-file-list-wrap">
              <div className="ev-file-list ev-mono">
                {visibleEntries.map((entry) => {
                  const isDir = entry.endsWith("/");
                  return (
                    <div key={entry} className="ev-file-list-row" data-dir={isDir || undefined}>
                      {isDir ? (
                        <FolderIcon width={12} height={12} className="ev-file-list-icon" />
                      ) : (
                        <DescriptionIcon width={12} height={12} className="ev-file-list-icon" />
                      )}
                      <span className="ev-truncate">{entry}</span>
                    </div>
                  );
                })}
              </div>
              {listEntries.length > INITIAL_LIST_ITEMS && (
                <button
                  type="button"
                  className="ev-tool-expand-more"
                  onClick={() => setExpandedAll((prev) => !prev)}
                >
                  {expandedAll
                    ? t("transcript.collapseUser")
                    : t("transcript.tool.moreItems", {
                        count: listEntries.length - INITIAL_LIST_ITEMS,
                      })}
                </button>
              )}
            </div>
          )}
        </ToolBodyFrame>
      ) : undefined}
    </ToolRow>
  );
}
