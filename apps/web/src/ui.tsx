import { Check, Copy, X } from "lucide-react";
import { type ReactNode, type RefObject, useEffect, useId, useRef, useState } from "react";
import { type Problem, problemDetail, problemText } from "./error-messages.ts";
import { useOverlay } from "./escape-stack.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { ProblemDetails } from "./problem-details.tsx";
import { showError, showToast, ToastHost } from "./toast.tsx";

export function CopyButton({
  label,
  successToast,
  getText,
}: {
  label: LocaleKey;
  successToast: LocaleKey;
  getText: () => string;
}) {
  const { t } = useI18n();
  const { feedback, copy } = useCopyFeedback(successToast);
  const title = t(feedback ?? label);
  return (
    <button
      type="button"
      className="icon"
      aria-label={title}
      title={title}
      onClick={() => void copy(getText())}
    >
      {feedback === "Copied" ? <Check /> : <Copy />}
    </button>
  );
}

export function useCopyFeedback(successToast: LocaleKey) {
  const [feedback, setFeedback] = useState<"Copied" | "Copy failed">();
  const timeout = useRef<number>(undefined);
  useEffect(() => () => window.clearTimeout(timeout.current), []);
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setFeedback("Copied");
      showToast(successToast);
    } catch {
      setFeedback("Copy failed");
      showError("Copy failed");
    }
    window.clearTimeout(timeout.current);
    timeout.current = window.setTimeout(() => setFeedback(undefined), 1500);
  }
  return { feedback, copy };
}

export function ErrorLine({ message }: { message?: string | Problem }) {
  const { t } = useI18n();
  return message ? (
    <div role="alert" className="error">
      {problemText(message, t)}
      <ProblemDetails detail={problemDetail(message)} />
    </div>
  ) : null;
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>;
}

export function Loading({ children }: { children?: ReactNode }) {
  const { t } = useI18n();
  return <p className="empty loading">{children ?? t("Loading…")}</p>;
}

const TEXT_FIELD =
  ':is(input:not([type="checkbox"], [type="radio"], [type="file"]), textarea):enabled:read-write';
const FOCUSABLE = "a[href], button, input, select, textarea, summary, [tabindex]";

function focusFirst(candidates: Iterable<HTMLElement>) {
  for (const element of candidates) {
    element.focus();
    if (document.activeElement === element) return true;
  }
  return false;
}

function focusDialog(dialog: HTMLDialogElement) {
  const marked = dialog.querySelector<HTMLElement>("[data-autofocus]");
  const body = dialog.querySelector<HTMLElement>(".dialog-body");
  if (marked && focusFirst([marked, ...marked.querySelectorAll<HTMLElement>(FOCUSABLE)])) return;
  if (body && focusFirst(body.querySelectorAll<HTMLElement>(TEXT_FIELD))) return;
  if (body && focusFirst(body.querySelectorAll<HTMLElement>(FOCUSABLE))) return;
  dialog.focus();
}

export function useModal(
  ref: RefObject<HTMLDialogElement | null>,
  arrive?: (dialog: HTMLDialogElement) => void,
) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: a modal opens once, when it mounts.
  useEffect(() => {
    const opener = document.activeElement;
    const dialog = ref.current;
    dialog?.showModal();
    if (dialog) arrive?.(dialog);
    return () => {
      dialog?.close();
      if (document.activeElement === document.body && opener instanceof HTMLElement) {
        opener.focus({ preventScroll: true });
      }
    };
  }, []);
}

export function Dialog({
  title,
  onClose,
  children,
  wide = false,
  className = "",
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
  className?: string;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useOverlay(true, onClose);
  useModal(ref, focusDialog);
  return (
    <dialog
      ref={ref}
      tabIndex={-1}
      className={`modal ${wide ? "settings-modal" : ""} ${className}`}
      onCancel={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        onClose();
      }}
      aria-labelledby={titleId}
    >
      <header className="bar">
        <h2 id={titleId}>{title}</h2>
        <button type="button" className="icon" aria-label={t("Close")} onClick={onClose}>
          <X />
        </button>
      </header>
      <div className="dialog-body">{children}</div>
      <ToastHost inDialog />
    </dialog>
  );
}

export function ConfirmDialog({
  title,
  message,
  confirm,
  onConfirm,
  onClose,
}: {
  title: string;
  message: string;
  confirm: string;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  return (
    <Dialog title={title} onClose={onClose} className="confirm-dialog">
      <p>{message}</p>
      <div className="dialog-actions">
        <button type="button" className="button" data-autofocus onClick={onClose}>
          {t("Cancel")}
        </button>
        <button type="button" className="button danger" onClick={onConfirm}>
          {confirm}
        </button>
      </div>
    </Dialog>
  );
}
