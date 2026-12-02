import { useMemo } from "react";
import { highlightCode } from "../../../lib/code-highlight.tsx";
import { useI18n } from "../../../lib/i18n.ts";
import { describeToolStep, type ToolStep } from "../../../lib/transcript.ts";
import type { LightboxImage } from "../../AttachmentLightbox.tsx";
import { ToolBodyFrame } from "./ToolBodyFrame.tsx";
import { ToolRow } from "./ToolRow.tsx";

function formatArgValue(value: unknown): { readonly inline: boolean; readonly text: string } {
  if (typeof value === "string") {
    const multiline = value.includes("\n") || value.length > 100;
    return { inline: !multiline, text: value };
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) {
    return { inline: true, text: String(value) };
  }
  const json = JSON.stringify(value, null, 2);
  return { inline: !json.includes("\n") && json.length <= 80, text: json };
}

function tryFormatJson(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return undefined;
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return undefined;
  }
}

export function KeyValueArgs({
  args,
  skipKeys,
}: {
  readonly args: Record<string, unknown>;
  readonly skipKeys?: ReadonlySet<string>;
}) {
  const entries = Object.entries(args).filter(
    ([k, v]) => v !== undefined && !(skipKeys?.has(k) ?? false),
  );
  if (entries.length === 0) return null;

  return (
    <dl className="ev-tool-kv-grid">
      {entries.map(([key, value]) => {
        const formatted = formatArgValue(value);
        return (
          <div key={key} className="ev-tool-kv-row" data-block={!formatted.inline || undefined}>
            <dt className="ev-tool-kv-key ev-mono">{key}</dt>
            <dd className="ev-tool-kv-val ev-mono">
              {formatted.inline ? (
                <span>{formatted.text}</span>
              ) : (
                <pre className="ev-tool-kv-pre">{formatted.text}</pre>
              )}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

export function GenericToolView({
  step,
  onPreviewImage,
}: {
  readonly step: ToolStep;
  readonly onPreviewImage?: (image: LightboxImage) => void;
}) {
  const { t } = useI18n();
  const headline = useMemo(() => describeToolStep(step), [step]);
  const live =
    step.status === "running" ||
    step.status === "pending" ||
    step.status === "sleeping" ||
    step.status === "waiting";
  const isError = step.status === "error";
  const output = step.outputText ?? step.streamingOutput ?? "";
  const formattedJson = useMemo(() => (output ? tryFormatJson(output) : undefined), [output]);
  const images = step.images ?? [];
  const hasArgs = Object.keys(step.arguments).length > 0;
  const hasDetail =
    hasArgs ||
    output.length > 0 ||
    images.length > 0 ||
    Boolean(step.argumentsError) ||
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
            <span className="ev-tool-path-full ev-mono">
              {headline.namespace ? `${headline.namespace} · ${headline.verb}` : step.name}
            </span>
          }
          copyText={formattedJson ?? output}
          diagnostics={step.diagnostics}
        >
          {step.argumentsError && (
            <div className="ev-tool-error-pad">
              <div className="ev-error-banner">{step.argumentsError}</div>
            </div>
          )}
          {hasArgs && <KeyValueArgs args={step.arguments} />}
          {images.length > 0 && (
            <div className="ev-tool-images">
              {images.map((img, idx) => {
                const src = `data:${img.mimeType};base64,${img.data}`;
                const alt = `${step.name}-image-${idx + 1}`;
                const imgKey = `${step.id}:gimg:${img.mimeType}:${img.data.slice(0, 24)}:${img.data.length}`;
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
          {output.length > 0 && (
            <div className="ev-tool-output-section">
              {isError ? (
                <div className="ev-tool-error-pad">
                  <div className="ev-error-banner">{output}</div>
                </div>
              ) : formattedJson ? (
                <pre className="ev-tool-json-pre ev-mono">
                  {highlightCode(formattedJson, "json")}
                </pre>
              ) : (
                <pre className="ev-tool-plain-pre ev-mono">{output}</pre>
              )}
            </div>
          )}
          {!hasArgs && !output && images.length === 0 && !step.argumentsError && (
            <div className="ev-tool-empty-note">{t("tasks.noOutput")}</div>
          )}
        </ToolBodyFrame>
      ) : undefined}
    </ToolRow>
  );
}
