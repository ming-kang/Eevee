import {
  AutoAwesomeIcon,
  BuildIcon,
  CheckIcon,
  ContentCopyIcon,
  DescriptionIcon,
} from "@earendil-works/elanor-icons-react";
import { Chip } from "@earendil-works/elanor-react";
import type { TicketId } from "@eevee/protocol";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { formatBytes, formatClock } from "../lib/format.ts";
import { type LocaleKey, useI18n } from "../lib/i18n.ts";
import { copyToClipboard } from "../lib/markdown-utils.ts";
import { showToast } from "../lib/toasts.ts";
import type { DisplayItem } from "../lib/transcript.ts";
import { AttachmentLightbox, type LightboxImage } from "./AttachmentLightbox.tsx";
import { EvTooltip } from "./EvTooltip.tsx";
import { Markdown } from "./Markdown.tsx";
import { AssistantFooter } from "./transcript/AssistantFooter.tsx";
import { DisclosureLine } from "./transcript/DisclosureLine.tsx";
import { noticeMetaLabel } from "./transcript/noticeMeta.ts";
import { DispatchToolView } from "./transcript/tools/DispatchToolView.tsx";
import { EditToolView } from "./transcript/tools/EditToolView.tsx";
import { ShellToolView } from "./transcript/tools/ShellToolView.tsx";
import { ToolStepView } from "./transcript/tools/ToolStepView.tsx";
import { useInsideWorked } from "./transcript/WorkedContext.ts";
import { WorkedGroupView } from "./transcript/WorkedGroupView.tsx";

type TranslateFn = (key: LocaleKey, params?: Readonly<Record<string, string | number>>) => string;

type ItemRenderContext = {
  readonly t: TranslateFn;
  readonly insideWorked: boolean;
  readonly onInspectTicket?: (ticketId: TicketId) => void;
  readonly onOpenTasks?: () => void;
  readonly onPreviewImage: (image: LightboxImage) => void;
  readonly highlightKey?: string;
  readonly wrapClass?: string;
  readonly setRootRef: (el: HTMLElement | null) => void;
  readonly revealedEditKey?: string;
  readonly flashEditKey?: string;
};

function mergeClasses(...names: Array<string | undefined>): string | undefined {
  const joined = names.filter(Boolean).join(" ");
  return joined.length > 0 ? joined : undefined;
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
    onOpenTasks,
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
        <ShellToolView
          item={item}
          wrapClass={wrapClass}
          setRootRef={setRootRef}
          onOpenTasks={onOpenTasks}
        />
      );

    case "edit":
      return (
        <EditToolView
          item={item}
          revealed={item.key === revealedEditKey}
          flashing={item.key === flashEditKey}
          wrapClass={wrapClass}
          setRootRef={setRootRef}
        />
      );

    case "dispatch":
      return (
        <DispatchToolView
          item={item}
          wrapClass={wrapClass}
          setRootRef={setRootRef}
          onInspectTicket={onInspectTicket}
        />
      );

    case "tools": {
      const renderStep = (step: (typeof item.steps)[number]) => (
        <ToolStepView
          key={step.id}
          step={step}
          onInspectTicket={onInspectTicket}
          onOpenTasks={onOpenTasks}
          onPreviewImage={onPreviewImage}
        />
      );

      if (insideWorked || item.steps.length === 1) {
        return (
          <div
            ref={setRootRef}
            className={mergeClasses("ev-tools-flat", wrapClass)}
            data-item-key={item.key}
          >
            {item.steps.map(renderStep)}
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
              <span className={`ev-truncate${item.live ? " ev-shiny" : ""}`}>{label}</span>
              {hasErr && (
                <span className="ev-tool-meta-pill" data-tone="danger">
                  {t("transcript.errorSuffix")}
                </span>
              )}
            </>
          }
        >
          <div className="ev-proc-body ev-proc-stack">{item.steps.map(renderStep)}</div>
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
              onOpenTasks={onOpenTasks}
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
  onOpenTasks,
  highlightKey,
  registerItemNode,
  revealedEditKey,
  flashEditKey,
}: {
  readonly item: DisplayItem;
  readonly onInspectTicket?: (ticketId: TicketId) => void;
  readonly onOpenTasks?: () => void;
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
        onOpenTasks,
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
