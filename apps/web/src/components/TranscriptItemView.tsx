import {
  AutoAwesomeIcon,
  BuildIcon,
  CheckIcon,
  ContentCopyIcon,
  DescriptionIcon,
  EditIcon,
  HubIcon,
  TerminalIcon,
} from "@earendil-works/elanor-icons-react";
import { Chip } from "@earendil-works/elanor-react";
import type { TicketId } from "@eevee/protocol";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { formatBytes, formatClock, formatDurationMs, shortPath } from "../lib/format.ts";
import { type LocaleKey, useI18n } from "../lib/i18n.ts";
import { copyToClipboard } from "../lib/markdown-utils.ts";
import { showToast } from "../lib/toasts.ts";
import type { DisplayItem, ToolDiagnosticItem } from "../lib/transcript.ts";
import { AttachmentLightbox, type LightboxImage } from "./AttachmentLightbox.tsx";
import { EvTooltip } from "./EvTooltip.tsx";
import { Markdown } from "./Markdown.tsx";
import { AssistantFooter } from "./transcript/AssistantFooter.tsx";
import { DisclosureLine } from "./transcript/DisclosureLine.tsx";
import { noticeMetaLabel } from "./transcript/noticeMeta.ts";
import { useInsideWorked } from "./transcript/WorkedContext.ts";
import { WorkedGroupView } from "./transcript/WorkedGroupView.tsx";

type TranslateFn = (key: LocaleKey, params?: Readonly<Record<string, string | number>>) => string;

type ItemRenderContext = {
  readonly t: TranslateFn;
  readonly insideWorked: boolean;
  readonly onInspectTicket?: (ticketId: TicketId) => void;
  readonly onPreviewImage: (image: LightboxImage) => void;
  readonly highlightKey?: string;
  readonly wrapClass?: string;
  readonly setRootRef: (el: HTMLElement | null) => void;
  readonly revealedEditKey?: string;
  readonly flashEditKey?: string;
};

function RowDuration({ ms }: { readonly ms: number | undefined }) {
  if (ms === undefined || ms < 1000) return null;
  return <span className="ev-proc-duration ev-mono ev-num">{formatDurationMs(ms)}</span>;
}

function mergeClasses(...names: Array<string | undefined>): string | undefined {
  const joined = names.filter(Boolean).join(" ");
  return joined.length > 0 ? joined : undefined;
}

function diagnosticTone(severity: string): "negative" | "warning" | "info" | "muted" {
  const normalized = severity.toLowerCase();
  if (normalized === "error") return "negative";
  if (normalized === "warning" || normalized === "warn") return "warning";
  if (normalized === "info") return "info";
  return "muted";
}

function ToolDiagnosticsList({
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

function EditDisclosure({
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

  const verb =
    item.status === "run"
      ? item.action === "write"
        ? t("transcript.edit.writing")
        : t("transcript.edit.editing")
      : item.action === "write"
        ? t("transcript.edit.wrote")
        : t("transcript.edit.edited");

  return (
    <DisclosureLine
      ref={setRefs}
      itemKey={item.key}
      wrapClass={mergeClasses(wrapClass, flashing ? "flash" : undefined)}
      live={item.status === "run"}
      forceOpen={revealed}
      icon={<EditIcon width={13} height={13} />}
      summary={
        <>
          <span
            className={mergeClasses(
              "ev-proc-label",
              item.status === "run" ? "ev-shimmer" : undefined,
            )}
          >
            {verb}
          </span>
          <EvTooltip content={item.path} side="top">
            <span className="ev-mono ev-truncate ev-proc-summary-mono">{shortPath(item.path)}</span>
          </EvTooltip>
          {item.status === "err" ? (
            <span className="ev-minus">{t("transcript.failed")}</span>
          ) : (
            (item.added > 0 || item.removed > 0) && (
              <span className="ev-mono ev-num ev-diff-counts">
                {item.added > 0 && <span className="ev-plus">+{item.added}</span>}
                {item.removed > 0 && <span className="ev-minus">−{item.removed}</span>}
              </span>
            )
          )}
        </>
      }
      trailing={<RowDuration ms={item.durationMs} />}
    >
      <div className="ev-proc-body ev-proc-step-stack">
        {item.error ? (
          <div className="ev-error-banner">{item.error}</div>
        ) : item.diff.length > 0 ? (
          <div className="ev-diff-box">
            {item.diff.map((line) => (
              <div key={`${item.key}:${line.id}`} className={`ev-diff-line ${line.k}`}>
                <span>{line.k === "add" ? "+" : line.k === "del" ? "−" : " "}</span>
                <span>{line.text}</span>
              </div>
            ))}
          </div>
        ) : null}
        <ToolDiagnosticsList diagnostics={item.diagnostics} />
      </div>
    </DisclosureLine>
  );
}

const USER_COLLAPSE_MAX_PX = 148;

function UserMessageItem({
  item,
  wrapClass,
  setRootRef,
  onPreviewImage,
  onInspectTicket,
}: {
  readonly item: Extract<DisplayItem, { kind: "user" }>;
  readonly wrapClass?: string;
  readonly setRootRef: (el: HTMLElement | null) => void;
  readonly onPreviewImage: (image: LightboxImage) => void;
  readonly onInspectTicket?: (ticketId: TicketId) => void;
}) {
  const { t } = useI18n();
  const [expandedFileKey, setExpandedFileKey] = useState<string | undefined>(undefined);
  const [expandedText, setExpandedText] = useState(false);
  const [isOverflowing, setIsOverflowing] = useState(false);
  const [copied, setCopied] = useState(false);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const images = item.images ?? [];
  const files = item.files ?? [];

  useEffect(() => {
    const el = bodyRef.current;
    if (!el || !item.text) {
      setIsOverflowing(false);
      return;
    }
    const measure = () => {
      setIsOverflowing(el.scrollHeight > USER_COLLAPSE_MAX_PX + 18);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [item.text]);

  const handleCopy = useCallback(async () => {
    if (!item.text) return;
    const ok = await copyToClipboard(item.text);
    if (!ok) return;
    setCopied(true);
    showToast(t("transcript.copied"));
    window.setTimeout(() => setCopied(false), 1400);
  }, [item.text, t]);

  const collapsed = isOverflowing && !expandedText;

  return (
    <div
      ref={setRootRef}
      className={`ev-msg-user-wrap${wrapClass ? ` ${wrapClass}` : ""}`}
      data-item-key={item.key}
    >
      <div className="ev-msg-user">
        {images.length > 0 && (
          <div className="ev-user-images">
            {images.map((img, idx) => {
              const src = `data:${img.mimeType};base64,${img.data}`;
              const alt = `image-${idx + 1}`;
              const imgKey = `${item.key}:${img.mimeType}:${img.data.slice(0, 24)}:${img.data.length}`;
              return (
                <button
                  key={imgKey}
                  type="button"
                  className="ev-user-image-btn"
                  aria-label={t("composer.attachment.preview", { name: alt })}
                  onClick={() => onPreviewImage({ src, alt })}
                >
                  <img className="ev-user-image-thumb" src={src} alt={alt} />
                </button>
              );
            })}
          </div>
        )}

        {files.length > 0 && (
          <div className="ev-user-files">
            {files.map((file) => {
              const label = file.path ?? file.name;
              const fileKey = `${item.key}:${label}:${file.size}`;
              const isOpen = expandedFileKey === fileKey;
              const hasContent = file.content !== undefined && file.content.length > 0;
              return (
                <div key={fileKey} className="ev-user-file-item">
                  <EvTooltip content={label} side="top">
                    <Chip.Root
                      variant="outline"
                      className="ev-user-file-chip"
                      render={
                        <button
                          type="button"
                          disabled={!hasContent}
                          aria-expanded={hasContent ? isOpen : undefined}
                          onClick={() => setExpandedFileKey(isOpen ? undefined : fileKey)}
                        />
                      }
                    >
                      <Chip.Icon>
                        <DescriptionIcon />
                      </Chip.Icon>
                      <Chip.Label className="ev-mono">{label}</Chip.Label>
                      <span className="ev-attachment-size ev-num">{formatBytes(file.size)}</span>
                    </Chip.Root>
                  </EvTooltip>
                  {hasContent && isOpen && (
                    <pre className="ev-pre ev-user-file-pre">{file.content}</pre>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {item.text && (
          <div ref={bodyRef} className="ev-msg-user-body" data-collapsed={collapsed || undefined}>
            <Markdown text={item.text} onInspectTicket={onInspectTicket} />
          </div>
        )}

        {isOverflowing && (
          <button
            type="button"
            className="ev-msg-user-expand"
            aria-expanded={expandedText}
            onClick={() => setExpandedText((prev) => !prev)}
          >
            {expandedText ? t("transcript.collapseUser") : t("transcript.expandUser")}
          </button>
        )}
      </div>

      {(item.text || item.at !== undefined) && (
        <div className="ev-msg-user-meta">
          {item.at !== undefined && <span className="ev-mono ev-num">{formatClock(item.at)}</span>}
          {item.text && (
            <EvTooltip
              content={copied ? t("transcript.copied") : t("transcript.copyMarkdown")}
              side="top"
            >
              <button
                type="button"
                className="ev-msg-action-btn"
                aria-label={t("transcript.copyMarkdown")}
                onClick={() => void handleCopy()}
              >
                {copied ? (
                  <CheckIcon width={13} height={13} />
                ) : (
                  <ContentCopyIcon width={13} height={13} />
                )}
              </button>
            </EvTooltip>
          )}
        </div>
      )}
    </div>
  );
}

function CompactionItemView({
  item,
  setRootRef,
}: {
  readonly item: Extract<DisplayItem, { kind: "compaction" }>;
  readonly setRootRef: (el: HTMLElement | null) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);

  const memoryBody = item.summary?.match(/(?:^|\n)<memory>\n([\s\S]*?)\n<\/memory>(?:\n|$)/)?.[1];
  const forestLines =
    memoryBody !== undefined
      ? memoryBody
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line) => {
            const sep = line.indexOf(" ");
            const head = sep === -1 ? line : line.slice(0, sep);
            return /^\d+\+\d+$/.test(head)
              ? { span: head, text: sep === -1 ? "" : line.slice(sep + 1) }
              : { span: undefined, text: line };
          })
      : undefined;

  const pillLabel = forestLines
    ? `${t("transcript.compaction.marker")} · ${t("transcript.compaction.forestSummary", { count: forestLines.length })}`
    : t("transcript.compaction.marker");

  return (
    <div ref={setRootRef} className="ev-compact-wrap" data-item-key={item.key}>
      <div className="ev-compact-divider">
        {item.summary ? (
          <button
            type="button"
            className="ev-compact-pill"
            aria-expanded={open}
            onClick={() => setOpen((prev) => !prev)}
          >
            <span>{pillLabel}</span>
          </button>
        ) : (
          <span className="ev-compact-pill static">{pillLabel}</span>
        )}
      </div>

      {item.summary && open && (
        <div className="ev-compact-card">
          {forestLines ? (
            <div className="ev-compaction-forest">
              {forestLines.map((row, idx) => (
                <div key={row.span ?? idx} className="ev-compaction-forest-row">
                  {row.span && <span className="ev-forest-span-badge ev-mono">{row.span}</span>}
                  <span className="ev-compaction-forest-text">{row.text}</span>
                </div>
              ))}
            </div>
          ) : (
            <pre className="ev-pre ev-compaction-pre">{item.summary}</pre>
          )}
        </div>
      )}
    </div>
  );
}

function renderDisplayItem(item: DisplayItem, ctx: ItemRenderContext): ReactNode {
  const {
    t,
    insideWorked,
    onInspectTicket,
    onPreviewImage,
    highlightKey,
    wrapClass,
    setRootRef,
    revealedEditKey,
    flashEditKey,
  } = ctx;

  switch (item.kind) {
    case "user":
      return (
        <UserMessageItem
          item={item}
          wrapClass={wrapClass}
          setRootRef={setRootRef}
          onPreviewImage={onPreviewImage}
          onInspectTicket={onInspectTicket}
        />
      );

    case "notice": {
      const label = noticeMetaLabel(item.meta);
      const { ticketId } = label;
      return (
        <div
          ref={setRootRef}
          className={`ev-notice-card${wrapClass ? ` ${wrapClass}` : ""}`}
          data-tone={label.tone}
          data-item-key={item.key}
        >
          <div className="ev-notice-head">
            <div className="ev-notice-meta-row">
              <span className="ev-dot" data-stage={label.stage} />
              <span className="ev-notice-title">{label.title}</span>
              {label.badge && (
                <span className="eevee-badge" data-tone={label.badge.tone}>
                  {label.badge.text}
                </span>
              )}
              {ticketId &&
                (onInspectTicket ? (
                  <button
                    type="button"
                    className="ev-ticket-mention-pill"
                    onClick={() => onInspectTicket(ticketId)}
                  >
                    @{ticketId}
                  </button>
                ) : (
                  <span className="ev-chip-id">{ticketId}</span>
                ))}
            </div>
          </div>
          {item.text && <Markdown text={item.text} onInspectTicket={onInspectTicket} />}
        </div>
      );
    }

    case "thinking": {
      const firstLine =
        item.text.replace(/\r/g, "").split("\n", 1)[0]?.replace(/\s+/g, " ").trim() ?? "";
      return (
        <DisclosureLine
          ref={setRootRef}
          itemKey={item.key}
          wrapClass={wrapClass}
          live={item.streaming === true}
          chevronPosition={insideWorked ? "end" : "start"}
          icon={insideWorked ? undefined : <AutoAwesomeIcon width={13} height={13} />}
          summary={
            <>
              <span
                className={mergeClasses("ev-proc-label", item.streaming ? "ev-shiny" : undefined)}
              >
                {item.streaming ? t("transcript.thinking.live") : t("transcript.thinking.done")}
              </span>
              {!item.streaming && firstLine && (
                <span className="ev-truncate ev-proc-summary-sub ev-thinking-preview">
                  {firstLine}
                </span>
              )}
            </>
          }
        >
          <div
            className={`ev-thinking-body${item.streaming ? " streaming" : ""}${insideWorked ? " nested" : ""}`}
          >
            {item.text}
          </div>
        </DisclosureLine>
      );
    }

    case "bash":
      return (
        <DisclosureLine
          ref={setRootRef}
          itemKey={item.key}
          wrapClass={wrapClass}
          live={item.status === "run"}
          forceOpen={item.status === "err"}
          icon={<TerminalIcon width={13} height={13} />}
          summary={
            <>
              <span className={`ev-truncate${item.status === "run" ? " ev-shimmer" : ""}`}>
                {item.status === "run" ? t("transcript.bash.running") : t("transcript.bash.done")}{" "}
                <span className="ev-mono ev-proc-summary-mono">{item.command}</span>
              </span>
              {item.status === "err" && <span className="ev-minus">{t("transcript.failed")}</span>}
            </>
          }
          trailing={<RowDuration ms={item.durationMs} />}
        >
          {(item.output || (item.diagnostics && item.diagnostics.length > 0)) && (
            <div className="ev-proc-body ev-proc-step-stack">
              {item.output && <pre className="ev-pre">{item.output}</pre>}
              <ToolDiagnosticsList diagnostics={item.diagnostics} />
            </div>
          )}
        </DisclosureLine>
      );

    case "edit":
      return (
        <EditDisclosure
          item={item}
          revealed={item.key === revealedEditKey}
          flashing={item.key === flashEditKey}
          wrapClass={wrapClass}
          setRootRef={setRootRef}
        />
      );

    case "dispatch": {
      const summaryText = item.actions
        .map((a) => `${a.verb}${a.target ? ` ${a.target}` : ""}`)
        .join(" · ");
      const hasErr = item.actions.some((a) => a.status === "err");
      return (
        <DisclosureLine
          ref={setRootRef}
          itemKey={item.key}
          wrapClass={wrapClass}
          icon={<HubIcon width={13} height={13} />}
          summary={
            <>
              <span className={`ev-truncate${item.live ? " ev-shimmer" : ""}`}>{summaryText}</span>
              {hasErr && <span className="ev-minus">{t("transcript.failed")}</span>}
            </>
          }
        >
          <div className="ev-proc-body ev-proc-stack">
            {item.actions.map((act) => {
              const ticketId = act.ticketId;
              return (
                <div key={act.id} className="ev-dispatch-card">
                  <div className="ev-dispatch-head">
                    <span className="ev-dispatch-verb">{act.verb}</span>
                    {ticketId && onInspectTicket ? (
                      <button
                        type="button"
                        className="ev-ticket-mention-pill"
                        onClick={() => onInspectTicket(ticketId)}
                      >
                        @{ticketId}
                      </button>
                    ) : (
                      act.target && <span className="ev-chip-id">{act.target}</span>
                    )}
                  </div>
                  {act.detail && <span className="ev-dispatch-detail">{act.detail}</span>}
                </div>
              );
            })}
          </div>
        </DisclosureLine>
      );
    }

    case "tools": {
      const renderStepRow = (step: (typeof item.steps)[number]) => {
        const stepLive =
          step.status === "running" ||
          step.status === "pending" ||
          step.status === "sleeping" ||
          step.status === "waiting";
        const hasDetail =
          Object.keys(step.arguments).length > 0 ||
          Boolean(step.outputText ?? step.streamingOutput) ||
          Boolean(step.diagnostics && step.diagnostics.length > 0);
        const stepLabel = step.label !== step.name ? step.label : "";
        return (
          <DisclosureLine
            key={step.id}
            iconSize={14}
            live={stepLive}
            forceOpen={step.status === "error"}
            icon={insideWorked ? undefined : <BuildIcon width={13} height={13} />}
            summary={
              <>
                <span
                  className={mergeClasses(
                    "ev-mono ev-step-name",
                    stepLive ? "ev-shimmer" : undefined,
                  )}
                >
                  {step.name}
                </span>
                {stepLabel && <span className="ev-truncate ev-proc-summary-mono">{stepLabel}</span>}
                {step.status === "error" && (
                  <span className="ev-minus">{t("transcript.errorSuffix")}</span>
                )}
              </>
            }
            trailing={<RowDuration ms={step.durationMs} />}
          >
            {hasDetail && (
              <div className="ev-proc-body ev-proc-step-stack">
                {Object.keys(step.arguments).length > 0 && (
                  <pre className="ev-pre">{JSON.stringify(step.arguments, null, 2)}</pre>
                )}
                {(step.outputText ?? step.streamingOutput) && (
                  <pre className="ev-pre">{step.outputText ?? step.streamingOutput}</pre>
                )}
                <ToolDiagnosticsList diagnostics={step.diagnostics} />
              </div>
            )}
          </DisclosureLine>
        );
      };

      if (insideWorked || item.steps.length === 1) {
        return (
          <div
            ref={setRootRef}
            className={mergeClasses("ev-tools-flat", wrapClass)}
            data-item-key={item.key}
          >
            {item.steps.map(renderStepRow)}
          </div>
        );
      }

      const label = t("transcript.tools.multi", {
        count: item.steps.length,
        names: item.steps
          .map((s) => s.name)
          .slice(0, 3)
          .join(", "),
      });
      const hasErr = item.steps.some((s) => s.status === "error");
      return (
        <DisclosureLine
          ref={setRootRef}
          itemKey={item.key}
          wrapClass={wrapClass}
          live={item.live}
          forceOpen={hasErr}
          icon={<BuildIcon width={13} height={13} />}
          summary={
            <>
              <span className={`ev-truncate${item.live ? " ev-shimmer" : ""}`}>{label}</span>
              {hasErr && <span className="ev-minus">{t("transcript.errorSuffix")}</span>}
            </>
          }
        >
          <div className="ev-proc-body ev-proc-stack">{item.steps.map(renderStepRow)}</div>
        </DisclosureLine>
      );
    }

    case "compaction":
      return <CompactionItemView item={item} setRootRef={setRootRef} />;

    case "reset":
      return (
        <div ref={setRootRef} className="ev-marker" data-item-key={item.key}>
          {t("transcript.reset.marker")}
        </div>
      );

    case "worked":
      return (
        <WorkedGroupView
          item={item}
          highlightKey={highlightKey}
          registerNode={setRootRef}
          renderChild={(child, childRevealedEditKey, childFlashEditKey) => (
            <TranscriptItemView
              key={child.key}
              item={child}
              onInspectTicket={onInspectTicket}
              highlightKey={highlightKey}
              revealedEditKey={childRevealedEditKey}
              flashEditKey={childFlashEditKey}
            />
          )}
        />
      );

    case "assistant": {
      const headingPrefix = item.key.replace(/[^a-zA-Z0-9_-]/g, "-");
      return (
        <div
          ref={setRootRef}
          className={`ev-msg-assistant${wrapClass ? ` ${wrapClass}` : ""}`}
          data-item-key={item.key}
        >
          {item.text && (
            <Markdown
              text={item.text}
              streaming={item.streaming === true}
              headingPrefix={headingPrefix}
              onInspectTicket={onInspectTicket}
            />
          )}
          {item.error && (
            <div className="ev-error-banner">
              {t("transcript.responseError", { error: item.error })}
            </div>
          )}
          {!item.streaming && item.text.length > 0 && (
            <AssistantFooter markdown={item.text} meta={item.meta} />
          )}
        </div>
      );
    }
  }
}

export function TranscriptItemView({
  item,
  onInspectTicket,
  highlightKey,
  registerItemNode,
  revealedEditKey,
  flashEditKey,
}: {
  readonly item: DisplayItem;
  readonly onInspectTicket?: (ticketId: TicketId) => void;
  readonly highlightKey?: string;
  readonly registerItemNode?: (key: string, el: HTMLElement | null) => void;
  readonly revealedEditKey?: string;
  readonly flashEditKey?: string;
}) {
  const { t } = useI18n();
  const insideWorked = useInsideWorked();
  const [lightboxImage, setLightboxImage] = useState<LightboxImage | undefined>(undefined);

  const setRootRef = useCallback(
    (el: HTMLElement | null) => {
      registerItemNode?.(item.key, el);
    },
    [registerItemNode, item.key],
  );

  return (
    <>
      {renderDisplayItem(item, {
        t,
        insideWorked,
        onInspectTicket,
        onPreviewImage: setLightboxImage,
        highlightKey,
        wrapClass: highlightKey === item.key ? "ev-find-current" : undefined,
        setRootRef,
        revealedEditKey,
        flashEditKey,
      })}
      <AttachmentLightbox image={lightboxImage} onClose={() => setLightboxImage(undefined)} />
    </>
  );
}
