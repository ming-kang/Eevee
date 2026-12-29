import { Check, ChevronRight, Copy, Download, FileText, X } from "lucide-react";
import { type KeyboardEvent, useCallback, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useQuery } from "./api.ts";
import { useCopyText } from "./copy-text.ts";
import { formatBytes } from "./document-text.ts";
import { useOverlay } from "./escape-stack.ts";
import { useI18n } from "./i18n.tsx";
import type { Translate } from "./i18n-core.ts";
import type { FileChip } from "./message-attachments.ts";
import {
  fetchTextPrefix,
  firstPreviewLine,
  PREVIEW_BYTES,
  SUMMARY_BYTES,
} from "./text-preview-core.ts";
import { ToastHost } from "./toast-host.tsx";
import { useModal } from "./ui.tsx";

type Paste = { name: string; text: string };
type TextFile = Extract<FileChip, { action: "view-text" }>;
type Source = Paste | TextFile;

const summaryReaders = new Map<string, (signal: AbortSignal) => Promise<string>>();

function summaryReader(href: string) {
  const existing = summaryReaders.get(href);
  if (existing) return existing;
  const read = async (signal: AbortSignal) => {
    const { text } = await fetchTextPrefix(href, SUMMARY_BYTES, signal);
    return firstPreviewLine(text);
  };
  summaryReaders.set(href, read);
  const oldest = summaryReaders.keys().next().value;
  if (summaryReaders.size > 64 && oldest) summaryReaders.delete(oldest);
  return read;
}

function FileSummary({ file }: { file: TextFile }) {
  const { t } = useI18n();
  const load = useMemo(() => summaryReader(file.href), [file.href]);
  const { data, error } = useQuery(load, 0, true, {
    cacheKey: `asset-summary:${file.assetId}`,
    staleTimeMs: Infinity,
  });
  if (error) return t("Preview failed to load");
  return data === undefined ? t("Loading…") : data || t("View text");
}

function pasteDetail(text: string, t: Translate) {
  let lines = 1;
  let characters = 0;
  let previous = "";
  for (const char of text) {
    if (char === "\r" || (char === "\n" && previous !== "\r")) lines++;
    previous = char;
    characters++;
  }
  return lines > 1
    ? t("{count} lines", { count: lines })
    : t("{count} characters", { count: characters });
}

export function TextPreviewCard({
  source,
  label = source.name,
}: {
  source: Source;
  label?: string;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const paste = "text" in source ? source.text : undefined;
  const detail = useMemo(
    () => (paste === undefined ? undefined : pasteDetail(paste, t)),
    [paste, t],
  );
  const size = "sizeLabel" in source ? source.sizeLabel : detail;
  const title = `${t("View text")} · ${label}`;
  return (
    <>
      <button
        type="button"
        className="text-preview-card"
        title={title}
        aria-label={`${title} · ${size}`}
        aria-haspopup="dialog"
        onClick={(event) => {
          event.currentTarget.focus({ preventScroll: true });
          setOpen(true);
        }}
      >
        <span className="text-preview-heading">
          <FileText aria-hidden="true" />
          <span className="truncate">{label}</span>
          <span className="text-preview-size" data-find-skip>
            {size}
          </span>
        </span>
        <span className="text-preview-summary">
          <span className="truncate">
            {"text" in source ? (
              firstPreviewLine(source.text) || t("View text")
            ) : (
              <FileSummary file={source} />
            )}
          </span>
          <ChevronRight aria-hidden="true" />
        </span>
      </button>
      {open && (
        <TextDialog source={source} label={label} sizeLabel={size} close={() => setOpen(false)} />
      )}
    </>
  );
}

function downloadPaste(paste: Paste) {
  const url = URL.createObjectURL(new Blob([paste.text], { type: "text/plain;charset=utf-8" }));
  const link = document.createElement("a");
  link.download = `${paste.name || "pasted-text"}.txt`;
  link.href = url;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function trapTab(event: KeyboardEvent<HTMLDialogElement>) {
  if (event.key !== "Tab") return;
  const targets = event.currentTarget.querySelectorAll<HTMLElement>(
    'button:enabled, a[href], [tabindex="0"]',
  );
  const first = targets[0];
  const last = targets[targets.length - 1];
  if (event.target !== (event.shiftKey ? first : last)) return;
  event.preventDefault();
  (event.shiftKey ? last : first)?.focus();
}

function TextDialog({
  source,
  label,
  sizeLabel,
  close,
}: {
  source: Source;
  label: string;
  sizeLabel?: string;
  close: () => void;
}) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const { copy, copied } = useCopyText();
  const { href, size } = "href" in source ? source : { href: "", size: 0 };
  const load = useCallback(
    (signal: AbortSignal) => fetchTextPrefix(href, PREVIEW_BYTES, signal, size),
    [href, size],
  );
  const { data, error } = useQuery(load, 0, !!href);
  const text = "text" in source ? source.text : data?.text;
  const warning =
    data?.truncated &&
    t("Truncated preview: showing the first {size}. Download the original for the full text.", {
      size: formatBytes(PREVIEW_BYTES),
    });
  const copyLabel = t(copied ? "Copied" : "Copy");
  const downloadLabel = t("Download file");
  useOverlay(true, close);
  useModal(dialog, () => closeButton.current?.focus());
  return createPortal(
    <dialog
      ref={dialog}
      className="text-preview-dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      onKeyDown={trapTab}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onPointerDown={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        close();
      }}
    >
      <header>
        <div className="min-w-0 flex-1">
          <h2 id={titleId} className="truncate" title={label}>
            {label}
          </h2>
          <span className="text-preview-size">{sizeLabel}</span>
        </div>
        <button
          type="button"
          className="icon"
          disabled={text === undefined}
          aria-label={copyLabel}
          title={warning ? `${copyLabel} · ${warning}` : copyLabel}
          onClick={() => text !== undefined && void copy(text)}
        >
          {copied ? <Check /> : <Copy />}
        </button>
        {"text" in source ? (
          <button
            type="button"
            className="icon"
            title={downloadLabel}
            aria-label={downloadLabel}
            onClick={() => downloadPaste(source)}
          >
            <Download />
          </button>
        ) : (
          <a
            className="icon"
            title={downloadLabel}
            aria-label={downloadLabel}
            href={href}
            download={source.name}
          >
            <Download />
          </a>
        )}
        <button
          type="button"
          ref={closeButton}
          className="icon"
          title={t("Close")}
          aria-label={t("Close")}
          onClick={close}
        >
          <X />
        </button>
      </header>
      {warning && (
        <p className="text-preview-warning" role="status">
          {warning}
        </p>
      )}
      {error ? (
        <p className="text-preview-error" role="alert">
          {t("Preview failed to load")}
          <a className="button" href={href} download={source.name}>
            {downloadLabel}
          </a>
        </p>
      ) : text === undefined ? (
        <p className="empty" role="status">
          {t("Loading…")}
        </p>
      ) : (
        <pre
          className="scroll"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: the text must scroll by keyboard.
          tabIndex={0}
        >
          {text}
        </pre>
      )}
      <ToastHost inDialog />
    </dialog>,
    document.body,
  );
}
