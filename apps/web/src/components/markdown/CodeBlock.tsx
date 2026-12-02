import {
  ExpandLessIcon,
  ExpandMoreIcon,
  VisibilityIcon,
  WrapTextIcon,
} from "@earendil-works/elanor-icons-react";
import { CopyButton } from "@earendil-works/elanor-react";
import { useMemo, useState } from "react";
import { detectPreviewKind } from "../../lib/artifact-preview.ts";
import { openArtifactPreview } from "../../lib/artifact-preview-host.ts";
import { highlightCode } from "../../lib/code-highlight.tsx";
import { useI18n } from "../../lib/i18n.ts";
import { EvTooltip } from "../EvTooltip.tsx";

const COLLAPSE_LINE_THRESHOLD = 22;

export function CodeBlock({
  code,
  lang,
  streaming,
}: {
  readonly code: string;
  readonly lang?: string;
  readonly streaming: boolean;
}) {
  const { t } = useI18n();
  const [wrapped, setWrapped] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const lineCount = useMemo(() => (code ? code.split("\n").length : 0), [code]);
  const collapsible = !streaming && lineCount > COLLAPSE_LINE_THRESHOLD;
  const isCollapsed = collapsible && !expanded;
  const highlighted = useMemo(() => highlightCode(code, lang), [code, lang]);
  const displayLang = lang?.trim().split(/\s+/)[0] || undefined;
  const previewKind = !streaming ? detectPreviewKind(lang, code) : undefined;

  return (
    <div
      className="ev-code-block"
      data-language={displayLang}
      data-wrapped={wrapped || undefined}
      data-collapsed={isCollapsed || undefined}
    >
      <div className="ev-code-head">
        <span className="ev-code-lang ev-mono">{displayLang ?? "code"}</span>
        <div className="ev-code-actions">
          {previewKind && (
            <EvTooltip content={t("artifact.previewButton")} side="top">
              <button
                type="button"
                className="ev-code-act-btn ev-code-preview-btn"
                aria-label={t("artifact.previewButton")}
                onClick={() =>
                  openArtifactPreview({
                    kind: previewKind,
                    code,
                    language: displayLang ?? previewKind,
                    title: `${(displayLang ?? previewKind).toUpperCase()} · ${t("artifact.previewTitle")}`,
                  })
                }
              >
                <VisibilityIcon width={14} height={14} />
              </button>
            </EvTooltip>
          )}
          <EvTooltip content={t("transcript.codeWrap")} side="top">
            <button
              type="button"
              className="ev-code-act-btn"
              aria-pressed={wrapped}
              aria-label={t("transcript.codeWrap")}
              onClick={() => setWrapped((prev) => !prev)}
            >
              <WrapTextIcon width={14} height={14} />
            </button>
          </EvTooltip>
          <CopyButton
            value={code}
            aria-label={t("transcript.copyCode")}
            className="ev-code-copy-btn"
          />
        </div>
      </div>

      <div className="ev-code-body">
        <pre className="ev-code-pre">
          <code>{highlighted}</code>
        </pre>
        {isCollapsed && <div className="ev-code-fade" aria-hidden="true" />}
      </div>

      {collapsible && (
        <button
          type="button"
          className="ev-code-expand-btn"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? (
            <>
              <ExpandLessIcon width={15} height={15} />
              <span>{t("transcript.codeCollapse")}</span>
            </>
          ) : (
            <>
              <ExpandMoreIcon width={15} height={15} />
              <span>{t("transcript.codeExpand", { lines: lineCount })}</span>
            </>
          )}
        </button>
      )}
    </div>
  );
}
