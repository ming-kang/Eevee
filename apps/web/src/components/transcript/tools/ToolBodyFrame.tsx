import { CheckIcon, ContentCopyIcon, WrapTextIcon } from "@earendil-works/elanor-icons-react";
import { type ReactNode, useCallback, useState } from "react";
import { useI18n } from "../../../lib/i18n.ts";
import { copyToClipboard } from "../../../lib/markdown-utils.ts";
import { showToast } from "../../../lib/toasts.ts";
import type { ToolDiagnosticItem } from "../../../lib/transcript.ts";
import { EvTooltip } from "../../EvTooltip.tsx";

function diagnosticTone(severity: string): "negative" | "warning" | "info" | "muted" {
  const normalized = severity.toLowerCase();
  if (normalized === "error") return "negative";
  if (normalized === "warning" || normalized === "warn") return "warning";
  if (normalized === "info") return "info";
  return "muted";
}

export function ToolDiagnosticsList({
  diagnostics,
}: {
  readonly diagnostics: readonly ToolDiagnosticItem[] | undefined;
}) {
  if (!diagnostics || diagnostics.length === 0) return null;
  const seen = new Map<string, number>();
  return (
    <div className="ev-diagnostic-list ev-tool-diagnostics">
      {diagnostics.map((diag) => {
        const baseKey = `${diag.severity}:${diag.code ?? ""}:${diag.message}`;
        const count = seen.get(baseKey) ?? 0;
        seen.set(baseKey, count + 1);
        const key = count === 0 ? baseKey : `${baseKey}#${count}`;
        return (
          <div key={key} className="ev-diagnostic-item">
            <span className="eevee-badge" data-tone={diagnosticTone(diag.severity)}>
              {diag.severity}
            </span>
            {diag.code && <span className="ev-chip-id">{diag.code}</span>}
            <span>{diag.message}</span>
          </div>
        );
      })}
    </div>
  );
}

export function ToolCopyIconButton({
  text,
  label,
}: {
  readonly text: string;
  readonly label?: string;
}) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);

  const handleCopy = useCallback(async () => {
    const ok = await copyToClipboard(text);
    if (!ok) return;
    setCopied(true);
    showToast(t("transcript.copied"));
    window.setTimeout(() => setCopied(false), 1200);
  }, [text, t]);

  const title = label ?? t("transcript.copyCode");
  return (
    <EvTooltip content={copied ? t("transcript.copied") : title} side="top">
      <button
        type="button"
        className="ev-tool-icon-btn"
        aria-label={title}
        onClick={() => void handleCopy()}
      >
        {copied ? <CheckIcon width={13} height={13} /> : <ContentCopyIcon width={13} height={13} />}
      </button>
    </EvTooltip>
  );
}

export function ToolBodyFrame({
  headerLeft,
  headerRight,
  copyText,
  copyLabel,
  wrap,
  onToggleWrap,
  diagnostics,
  bare = false,
  children,
}: {
  readonly headerLeft?: ReactNode;
  readonly headerRight?: ReactNode;
  readonly copyText?: string;
  readonly copyLabel?: string;
  readonly wrap?: boolean;
  readonly onToggleWrap?: () => void;
  readonly diagnostics?: readonly ToolDiagnosticItem[];
  readonly bare?: boolean;
  readonly children?: ReactNode;
}) {
  const { t } = useI18n();
  const hasHeader = Boolean(headerLeft || headerRight || copyText || onToggleWrap);

  return (
    <div className={bare ? "ev-tool-body-wrap" : "ev-proc-body ev-tool-body-wrap"}>
      {children && (
        <div className="ev-tool-surface">
          {hasHeader && (
            <div className="ev-tool-surface-head">
              <div className="ev-tool-surface-head-left">{headerLeft}</div>
              <div className="ev-tool-surface-head-right">
                {headerRight}
                {onToggleWrap && (
                  <EvTooltip content={t("transcript.codeWrap")} side="top">
                    <button
                      type="button"
                      className="ev-tool-icon-btn"
                      data-active={wrap || undefined}
                      aria-label={t("transcript.codeWrap")}
                      aria-pressed={wrap}
                      onClick={onToggleWrap}
                    >
                      <WrapTextIcon width={13} height={13} />
                    </button>
                  </EvTooltip>
                )}
                {copyText !== undefined && copyText.length > 0 && (
                  <ToolCopyIconButton text={copyText} label={copyLabel} />
                )}
              </div>
            </div>
          )}
          {children}
        </div>
      )}
      <ToolDiagnosticsList diagnostics={diagnostics} />
    </div>
  );
}
