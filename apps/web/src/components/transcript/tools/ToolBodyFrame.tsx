import { CheckIcon, ContentCopyIcon, WrapTextIcon } from "@earendil-works/elanor-icons-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "../../../lib/i18n.ts";
import { copyToClipboard } from "../../../lib/markdown-utils.ts";
import { showToast } from "../../../lib/toasts.ts";
import type { ToolDiagnosticItem, UserImagePart } from "../../../lib/transcript.ts";
import type { LightboxImage } from "../../AttachmentLightbox.tsx";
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

export function ToolImagesStrip({
  images,
  keyPrefix,
  altForIndex,
  onPreviewImage,
}: {
  readonly images: readonly UserImagePart[];
  readonly keyPrefix: string;
  readonly altForIndex: (index: number) => string;
  readonly onPreviewImage?: (image: LightboxImage) => void;
}) {
  if (images.length === 0) return null;
  return (
    <div className="ev-tool-images">
      {images.map((img, idx) => {
        const src = `data:${img.mimeType};base64,${img.data}`;
        const alt = altForIndex(idx);
        const imgKey = `${keyPrefix}:${img.mimeType}:${img.data.slice(0, 24)}:${img.data.length}`;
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
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  const handleCopy = useCallback(async () => {
    const ok = await copyToClipboard(text);
    if (!ok) return;
    setCopied(true);
    showToast(t("transcript.copied"));
    window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(false), 1200);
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
