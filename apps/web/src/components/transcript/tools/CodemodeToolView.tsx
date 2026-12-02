import { useMemo, useState } from "react";
import { highlightCode } from "../../../lib/code-highlight.tsx";
import { formatDurationMs } from "../../../lib/format.ts";
import { useI18n } from "../../../lib/i18n.ts";
import {
  describeNestedCall,
  describeToolStep,
  type NestedToolCallView,
  parseCodemodeOutput,
  type ToolStep,
} from "../../../lib/transcript.ts";
import type { LightboxImage } from "../../AttachmentLightbox.tsx";
import { ToolBodyFrame } from "./ToolBodyFrame.tsx";
import { ToolRow } from "./ToolRow.tsx";

const INITIAL_CALLS_LIMIT = 8;

function NestedCallRow({ call }: { readonly call: NestedToolCallView }) {
  const described = useMemo(() => describeNestedCall(call), [call]);
  const isLive = call.status === "running";
  const isErr = call.status === "error";
  const isCancelled = call.status === "cancelled";

  return (
    <div className="ev-cm-call-row" data-status={call.status}>
      <span className="ev-cm-call-glyph" data-status={call.status} aria-hidden="true">
        {isLive ? "◌" : isErr ? "✕" : isCancelled ? "–" : "✓"}
      </span>
      <span className={`ev-cm-call-verb${isLive ? " ev-shiny" : ""}`}>{described.verb}</span>
      {described.target && (
        <span className="ev-cm-call-target ev-mono ev-truncate">{described.target}</span>
      )}
      {call.durationMs !== undefined && call.durationMs >= 100 && (
        <span className="ev-cm-call-dur ev-mono ev-num">
          {call.durationMs >= 1000
            ? formatDurationMs(call.durationMs)
            : `${Math.round(call.durationMs)}ms`}
        </span>
      )}
      {call.error && <div className="ev-cm-call-err">{call.error}</div>}
    </div>
  );
}

export function CodemodeToolView({
  step,
  onPreviewImage,
}: {
  readonly step: ToolStep;
  readonly onPreviewImage?: (image: LightboxImage) => void;
}) {
  const { t } = useI18n();
  const [viewTab, setViewTab] = useState<"output" | "script">("output");
  const [showAllCalls, setShowAllCalls] = useState(false);

  const headline = useMemo(() => describeToolStep(step), [step]);
  const live =
    step.status === "running" ||
    step.status === "pending" ||
    step.status === "sleeping" ||
    step.status === "waiting";
  const isError = step.status === "error";

  const code = typeof step.arguments.code === "string" ? step.arguments.code : "";
  const codeLineCount = useMemo(
    () => (code ? code.replace(/\r\n/g, "\n").split("\n").length : 0),
    [code],
  );
  const output = step.outputText ?? step.streamingOutput ?? "";
  const outputSections = useMemo(
    () => parseCodemodeOutput(output).map((sec, n) => ({ id: n + 1, ...sec })),
    [output],
  );
  const calls = step.nestedCalls ?? [];
  const images = step.images ?? [];

  const visibleCalls =
    showAllCalls || calls.length <= INITIAL_CALLS_LIMIT
      ? calls
      : calls.slice(0, INITIAL_CALLS_LIMIT);

  const hasOutput = outputSections.length > 0 || images.length > 0;
  const activeTab = !hasOutput && code.length > 0 && calls.length === 0 ? "script" : viewTab;

  const hasDetail =
    calls.length > 0 ||
    hasOutput ||
    code.length > 0 ||
    Boolean(step.diagnostics && step.diagnostics.length > 0);

  return (
    <ToolRow
      headline={headline}
      live={live}
      error={isError}
      waiting={step.status === "waiting" || step.status === "sleeping"}
      forceOpen={isError}
      durationMs={step.durationMs}
    >
      {hasDetail ? (
        <ToolBodyFrame
          headerLeft={
            <div className="ev-cm-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "output"}
                className="ev-cm-tab"
                data-active={activeTab === "output" || undefined}
                onClick={() => setViewTab("output")}
              >
                {t("transcript.tool.codemode.resultTab")}
              </button>
              {code.length > 0 && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "script"}
                  className="ev-cm-tab"
                  data-active={activeTab === "script" || undefined}
                  onClick={() => setViewTab("script")}
                >
                  {t("transcript.tool.codemode.scriptTab", { lines: codeLineCount })}
                </button>
              )}
            </div>
          }
          copyText={activeTab === "script" ? code : output || code}
          copyLabel={
            activeTab === "script" ? t("transcript.copyCode") : t("transcript.tool.copyOutput")
          }
          diagnostics={step.diagnostics}
        >
          {activeTab === "script" ? (
            <pre className="ev-tool-json-pre ev-mono">{highlightCode(code, "javascript")}</pre>
          ) : (
            <div className="ev-cm-body">
              {calls.length > 0 && (
                <div className="ev-cm-calls">
                  {visibleCalls.map((call) => (
                    <NestedCallRow key={`${step.id}:nc:${call.id}`} call={call} />
                  ))}
                  {calls.length > INITIAL_CALLS_LIMIT && (
                    <button
                      type="button"
                      className="ev-tool-expand-more"
                      onClick={() => setShowAllCalls((prev) => !prev)}
                    >
                      {showAllCalls
                        ? t("transcript.collapseUser")
                        : t("transcript.tool.moreItems", {
                            count: calls.length - INITIAL_CALLS_LIMIT,
                          })}
                    </button>
                  )}
                </div>
              )}

              {images.length > 0 && (
                <div className="ev-tool-images">
                  {images.map((img, idx) => {
                    const src = `data:${img.mimeType};base64,${img.data}`;
                    const alt = `codemode-image-${idx + 1}`;
                    const imgKey = `${step.id}:cmimg:${img.mimeType}:${img.data.slice(0, 24)}:${img.data.length}`;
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
              ) : outputSections.length > 0 ? (
                <div className="ev-cm-outputs">
                  {outputSections.map((sec) => (
                    <div
                      key={`${step.id}:sec:${sec.id}`}
                      className="ev-cm-output-sec"
                      data-kind={sec.kind}
                    >
                      {sec.title && <div className="ev-cm-output-title ev-mono">{sec.title}</div>}
                      {sec.kind === "console" && (
                        <div className="ev-cm-output-title ev-mono">console</div>
                      )}
                      <pre className="ev-tool-plain-pre ev-mono">{sec.content}</pre>
                    </div>
                  ))}
                </div>
              ) : calls.length === 0 && images.length === 0 ? (
                <div className="ev-tool-empty-note">{t("tasks.noOutput")}</div>
              ) : null}
            </div>
          )}
        </ToolBodyFrame>
      ) : undefined}
    </ToolRow>
  );
}
