import { Check, Copy, X } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { useEscapeLayer } from "./escape-stack.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { showToast, ToastHost } from "./toast.tsx";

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
      showToast("Copy failed");
    }
    window.clearTimeout(timeout.current);
    timeout.current = window.setTimeout(() => setFeedback(undefined), 1500);
  }
  return { feedback, copy };
}

export function ErrorLine({ message }: { message?: string }) {
  return message ? (
    <p role="alert" className="error">
      {message}
    </p>
  ) : null;
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>;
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
  useEscapeLayer(true, onClose);
  useEffect(() => {
    const opener = document.activeElement;
    const dialog = ref.current;
    dialog?.showModal();
    dialog?.querySelector<HTMLElement>("[data-autofocus]")?.focus();
    return () => {
      dialog?.close();
      if (document.activeElement === document.body && opener instanceof HTMLElement) {
        opener.focus({ preventScroll: true });
      }
    };
  }, []);
  return (
    <dialog
      ref={ref}
      className={`modal ${wide ? "settings-modal" : ""} ${className}`}
      onCancel={onClose}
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
        <button type="button" className="button" onClick={onClose}>
          {t("Cancel")}
        </button>
        <button type="button" className="button danger" onClick={onConfirm}>
          {confirm}
        </button>
      </div>
    </Dialog>
  );
}
